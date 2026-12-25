import { createHash, timingSafeEqual } from "node:crypto";

import { isHex } from "viem";

import { json, serverKey } from "./api-proxy";
import { startRun, type Keeper, type KeeperRun } from "./keeper";

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * The handler of a route a schedule in vercel.json calls to have the keeper do `work`. Vercel sends
 * CRON_SECRET as the bearer token; nobody else gets past that. Server-only.
 */
export function keeperRoute(name: string, work: (keeper: Keeper) => Promise<void>) {
  // Two runs at once would send with the same nonces.
  let running: Promise<KeeperRun> | null = null;
  async function start(key: `0x${string}`): Promise<KeeperRun> {
    const keeper = startRun(key);
    await work(keeper);
    await keeper.landed();
    return keeper.run;
  }

  return async function GET(request: Request): Promise<Response> {
    const secret = serverKey("CRON_SECRET");
    const given = request.headers.get("authorization") ?? "";
    if (!secret || !timingSafeEqual(digest(given), digest(`Bearer ${secret}`))) return json({ error: "unauthorized" }, 401);

    const key = serverKey("DIVIDENDS_KEEPER_KEY");
    if (!key || !isHex(key) || key.length !== 66) return json({ error: "DIVIDENDS_KEEPER_KEY is not set" }, 503);

    try {
      running ??= start(key).finally(() => { running = null; });
      const run = await running;
      console.info(`[api/dividends/${name}]`, JSON.stringify(run));
      return json(run);
    } catch {
      // Not the error itself: it can quote an endpoint, key included.
      console.error(`[api/dividends/${name}] the network did not answer`);
      return json({ error: "unavailable" }, 503);
    }
  };
}
