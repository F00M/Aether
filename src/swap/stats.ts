import { formatUnits } from "viem";

import { AUSD, TOKENS } from "../config/tokens";
import type { SwapRecord } from "./activity";
import { usdcPriceOf, type UsdcPrices } from "./poolPrices";
import { USDC_ADDRESS, WETH } from "./quoteConfig";
import type { Token } from "./types";

/**
 * Totals over the diamond's swap history. Pure: the same swaps, prices and clock give the same
 * numbers, so the page can recompute per date range without another RPC round.
 *
 * Volume and fees are in USDC. A swap against USDC or aUSD is counted at the dollars that changed
 * hands; any other at what its tokens are worth in the pools now, because Sepolia has no price feed
 * and no record of past prices worth trusting. A fee is its part of the swap it was taken from.
 */
export type StatsBucket = {
  /** Local midnight that opens the bucket, in ms. */
  start: number;
  /** How many days the bucket spans (1, or 7 on long ranges). */
  days: number;
  swaps: number;
  /** In USDC. */
  volume: number;
};

export type TokenTotal = {
  token: `0x${string}`;
  amount: bigint;
  /** In USDC; null when none of the swaps it came from could be valued. */
  value: number | null;
  swaps: number;
};
export type PairTotal = { tokens: [`0x${string}`, `0x${string}`]; swaps: number };

export type Stats = {
  swaps: number;
  wallets: number;
  /** In USDC. */
  volume: number;
  /** Swaps between tokens without a price, which `volume` leaves out. */
  unpriced: number;
  /** Protocol fees by the token they were taken in, the most valuable first and those without a value last. */
  fees: TokenTotal[];
  /** All of them together, in USDC. */
  feeValue: number;
  /** Most traded pairs regardless of direction. */
  pairs: PairTotal[];
  buckets: StatsBucket[];
};

const DAY_MS = 86_400_000;
// Past this many daily columns they stop being readable; group by week instead.
const MAX_DAILY_BUCKETS = 60;

const startOfLocalDay = (ms: number) => {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
};

const LISTED = new Map((TOKENS as Token[]).map((token) => [token.address.toLowerCase(), token]));
// Whose price can be relied on, most first: dollars, then ETH, which is recorded as WETH.
const TRUSTED = [[USDC_ADDRESS, AUSD.address], [WETH]].map((group) => new Set(group.map((address) => address.toLowerCase())));

/** What an amount is worth in USDC, or null for a token without a price. */
function valueOf(address: string, amount: bigint, prices: UsdcPrices): number | null {
  const token = LISTED.get(address.toLowerCase());
  const price = token && usdcPriceOf(prices, token);
  return price === undefined ? null : Number(formatUnits(amount, token!.decimals)) * price;
}

/** The size of a swap in USDC, or null when neither of its tokens has a price. */
function sizeOf(swap: SwapRecord, prices: UsdcPrices): number | null {
  const paid = valueOf(swap.tokenIn, swap.amountIn, prices);
  // amountOut is what the recipient got; the fee came out of the same output.
  const got = valueOf(swap.tokenOut, swap.amountOut + swap.feeAmount, prices);
  for (const trusted of TRUSTED) {
    if (paid !== null && trusted.has(swap.tokenIn.toLowerCase())) return paid;
    if (got !== null && trusted.has(swap.tokenOut.toLowerCase())) return got;
  }
  // Between two others the lower one: a price from a thin pool is wrong upwards by any factor.
  return paid !== null && got !== null ? Math.min(paid, got) : (paid ?? got);
}

/**
 * @param prices What tokens are worth now, from the pools.
 * @param rangeDays Only swaps from the last N days (by local calendar day, today included); null
 *   for the whole history.
 */
export function buildStats(swaps: SwapRecord[], { prices, now, rangeDays }: { prices: UsdcPrices; now: number; rangeDays: number | null }): Stats {
  const today = startOfLocalDay(now);
  const dated = swaps.filter((swap) => swap.timestamp != null);
  const oldest = dated.reduce((min, swap) => Math.min(min, swap.timestamp! * 1000), now);
  const rangeStart = rangeDays == null ? startOfLocalDay(oldest) : today - (rangeDays - 1) * DAY_MS;
  // An undated swap can't be placed in a range, so it only counts toward the whole history.
  const inRange = rangeDays == null ? swaps : dated.filter((swap) => swap.timestamp! * 1000 >= rangeStart);

  const totalDays = Math.max(1, Math.round((today - rangeStart) / DAY_MS) + 1);
  const span = totalDays > MAX_DAILY_BUCKETS ? 7 : 1;
  const buckets: StatsBucket[] = [];
  for (let day = 0; day < totalDays; day += span) {
    // Calendar arithmetic, not +24h: a daylight-saving day is not 86,400s long.
    const start = new Date(rangeStart);
    start.setDate(start.getDate() + day);
    buckets.push({ start: start.getTime(), days: Math.min(span, totalDays - day), swaps: 0, volume: 0 });
  }

  const wallets = new Set<string>();
  const fees = new Map<string, TokenTotal>();
  const pairs = new Map<string, PairTotal>();
  let volume = 0;
  let unpriced = 0;

  for (const swap of inRange) {
    wallets.add(swap.sender.toLowerCase());
    const size = sizeOf(swap, prices);
    if (size === null) unpriced++;
    else volume += size;

    if (swap.feeAmount > 0n) {
      const key = swap.tokenOut.toLowerCase();
      const total = fees.get(key) ?? { token: swap.tokenOut, amount: 0n, value: null, swaps: 0 };
      total.amount += swap.feeAmount;
      if (size !== null) total.value = (total.value ?? 0) + size * (Number(swap.feeAmount) / Number(swap.amountOut + swap.feeAmount));
      total.swaps++;
      fees.set(key, total);
    }

    const [a, b] = [swap.tokenIn, swap.tokenOut].sort((x, y) => x.toLowerCase().localeCompare(y.toLowerCase()));
    const pairKey = `${a}/${b}`.toLowerCase();
    const pair = pairs.get(pairKey) ?? { tokens: [a, b], swaps: 0 };
    pair.swaps++;
    pairs.set(pairKey, pair);

    if (swap.timestamp != null) {
      const at = swap.timestamp * 1000;
      // Buckets are few; the last one that starts at or before the swap is its bucket.
      for (let index = buckets.length - 1; index >= 0; index--) {
        if (at >= buckets[index].start) {
          buckets[index].swaps++;
          buckets[index].volume += size ?? 0;
          break;
        }
      }
    }
  }

  const feeTotals = [...fees.values()];

  return {
    swaps: inRange.length,
    wallets: wallets.size,
    volume,
    unpriced,
    fees: feeTotals.sort((x, y) => (y.value ?? -1) - (x.value ?? -1) || y.swaps - x.swaps),
    feeValue: feeTotals.reduce((sum, fee) => sum + (fee.value ?? 0), 0),
    pairs: [...pairs.values()].sort((x, y) => y.swaps - x.swaps),
    buckets,
  };
}
