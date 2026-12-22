import { v4PoolsPayload } from "@/lib/pool-snapshot";

/**
 * GET /api/pool-snapshot/v4 — the Uniswap V4 pools between listed tokens that have liquidity in
 * range, each with its price and what it holds (see lib/pool-snapshot.js). Read by the Pools list
 * only: a pool's own page reads that pool from the chain.
 *
 * The CDN holds the answer for 30 seconds and serves the old one while it fetches the next.
 */
export const dynamic = "force-dynamic";
// A first read on a fresh server instance can take several seconds, longer when upstreams are slow.
export const maxDuration = 60;

export async function GET() {
  try {
    return Response.json(await v4PoolsPayload(), {
      headers: { "cache-control": "public, max-age=0, s-maxage=30, stale-while-revalidate=600" },
    });
  } catch (error) {
    console.error("[api/pool-snapshot/v4]", error);
    return Response.json({ error: "unavailable" }, { status: 503, headers: { "cache-control": "no-store" } });
  }
}
