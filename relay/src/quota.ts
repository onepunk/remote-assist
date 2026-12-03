import { DurableObject } from "cloudflare:workers";

/** Global hourly session-creation counter. One instance ("global"). */
export class Quota extends DurableObject {
  /** Returns true and counts the creation if under `limit` this hour. */
  async take(limit: number): Promise<boolean> {
    const hour = Math.floor(Date.now() / 3_600_000);
    const key = `h:${hour}`;
    const count = (await this.ctx.storage.get<number>(key)) ?? 0;
    if (count >= limit) return false;
    await this.ctx.storage.deleteAll();
    await this.ctx.storage.put(key, count + 1);
    return true;
  }
}
