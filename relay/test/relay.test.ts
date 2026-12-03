import { env, SELF, runDurableObjectAlarm, runInDurableObject, createExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker, { rateKey } from "../src/index";

const ORIGIN = "https://relay.test";

interface Created { id: string; hostToken: string; nameplate: string }

async function create(): Promise<Created> {
  const res = await SELF.fetch(`${ORIGIN}/v1/sessions`, { method: "POST" });
  expect(res.status).toBe(201);
  return res.json();
}

class Peer {
  ws: WebSocket;
  msgs: (string | ArrayBuffer)[] = [];
  closed: Promise<{ code: number; reason: string }>;
  private waiters: (() => void)[] = [];
  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.binaryType = "arraybuffer";
    ws.accept();
    ws.addEventListener("message", (e) => {
      this.msgs.push(e.data as string | ArrayBuffer);
      this.waiters.splice(0).forEach((w) => w());
    });
    this.closed = new Promise((resolve) =>
      ws.addEventListener("close", (e) => resolve({ code: e.code, reason: e.reason })),
    );
  }
  async next(): Promise<string | ArrayBuffer> {
    while (this.msgs.length === 0) await new Promise<void>((r) => this.waiters.push(r));
    return this.msgs.shift()!;
  }
}

async function upgrade(path: string): Promise<Response> {
  return SELF.fetch(`${ORIGIN}${path}`, { headers: { Upgrade: "websocket" } });
}
async function host(c: Created): Promise<Peer> {
  const res = await upgrade(`/v1/sessions/${c.id}/host?token=${c.hostToken}`);
  expect(res.status).toBe(101);
  return new Peer(res.webSocket!);
}
async function join(c: Created): Promise<Peer> {
  const res = await upgrade(`/v1/sessions/${c.id}/join`);
  expect(res.status).toBe(101);
  return new Peer(res.webSocket!);
}
async function pair(): Promise<{ c: Created; h: Peer; s: Peer }> {
  const c = await create();
  const h = await host(c);
  const s = await join(c);
  expect(await s.next()).toBe('{"t":"joined"}');
  expect(await h.next()).toBe('{"t":"peer-joined"}');
  return { c, h, s };
}

