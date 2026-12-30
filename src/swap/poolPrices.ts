import { formatUnits } from "viem";

import { AUSD, TOKENS } from "../config/tokens";
import { isNative, type Pool } from "./liquidity";
import { WETH } from "./quoteConfig";
import type { Token } from "./types";
import { priceAtSqrtRatio } from "./v3Math";

/**
 * What each token is worth in USDC, worked out from the pools alone: Sepolia has no price feed. It
 * is an estimate, good for comparing pools with each other, and nothing is ever traded on it.
 */
export type UsdcPrices = Map<string, number>;

const USDC = (TOKENS as Token[]).find((token) => token.symbol === "USDC") as Token;
const Q96 = 2 ** 96;

/** ETH and WETH are one price. */
const keyOf = (token: Token) => (isNative(token) ? WETH : token.address).toLowerCase();

export const usdcPriceOf = (prices: UsdcPrices, token: Token): number | undefined => prices.get(keyOf(token));

/** What one `base` is worth in `quote`; null when no pool says what one of them is worth. */
export function marketPrice(prices: UsdcPrices, base: Token, quote: Token): number | null {
  const baseWorth = usdcPriceOf(prices, base);
  const quoteWorth = usdcPriceOf(prices, quote);
  return baseWorth && quoteWorth ? baseWorth / quoteWorth : null;
}

/**
 * Starting from USDC, the next token to get a price is always the one whose best pool holds the
 * most on the side already priced. Anyone can open a pool at any price with next to nothing in it;
 * taking the deepest pool first keeps those from setting a price the real ones already give.
 */
export function usdcPrices(pools: Pool[]): UsdcPrices {
  const edges = pools
    .filter((pool) => pool.liquidity > 0n)
    .map((pool) => {
      // What can be traded near the price, which for a pool with most of its deposits far from it is
      // a lot less than its balance. Both are in human units.
      const root = Number(pool.sqrtPriceX96) / Q96;
      const near0 = Number(pool.liquidity) / root / 10 ** pool.token0.decimals;
      const near1 = (Number(pool.liquidity) * root) / 10 ** pool.token1.decimals;
      return {
        key0: keyOf(pool.token0),
        key1: keyOf(pool.token1),
        held0: Math.min(near0, Number(formatUnits(pool.balance0, pool.token0.decimals))),
        held1: Math.min(near1, Number(formatUnits(pool.balance1, pool.token1.decimals))),
        // token1 per token0
        price: priceAtSqrtRatio(pool.sqrtPriceX96, pool.token0.decimals, pool.token1.decimals),
      };
    });

  // aUSD is minted and redeemed one for one with USDC, whatever a pool of it says.
  const prices: UsdcPrices = new Map([USDC, AUSD].map((token) => [keyOf(token), 1]));
  for (;;) {
    let next: { key: string; price: number; depth: number } | null = null;
    for (const { key0, key1, held0, held1, price } of edges) {
      const price0 = prices.get(key0);
      const price1 = prices.get(key1);
      if (price0 !== undefined && price1 === undefined) {
        const depth = held0 * price0;
        if (depth > (next?.depth ?? 0)) next = { key: key1, price: price0 / price, depth };
      } else if (price1 !== undefined && price0 === undefined) {
        const depth = held1 * price1;
        if (depth > (next?.depth ?? 0)) next = { key: key0, price: price1 * price, depth };
      }
    }
    if (!next) return prices;
    prices.set(next.key, next.price);
  }
}
