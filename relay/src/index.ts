import { NAMEPLATE_RE, Nameplates } from "./nameplates";
import { Quota } from "./quota";
import { Session } from "./session";
import { aupPage, homePage, privacyPage } from "./pages";

export { Nameplates, Quota, Session };

export interface Env {
  SESSIONS: DurableObjectNamespace<Session>;
  QUOTA: DurableObjectNamespace<Quota>;
  NAMEPLATES: DurableObjectNamespace<Nameplates>;
  CREATE_LIMIT?: RateLimit;
  JOIN_LIMIT?: RateLimit;
  RELAY_DISABLED: string;
  GLOBAL_SESSIONS_PER_HOUR: string;
  PAIRING_TTL_SEC: string;
  /** The git commit deployed, shown at /version (`wrangler deploy --var RELAY_COMMIT:<sha>`). */
  RELAY_COMMIT?: string;
  /** "1" turns the rate limits off for loopback clients only (the tests' wrangler dev). */
  TEST_NO_RATE_LIMIT?: string;
}

const ID_RE = /^[0-9A-Za-z]{22}$/;
const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function randomId(): string {
  let out = "";
  while (out.length < 22) {
    for (const b of crypto.getRandomValues(new Uint8Array(32))) {
      if (b < 248 && out.length < 22) out += B62[b % 62]; // 248 = 4*62, no modulo bias
    }
  }
  return out;
}

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Rate-limit key: IPv6 addresses collapse to their /64 so one host can't dodge limits by rotating suffixes. */
export function rateKey(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [head, tail = ""] = ip.split("::");
  const h = head ? head.split(":") : [];
  const t = ip.includes("::") && tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return groups.slice(0, 4).map((g) => g.toLowerCase().replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

/** Strict positive-or-zero integer parse; anything else returns the default. */
export function parseIntVar(v: string | undefined, def: number, min: number): number {
  if (v === undefined || !/^\d+$/.test(v.trim())) return def;
  const n = parseInt(v, 10);
  return n >= min ? n : def;
}

async function limited(rl: RateLimit | undefined, req: Request, env: Env): Promise<boolean> {
  // Cloudflare always sets cf-connecting-ip; absent only on a local dev server.
  const ip = req.headers.get("cf-connecting-ip");
  if (!rl || !ip) return false;
  // Cloudflare sets cf-connecting-ip to the real client, never a loopback address.
  if (env.TEST_NO_RATE_LIMIT === "1" && (ip.startsWith("127.") || ip === "::1")) return false;
  const { success } = await rl.limit({ key: rateKey(ip) });
  return !success;
}

async function createSession(req: Request, env: Env): Promise<Response> {
  if (env.RELAY_DISABLED === "1") return json({ error: "disabled" }, 503);
  if (await limited(env.CREATE_LIMIT, req, env)) return json({ error: "rate-limited" }, 429);
  const limit = parseIntVar(env.GLOBAL_SESSIONS_PER_HOUR, 2000, 0);
  if (!(await env.QUOTA.get(env.QUOTA.idFromName("global")).take(limit))) {
    return json({ error: "busy" }, 503);
  }
  const id = randomId();
  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const ttl = parseIntVar(env.PAIRING_TTL_SEC, 600, 1);
  const nameplate = await env.NAMEPLATES.get(env.NAMEPLATES.idFromName("global")).allocate(id, ttl);
  await env.SESSIONS.get(env.SESSIONS.idFromName(id)).init(hash, ttl, id, nameplate);
  return json({ id, hostToken: token, nameplate }, 201);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;

    if (p === "/" && req.method === "GET") return homePage();
    if (p === "/aup" && req.method === "GET") return aupPage();
    if (p === "/privacy" && req.method === "GET") return privacyPage();
    // What is deployed: set at deploy time (README, Run your own relay).
    if (p === "/version" && req.method === "GET") return json({ commit: env.RELAY_COMMIT || "unknown" }, 200);
    if (p === "/v1/sessions" && req.method === "POST") return createSession(req, env);

    // A helper who has only the code joins by its nameplate.
    const np = /^\/v1\/nameplates\/([^/]+)\/join$/.exec(p);
    if (np && req.method === "GET") {
      if (!NAMEPLATE_RE.test(np[1])) return json({ error: "not-found" }, 404);
      if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return json({ error: "websocket-required" }, 426);
      }
      if (await limited(env.JOIN_LIMIT, req, env)) return json({ error: "rate-limited" }, 429);
      const id = await env.NAMEPLATES.get(env.NAMEPLATES.idFromName("global")).lookup(np[1]);
      if (!id) return json({ error: "not-found" }, 404);
      return env.SESSIONS.get(env.SESSIONS.idFromName(id)).fetch(new Request(`https://session/join${url.search}`, req));
    }

    const m = /^\/v1\/sessions\/([^/]+)\/(host|join)$/.exec(p);
    if (m && req.method === "GET") {
      const [, id, role] = m;
      if (!ID_RE.test(id)) return json({ error: "not-found" }, 404);
      if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return json({ error: "websocket-required" }, 426);
      }
      if (await limited(env.JOIN_LIMIT, req, env)) return json({ error: "rate-limited" }, 429);
      const stub = env.SESSIONS.get(env.SESSIONS.idFromName(id));
      return stub.fetch(new Request(`https://session/${role}${url.search}`, req));
    }
    return json({ error: "not-found" }, 404);
  },
};
