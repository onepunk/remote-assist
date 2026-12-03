import { DurableObject } from "cloudflare:workers";

/**
 * Nameplates: the short number at the start of a code ("7" in
 * "7-crossover-clockwork"), as in Magic Wormhole. Each points at one
 * session until a helper has joined it or it has ended, and is then free
 * to be used again. One instance ("global").
 *
 * Storage: `n:<nameplate>` -> { id, exp }. An entry past `exp` (the
 * session's pairing deadline) counts as free, so a release that never
 * arrives can't hold a number for good.
 */
type Entry = { id: string; exp: number };

export const NAMEPLATE_RE = /^[1-9][0-9]{0,5}$/;

export class Nameplates extends DurableObject {
  private async live(): Promise<Map<string, Entry>> {
    const all = await this.ctx.storage.list<Entry>({ prefix: "n:" });
    const now = Date.now();
    const stale = [...all].filter(([, e]) => e.exp <= now).map(([k]) => k);
    if (stale.length) await this.ctx.storage.delete(stale);
    for (const k of stale) all.delete(k);
    return all;
  }

  /**
   * Picks a free nameplate for session `id`, as short as possible: at
   * random among the free 1-digit numbers, then 2, then 3, then random
   * 4-6 digit ones (Magic Wormhole's mailbox server does the same).
   */
  async allocate(id: string, ttlSec: number): Promise<string> {
    const taken = await this.live();
    const pick = (n: number) => crypto.getRandomValues(new Uint32Array(1))[0] % n;
    let chosen: string | undefined;
    for (let size = 1; size <= 3 && !chosen; size++) {
      const free: string[] = [];
      for (let i = 10 ** (size - 1); i < 10 ** size; i++) if (!taken.has(`n:${i}`)) free.push(String(i));
      if (free.length) chosen = free[pick(free.length)];
    }
    for (let tries = 0; tries < 1000 && !chosen; tries++) {
      const n = String(1000 + pick(999_000));
      if (!taken.has(`n:${n}`)) chosen = n;
    }
    if (!chosen) throw new Error("no free nameplate");
    await this.ctx.storage.put<Entry>(`n:${chosen}`, { id, exp: Date.now() + ttlSec * 1000 });
    return chosen;
  }

  /** The session a nameplate points at, if any. */
  async lookup(nameplate: string): Promise<string | undefined> {
    const e = await this.ctx.storage.get<Entry>(`n:${nameplate}`);
    return e && e.exp > Date.now() ? e.id : undefined;
  }

  /** Frees a nameplate, if it still points at session `id`. */
  async release(nameplate: string, id: string): Promise<void> {
    const e = await this.ctx.storage.get<Entry>(`n:${nameplate}`);
    if (e?.id === id) await this.ctx.storage.delete(`n:${nameplate}`);
  }
}
