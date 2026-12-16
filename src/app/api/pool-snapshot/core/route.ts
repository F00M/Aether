import { corePairsPayload } from "@/lib/pool-snapshot";

/**
 * GET /api/pool-snapshot/core — the V3 and V2 pools between every pair of listed tokens, as the
 * factories answer them (src/swap/corePairs.js). The router asks the factories about these pairs
 * on every first visit; this answers them from one cached read instead.
 *
 * They change only when such a pool is created, so the CDN holds the answer for an hour and serves
 * the old one for a day while it fetches the next.
 */
export const dynamic = "force-dynamic";
// A first read on a fresh server instance can take several seconds, longer when upstreams are slow.
export const maxDuration = 60;

export async function GET() {
  try {
    const payload = await corePairsPayload();
    if (!Object.keys(payload.pairs).length) {
      return Response.json({ error: "unavailable" }, { status: 503, headers: { "cache-control": "no-store" } });
    }
    return Response.json(payload, {
      headers: { "cache-control": "public, max-age=0, s-maxage=3600, stale-while-revalidate=86400" },
    });
  } catch (error) {
    console.error("[api/pool-snapshot/core]", error);
    return Response.json({ error: "unavailable" }, { status: 503, headers: { "cache-control": "no-store" } });
  }
}
