import { poolFeedPayload } from "@/lib/pool-snapshot";

/**
 * GET /api/pool-snapshot/feed — every pool created on V2, V3 and V4, in the stored shape the
 * browser keeps (src/swap/poolFeedRows.js). A browser with no copy of its own, or one far behind,
 * starts from this instead of reading millions of blocks of logs itself (see lib/pool-snapshot.js).
 *
 * New pools appear a few times a day, so the CDN holds the answer for ten minutes and serves the
 * old one while it fetches the next; the browser reads the last blocks itself.
 */
export const dynamic = "force-dynamic";
// A first read on a fresh server instance can take several seconds, longer when upstreams are slow.
export const maxDuration = 60;

export async function GET() {
  try {
    return Response.json(await poolFeedPayload(), {
      headers: { "cache-control": "public, max-age=0, s-maxage=600, stale-while-revalidate=86400" },
    });
  } catch (error) {
    console.error("[api/pool-snapshot/feed]", error);
    return Response.json({ error: "unavailable" }, { status: 503, headers: { "cache-control": "no-store" } });
  }
}
