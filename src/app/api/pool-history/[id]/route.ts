import { isCrossSite, isRateLimited, json } from "@/lib/api-proxy";
import { poolHistoryPayload } from "@/lib/pool-history";

/**
 * GET /api/pool-history/<id> — what a pool traded over the last month, from its own events (see
 * lib/pool-history.js). `id` is the address of a V2 or V3 pool, or the 32-byte id of a V4 one.
 *
 * The CDN holds the answer for ten seconds and serves it for half a minute more while the next one is
 * read. The browser adds the blocks since by itself.
 */
export const dynamic = "force-dynamic";
// A first read on a fresh server instance can take several seconds, longer when upstreams are slow.
export const maxDuration = 60;

const PER_MINUTE = 120;

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (isCrossSite(request)) return json({ error: "cross_site" }, 403);
  const id = (await params).id.toLowerCase();
  if (!/^0x([0-9a-f]{40}|[0-9a-f]{64})$/.test(id)) return json({ error: "bad_request" }, 400);
  if (isRateLimited(request, "pool-history", PER_MINUTE)) return json({ error: "rate_limited" }, 429);
  try {
    return Response.json(await poolHistoryPayload(id), {
      headers: { "cache-control": "public, max-age=0, s-maxage=10, stale-while-revalidate=30" },
    });
  } catch (error) {
    console.error("[api/pool-history]", error);
    return json({ error: "unavailable" }, 503);
  }
}
