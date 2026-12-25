import { formatUnits } from "viem";

import type { Position } from "@/swap/liquidity";
import { usdcPriceOf, type UsdcPrices } from "@/swap/poolPrices";
import type { Token } from "@/swap/types";

export type Amount = { token: Token; amount: bigint };
export type Worth = {
  /** In USDC. null when nothing in it has a price. */
  value: number | null;
  /** Addresses of the tokens in it that have none, and so are not in the value. */
  unpriced: string[];
};

/**
 * What some amounts are worth together, at the prices of the listed pools only. A token without one is
 * left out rather than taken at the price of the pool it sits in: anyone can send a wallet a position
 * in a pool of their own making, at any price.
 */
export function worthOf(amounts: Amount[], prices: UsdcPrices): Worth {
  const held = amounts.filter(({ amount }) => amount > 0n);
  const priced = held.filter(({ token }) => usdcPriceOf(prices, token) !== undefined);
  return {
    value: held.length && !priced.length ? null : priced.reduce((sum, { token, amount }) => sum + Number(formatUnits(amount, token.decimals)) * usdcPriceOf(prices, token)!, 0),
    unpriced: held.filter((entry) => !priced.includes(entry)).map(({ token }) => token.address.toLowerCase()),
  };
}

export const liquidityOf = ({ pool, amount0, amount1 }: Position): Amount[] => [
  { token: pool.token0, amount: amount0 },
  { token: pool.token1, amount: amount1 },
];
export const feesOf = ({ pool, fees0, fees1 }: Position): Amount[] => [
  { token: pool.token0, amount: fees0 },
  { token: pool.token1, amount: fees1 },
];

/** The largest first, what has no price last. */
export const byValue = (a: { worth: Worth }, b: { worth: Worth }) => (b.worth.value ?? -1) - (a.worth.value ?? -1);

/** The total in full, down to the cent: "63,254,120.55". */
export function formatTotal(value: number): string {
  if (value > 0 && value < 0.01) return "<0.01";
  return value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
