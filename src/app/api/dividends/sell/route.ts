import { sellFees } from "@/lib/dividend-keeper";
import { keeperRoute } from "@/lib/keeper-route";

/**
 * GET /api/dividends/sell — the same for the fees that came in any other token, swapped to aUSD first.
 * Called every six hours: it takes far more CPU, of which the host allows so much a month.
 */
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export const GET = keeperRoute("dividends/sell", sellFees);
