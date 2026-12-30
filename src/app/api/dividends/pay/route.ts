import { refreshBoosts } from "@/lib/boost-keeper";
import { payDividends } from "@/lib/dividend-keeper";
import { keeperRoute } from "@/lib/keeper-route";

/**
 * GET /api/dividends/pay — pays the swap fees that came in USDC and aUSD to those who lock AETHER, then
 * ends the staking boosts of those who no longer do. Called every hour.
 */
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export const GET = keeperRoute("dividends/pay", async (keeper) => {
  await payDividends(keeper);
  await refreshBoosts(keeper);
});