describe("relay", () => {
  it("creates a session with id, token and nameplate", async () => {
    const c = await create();
    expect(c.id).toMatch(/^[0-9A-Za-z]{22}$/);
    expect(c.hostToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(c.nameplate).toMatch(/^[1-9][0-9]{0,5}$/);
  });

  it("rejects a bad host token with 401", async () => {
    const c = await create();
    const res = await upgrade(`/v1/sessions/${c.id}/host?token=nope`);
    expect(res.status).toBe(401);
  });

  it("returns 404 for an unknown session and 409 for a second host", async () => {
    const res = await upgrade(`/v1/sessions/${"a".repeat(22)}/join`);
    expect(res.status).toBe(404);
    const c = await create();
    await host(c);
    const again = await upgrade(`/v1/sessions/${c.id}/host?token=${c.hostToken}`);
    expect(again.status).toBe(409);
  });

  it("forwards binary frames both ways, byte-identical", async () => {
    const { h, s } = await pair();
    const a = new Uint8Array(1000).map((_, i) => (i * 7) & 255);
    const b = new Uint8Array([0, 255, 1, 254, 0]);
    h.ws.send(a);
    expect(new Uint8Array((await s.next()) as ArrayBuffer)).toEqual(a);
    s.ws.send(b);
    expect(new Uint8Array((await h.next()) as ArrayBuffer)).toEqual(b);
  });

  it("drops host frames sent before a supporter joins", async () => {
    const c = await create();
    const h = await host(c);
    h.ws.send(new Uint8Array([9, 9, 9]));
    const s = await join(c);
    expect(await s.next()).toBe('{"t":"joined"}');
    expect(await h.next()).toBe('{"t":"peer-joined"}');
    h.ws.send(new Uint8Array([1]));
    expect(new Uint8Array((await s.next()) as ArrayBuffer)).toEqual(new Uint8Array([1]));
  });

  it("returns 409 for a second join", async () => {
    const { c } = await pair();
    const res = await upgrade(`/v1/sessions/${c.id}/join`);
    expect(res.status).toBe(409);
  });

  it("burn from the host closes both with 4002 and later joins get 404", async () => {
    const { c, h, s } = await pair();
    h.ws.send('{"t":"burn"}');
    expect((await h.closed).code).toBe(4002);
    expect((await s.closed).code).toBe(4002);
    const res = await upgrade(`/v1/sessions/${c.id}/join`);
    expect(res.status).toBe(404);
  });

  it("ignores burn from the supporter", async () => {
    const { h, s } = await pair();
    s.ws.send('{"t":"burn"}');
    h.ws.send(new Uint8Array([5]));
    expect(new Uint8Array((await s.next()) as ArrayBuffer)).toEqual(new Uint8Array([5]));
  });

  it("expires via the alarm: host closed 4000, join gets 404", async () => {
    const c = await create();
    const h = await host(c);
    const stub = env.SESSIONS.get(env.SESSIONS.idFromName(c.id));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await h.closed).toEqual({ code: 4000, reason: "expired" });
    const res = await upgrade(`/v1/sessions/${c.id}/join`);
    expect(res.status).toBe(404);
  });

  it("closes the supporter with 4001 when the host leaves", async () => {
    const { h, s } = await pair();
    h.ws.close(1000, "bye");
    expect((await s.closed).code).toBe(4001);
  });

  it("closes the host with 4001 when the supporter leaves", async () => {
    const { h, s } = await pair();
    s.ws.close(1000, "bye");
    expect(await h.next()).toBe('{"t":"peer-left"}');
    expect((await h.closed).code).toBe(4001);
  });

  it("closes both with 1009 on a frame over 1 MiB", async () => {
    const { h, s } = await pair();
    h.ws.send(new Uint8Array(1024 * 1024 + 1));
    expect((await h.closed).code).toBe(1009);
    expect((await s.closed).code).toBe(1009);
  });

  it("rate-limits session creation per IP with 429", async () => {
    const mk = () =>
      SELF.fetch(`${ORIGIN}/v1/sessions`, { method: "POST", headers: { "cf-connecting-ip": "203.0.113.7" } });
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) codes.push((await mk()).status);
    expect(codes.slice(0, 10).every((c) => c === 201)).toBe(true);
    expect(codes).toContain(429);
  });

  it("skips rate limits with TEST_NO_RATE_LIMIT=1 for loopback clients only", async () => {
    const mk = (ip: string) =>
      worker.fetch(
        new Request(`${ORIGIN}/v1/sessions`, { method: "POST", headers: { "cf-connecting-ip": ip } }),
        { ...env, TEST_NO_RATE_LIMIT: "1" },
        createExecutionContext(),
      );
    const local: number[] = [];
    for (let i = 0; i < 12; i++) local.push((await mk("127.0.0.1")).status);
    expect(local.every((c) => c === 201)).toBe(true);
    const remote: number[] = [];
    for (let i = 0; i < 12; i++) remote.push((await mk("203.0.113.9")).status);
    expect(remote).toContain(429);
  });

  it("returns 503 disabled when RELAY_DISABLED=1", async () => {
    const res = await worker.fetch(
      new Request(`${ORIGIN}/v1/sessions`, { method: "POST" }),
      { ...env, RELAY_DISABLED: "1" },
      createExecutionContext(),
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "disabled" });
  });

  it("returns 503 busy over the global quota", async () => {
    // Quota is a single global DO whose storage earlier tests have touched.
    await runInDurableObject(env.QUOTA.get(env.QUOTA.idFromName("global")), (_i, st) =>
      st.storage.deleteAll(),
    );
    const e = { ...env, GLOBAL_SESSIONS_PER_HOUR: "1" };
    const mk = () =>
      worker.fetch(new Request(`${ORIGIN}/v1/sessions`, { method: "POST" }), e, createExecutionContext());
    expect((await mk()).status).toBe(201);
    const second = await mk();
    expect(second.status).toBe(503);
    expect(await second.json()).toEqual({ error: "busy" });
  });

  it("serves /aup with the anti-scam line, the home and privacy pages, and /version", async () => {
    const aup = await SELF.fetch(`${ORIGIN}/aup`);
    expect(aup.status).toBe(200);
    expect(await aup.text()).toContain("Only allow someone you contacted yourself");
    const root = await SELF.fetch(`${ORIGIN}/`);
    expect(root.status).toBe(200);
    const home = await root.text();
    for (const want of ["cannot read or change a session", "https://remote-assist.dev/privacy", 'href="/aup"', "github.com/onepunk/remote-assist"]) {
      expect(home).toContain(want);
    }
    const privacy = await SELF.fetch(`${ORIGIN}/privacy`, { redirect: "manual" });
    expect(privacy.status).toBe(301);
    expect(privacy.headers.get("location")).toBe("https://remote-assist.dev/privacy");
    const version = await SELF.fetch(`${ORIGIN}/version`);
    expect(await version.json()).toEqual({ commit: "unknown" });
  });

  it("a helper joins by the nameplate, which is short, and free again once used", async () => {
    const c = await create();
    expect(c.nameplate).toMatch(/^[1-9][0-9]{0,2}$/);
    const other = await create();
    expect(other.nameplate).not.toBe(c.nameplate);
    const h = await host(c);
    const res = await upgrade(`/v1/nameplates/${c.nameplate}/join`);
    expect(res.status).toBe(101);
    const s = new Peer(res.webSocket!);
    expect(await s.next()).toBe('{"t":"joined"}');
    expect(await h.next()).toBe('{"t":"peer-joined"}');
    h.ws.send(new Uint8Array([1, 2, 3]));
    expect(new Uint8Array((await s.next()) as ArrayBuffer)).toEqual(new Uint8Array([1, 2, 3]));
    // Used: the number no longer leads anywhere.
    expect((await upgrade(`/v1/nameplates/${c.nameplate}/join`)).status).toBe(404);
    // Not a nameplate, or nobody's.
    expect((await upgrade(`/v1/nameplates/abc/join`)).status).toBe(404);
    expect((await upgrade(`/v1/nameplates/0/join`)).status).toBe(404);
    expect((await upgrade(`/v1/nameplates/999999/join`)).status).toBe(404);
    h.ws.close();
    s.ws.close();
  });

  it("a session that ends unjoined gives its nameplate back", async () => {
    const c = await create();
    const h = await host(c);
    h.ws.close();
    await h.closed;
    expect((await upgrade(`/v1/nameplates/${c.nameplate}/join`)).status).toBe(404);
  });

  it("404s the old link pages and API routes for ids that are not 22-char base62", async () => {
    expect((await SELF.fetch(`${ORIGIN}/s/${"a".repeat(22)}`)).status).toBe(404);
    expect((await upgrade(`/v1/sessions/bad-id/join`)).status).toBe(404);
    expect((await upgrade(`/v1/sessions/bad-id/host?token=x`)).status).toBe(404);
  });

  it("gives 404 on join after the host left before any join", async () => {
    const c = await create();
    const h = await host(c);
    h.ws.close(1000, "bye");
    await h.closed;
    // let the DO process the close
    for (let i = 0; i < 20; i++) {
      const r = await upgrade(`/v1/sessions/${c.id}/join`);
      if (r.status === 404) return;
      expect([425, 404]).toContain(r.status);
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("never became 404");
  });

  it("GLOBAL_SESSIONS_PER_HOUR=0 blocks all creation; invalid PAIRING_TTL_SEC falls back", async () => {
    const res = await worker.fetch(
      new Request(`${ORIGIN}/v1/sessions`, { method: "POST" }),
      { ...env, GLOBAL_SESSIONS_PER_HOUR: "0" },
      createExecutionContext(),
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "busy" });
    const ttl = async (v: string) => {
      const r = await worker.fetch(
        new Request(`${ORIGIN}/v1/sessions`, { method: "POST" }),
        { ...env, PAIRING_TTL_SEC: v },
        createExecutionContext(),
      );
      const c = (await r.json()) as Created;
      const at = await runInDurableObject(env.SESSIONS.get(env.SESSIONS.idFromName(c.id)), (_i, st) =>
        st.storage.getAlarm(),
      );
      return Math.round((at! - Date.now()) / 1000);
    };
    expect(await ttl("5")).toBeLessThanOrEqual(5);
    expect(await ttl("0")).toBeGreaterThan(500);
    expect(await ttl("abc")).toBeGreaterThan(500);
  });

  it("disconnect clears session storage and its alarm", async () => {
    const { c, h } = await pair();
    h.ws.close();
    await h.closed;
    const stub = env.SESSIONS.get(env.SESSIONS.idFromName(c.id));
    const keys = () => runInDurableObject(stub, (_i, st) => st.storage.list().then((m) => [...m.keys()]));
    expect(await runInDurableObject(stub, (_i, st) => st.storage.getAlarm())).toBeNull();
    expect(await keys()).toEqual([]);
  });

  it("accepts the host token as a Bearer header; bad bearer gets 401", async () => {
    const c = await create();
    const bad = await SELF.fetch(`${ORIGIN}/v1/sessions/${c.id}/host`, {
      headers: { Upgrade: "websocket", Authorization: "Bearer nope" },
    });
    expect(bad.status).toBe(401);
    const ok = await SELF.fetch(`${ORIGIN}/v1/sessions/${c.id}/host`, {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${c.hostToken}` },
    });
    expect(ok.status).toBe(101);
  });

  it("refuses a join whose protocol version differs from the host's (409 version-mismatch)", async () => {
    const c = await create();
    const res = await upgrade(`/v1/sessions/${c.id}/host?token=${c.hostToken}&proto=1`);
    expect(res.status).toBe(101);
    const h = new Peer(res.webSocket!);
    const bad = await upgrade(`/v1/sessions/${c.id}/join?proto=2`);
    expect(bad.status).toBe(409);
    expect(await bad.json()).toEqual({ error: "version-mismatch" });
    expect(await h.next()).toBe('{"t":"version-mismatch"}');
    // The session is still open: a supporter of the same version joins.
    const ok = await upgrade(`/v1/sessions/${c.id}/join?proto=1`);
    expect(ok.status).toBe(101);
    const s = new Peer(ok.webSocket!);
    expect(await s.next()).toBe('{"t":"joined"}');
    expect(await h.next()).toBe('{"t":"peer-joined"}');
  });

  it("passes a join through when either side sent no protocol version", async () => {
    const c = await create();
    const res = await upgrade(`/v1/sessions/${c.id}/host?token=${c.hostToken}`);
    expect(res.status).toBe(101);
    new Peer(res.webSocket!);
    expect((await upgrade(`/v1/sessions/${c.id}/join?proto=7`)).status).toBe(101);
    const c2 = await create();
    const res2 = await upgrade(`/v1/sessions/${c2.id}/host?token=${c2.hostToken}&proto=1`);
    new Peer(res2.webSocket!);
    expect((await upgrade(`/v1/sessions/${c2.id}/join`)).status).toBe(101);
  });

  it("caps a joined session's lifetime: 2 h 10 min after the join, both close with 4003", async () => {
    const { c, h, s } = await pair();
    const stub = env.SESSIONS.get(env.SESSIONS.idFromName(c.id));
    const at = await runInDurableObject(stub, (_i, st) => st.storage.getAlarm());
    const left = (at! - Date.now()) / 60000;
    expect(left).toBeGreaterThan(129);
    expect(left).toBeLessThanOrEqual(130);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await h.closed).toEqual({ code: 4003, reason: "session time limit" });
    expect(await s.closed).toEqual({ code: 4003, reason: "session time limit" });
    const keys = await runInDurableObject(stub, (_i, st) => st.storage.list().then((m) => [...m.keys()]));
    expect(keys).toEqual([]);
    expect((await upgrade(`/v1/sessions/${c.id}/join`)).status).toBe(404);
  });

  it("keys IPv6 rate limits on the /64", () => {
    expect(rateKey("203.0.113.7")).toBe("203.0.113.7");
    const a = rateKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd");
    expect(a).toBe(rateKey("2001:0DB8:1:2::1"));
    expect(a).not.toBe(rateKey("2001:db8:1:3::1"));
    expect(rateKey("::1")).toBe("0:0:0:0::/64");
  });
});
