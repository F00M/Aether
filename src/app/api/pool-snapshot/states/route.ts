import { after } from "next/server";

import { poolStatesPayload } from "@/lib/pool-snapshot";

/**
 * GET /api/pool-snapshot/states — the state of every pool in the feed, read a few seconds ago:
 * live pools in full, dead ones by short key (see lib/pool-snapshot.js). The router screens
 * candidates from this instead of reading ~17k pools per browser; prices are still read fresh.
 *
 * The CDN holds the answer for 15 seconds, then serves it for up to four minutes more while the
 * next one is read, so many visitors cost one read. The browser screens with state up to five
 * minutes old, so a stale answer is still used.
 */
export const dynamic = "force-dynamic";
// A first read on a fresh server instance can take several seconds, longer when upstreams are slow.
export const maxDuration = 60;

export async function GET() {
  try {
    const { payload, pending } = await poolStatesPayload();
    // The next read, when this answer is the previous one: kept running after the response.
    if (pending) after(() => pending);
    if (!payload.live.length) {
      return Response.json({ error: "unavailable" }, { status: 503, headers: { "cache-control": "no-store" } });
    }
    return Response.json(payload, {
      headers: { "cache-control": "public, max-age=0, s-maxage=15, stale-while-revalidate=240" },
    });
  } catch (error) {
    console.error("[api/pool-snapshot/states]", error);
    return Response.json({ error: "unavailable" }, { status: 503, headers: { "cache-control": "no-store" } });
  }
}
