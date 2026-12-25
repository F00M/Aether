import { worthOf } from "@/components/portfolio/portfolio-value";
import { madeOf, type Stakeable, type Staking } from "@/swap/aetherStaking";
import type { UsdcPrices } from "@/swap/poolPrices";

/** What some of the staked token is worth in USDC; null when a part of it has no price. */
export function valueOf(what: Stakeable, staking: Staking, amount: bigint, prices: UsdcPrices): number | null {
  const { value, unpriced } = worthOf(madeOf(what, staking, amount), prices);
  return unpriced.length ? null : value;
}
