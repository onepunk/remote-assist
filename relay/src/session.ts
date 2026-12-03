import { DurableObject } from "cloudflare:workers";
import type { Env } from "./index";

const MAX_FRAME = 1024 * 1024;

// "done" = a supporter joined and then someone left, or the joined session
// hit its time limit (join -> 409). The others map to 410.
type Ended = "expired" | "burned" | "done" | "left";
const CLEANUP_MS = 24 * 3600 * 1000;
// A joined session lives at most this long: the host's own 2 h cap plus
// slack. The relay enforces it too, so a session never outlives its peers'
// limits here, whatever they do.
const LIFETIME_MS = (2 * 60 + 10) * 60 * 1000;
// A protocol version as sent in ?proto= (see Go proto.Version).
const PROTO_RE = /^[0-9]{1,6}$/;

/**
 * One pairing session: exactly one host and one supporter.
 *
 * Binary frames are forwarded verbatim, and only while both peers are
 * connected. Frames the host sends before a supporter has joined are dropped;
 * the host waits for the {"t":"peer-joined"} control frame before sending.
 *
 * Storage: `th` (SHA-256 of the host token), `hp` (the host's protocol
 * version, when it sent one), `np` (its nameplate, until a helper joins)
 * and `joined`. When the session ends all of it
 * is deleted and only an `ended` tombstone remains, so later joins get
 * 410/409 instead of looking like a never-existing session.
 *
 * Alarm: the pairing TTL until a supporter joins, then the lifetime cap.
 */
export class Session extends DurableObject<Env> {
  async init(tokenHash: ArrayBuffer, ttlSec: number, id?: string, nameplate?: string): Promise<void> {
    await this.ctx.storage.put("th", tokenHash);
    if (id && nameplate) await this.ctx.storage.put("np", { id, nameplate });
    await this.ctx.storage.setAlarm(Date.now() + ttlSec * 1000);
  }

  private sock(tag: "host" | "support"): WebSocket | undefined {
    return this.ctx.getWebSockets(tag)[0];
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    // Hash first: a non-storage await opens the input gate, so nothing read
    // from storage may be held across it.
    const given =
      url.pathname === "/host"
        ? await crypto.subtle.digest("SHA-256", new TextEncoder().encode(hostToken(req, url)))
        : undefined;
    const ended = await this.ctx.storage.get<Ended>("ended");
    const th = await this.ctx.storage.get<ArrayBuffer>("th");
    if (!th && !ended) return json({ error: "not-found" }, 404);

    if (url.pathname === "/host") {
      if (ended) return json({ error: "gone" }, 410);
      if (!th || !crypto.subtle.timingSafeEqual(given!, th)) return json({ error: "unauthorized" }, 401);
      if (this.sock("host")) return json({ error: "host-connected" }, 409);
      const hp = url.searchParams.get("proto");
      if (hp !== null && PROTO_RE.test(hp)) await this.ctx.storage.put("hp", hp);
      return this.accept("host");
    }

    // /join
    if (ended && ended !== "done") return json({ error: "gone" }, 410);
    if (ended === "done" || (await this.ctx.storage.get("joined"))) {
      return json({ error: "already-joined" }, 409);
    }
    const hostSock = this.sock("host");
    if (!hostSock) return json({ error: "host-not-connected" }, 425);
    // Both sides name their protocol version: a supporter of another
    // version is turned away before pairing, and the host is told. Either
    // side without one (an older client) passes; the peers compare again in
    // their Hello.
    const jp = url.searchParams.get("proto");
    const hp = await this.ctx.storage.get<string>("hp");
    if (jp !== null && PROTO_RE.test(jp) && hp !== undefined && jp !== hp) {
      hostSock.send('{"t":"version-mismatch"}');
      return json({ error: "version-mismatch" }, 409);
    }
    await this.ctx.storage.put("joined", true);
    await this.freeNameplate(); // the helper has found the session: the number can go round again
    await this.ctx.storage.setAlarm(Date.now() + LIFETIME_MS);
    const res = this.accept("support");
    const s = this.sock("support")!;
    s.send('{"t":"joined"}');
    hostSock.send('{"t":"peer-joined"}');
    return res;
  }

  private accept(tag: "host" | "support"): Response {
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [tag]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws: WebSocket, msg: string | ArrayBuffer): Promise<void> {
    if (typeof msg === "string") {
      if (this.ctx.getTags(ws)[0] !== "host") return;
      let t: unknown;
      try {
        t = JSON.parse(msg)?.t;
      } catch {
        return;
      }
      if (t === "burn") await this.end("burned", 4002, "burned");
      return;
    }
    if (msg.byteLength > MAX_FRAME) {
      await this.end("done", 1009, "frame too large");
      return;
    }
    const other = this.sock(this.ctx.getTags(ws)[0] === "host" ? "support" : "host");
    if (other && this.sock("support")) other.send(msg);
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    await this.onGone(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.onGone(ws);
  }

  private async onGone(ws: WebSocket): Promise<void> {
    if (await this.ctx.storage.get("ended")) return;
    const wasSupport = this.ctx.getTags(ws)[0] === "support";
    if (wasSupport) this.sock("host")?.send('{"t":"peer-left"}');
    await this.end((await this.ctx.storage.get("joined")) ? "done" : "left", 4001, "peer left");
  }

  async alarm(): Promise<void> {
    if (await this.ctx.storage.get("ended")) {
      // Tombstone cleanup: the relay keeps nothing once a session is over.
      await this.ctx.storage.deleteAll();
      return;
    }
    if (await this.ctx.storage.get("joined")) {
      await this.end("done", 4003, "session time limit");
      return;
    }
    await this.end("expired", 4000, "expired");
  }

  /** Gives the session's nameplate back, once. */
  private async freeNameplate(): Promise<void> {
    const np = await this.ctx.storage.get<{ id: string; nameplate: string }>("np");
    if (!np) return;
    await this.ctx.storage.delete("np");
    await this.env.NAMEPLATES.get(this.env.NAMEPLATES.idFromName("global")).release(np.nameplate, np.id);
  }

  private async end(state: Ended, code: number, reason: string): Promise<void> {
    await this.freeNameplate();
    await this.ctx.storage.deleteAll();
    await this.ctx.storage.put("ended", state);
    await this.ctx.storage.setAlarm(Date.now() + CLEANUP_MS);
    for (const w of this.ctx.getWebSockets()) {
      try {
        w.close(code, reason);
      } catch {
        // already closed
      }
    }
  }
}

function hostToken(req: Request, url: URL): string {
  const m = /^Bearer (.+)$/i.exec(req.headers.get("authorization") ?? "");
  return m ? m[1] : (url.searchParams.get("token") ?? "");
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
