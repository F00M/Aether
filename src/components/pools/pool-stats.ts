import { formatUnits } from "viem";

import { currentPrice, hasPrice, type Orientation } from "@/components/pools/pool-format";
import type { Pool } from "@/swap/liquidity";
import type { PoolDay, PoolHistory, PoolTrade } from "@/swap/poolData";
import { usdcPriceOf, type UsdcPrices } from "@/swap/poolPrices";

/** What a pool's figures are counted in, and what one of each of its tokens is worth in it. */
export type PoolUnit = { symbol: string; price0: number; price1: number };

/** A pool's headline numbers, in its unit. */
export type PoolSummary = {
  /** Everything the pool holds. */
  tvl: number;
  volume24h: number;
  /** What liquidity providers earned: the fee tier's cut of the volume. */
  fees24h: number;
  /** A day's fees over the value locked, annualised. Null for an empty pool. */
  apr: number | null;
};

/**
 * USDC wherever one of the two tokens has a price in it, so that pools compare: each token at its
 * market price, or at the pool's own when it trades nowhere else. A pool of two tokens without a
 * price is counted in its quote token. Null when there is nothing to value it by.
 */
export function unitOf(pool: Pool, orientation: Orientation, prices: UsdcPrices): PoolUnit | null {
  const known0 = usdcPriceOf(prices, pool.token0);
  const known1 = usdcPriceOf(prices, pool.token1);
  if (known0 !== undefined && known1 !== undefined) return { symbol: "USDC", price0: known0, price1: known1 };
  if (!hasPrice(pool, orientation)) return null;

  // token1 per token0
  const price = orientation.inverted ? 1 / currentPrice(pool, orientation) : currentPrice(pool, orientation);
  if (known0 !== undefined) return { symbol: "USDC", price0: known0, price1: known0 / price };
  if (known1 !== undefined) return { symbol: "USDC", price0: known1 * price, price1: known1 };
  return orientation.inverted ? { symbol: orientation.quote.symbol, price0: 1, price1: 1 / price } : { symbol: orientation.quote.symbol, price0: price, price1: 1 };
}

/** The quote-token side of a trade. */
const quoteVolume = (trade: { volume0: number; volume1: number }, { inverted }: Orientation) => (inverted ? trade.volume0 : trade.volume1);
/** A trade's price as shown: quote per base. */
const shownPrice = (trade: PoolTrade, { inverted }: Orientation) => (inverted ? 1 / trade.price : trade.price);

/** Everything the pool holds, in its unit. */
export const tvlOf = (pool: Pool, unit: PoolUnit): number =>
  Number(formatUnits(pool.balance0, pool.token0.decimals)) * unit.price0 + Number(formatUnits(pool.balance1, pool.token1.decimals)) * unit.price1;

/** `traded` is a day's volume in the quote token. */
function figures(pool: Pool, { inverted }: Orientation, unit: PoolUnit, traded: number): PoolSummary {
  const tvl = tvlOf(pool, unit);
  const volume24h = traded * (inverted ? unit.price0 : unit.price1);
  // The fee is a share of what is paid in, in hundredths of a basis point.
  const fees24h = (volume24h * pool.fee) / 1_000_000;
  return { tvl, volume24h, fees24h, apr: tvl > 0 ? ((fees24h * 365) / tvl) * 100 : null };
}

/** The figures from the pool list's one-day read. */
export const summarizeDay = (pool: Pool, orientation: Orientation, unit: PoolUnit, day: PoolDay | undefined): PoolSummary =>
  figures(pool, orientation, unit, day ? quoteVolume(day, orientation) : 0);

/** The same from a pool's own history. */
export function summarize(pool: Pool, orientation: Orientation, unit: PoolUnit, history: PoolHistory): PoolSummary {
  const since = history.to - 86_400;
  const traded = history.trades.reduce((sum, trade) => (trade.time >= since ? sum + quoteVolume(trade, orientation) : sum), 0);
  return figures(pool, orientation, unit, traded);
}

export const CHART_RANGES = [
  { id: "24h", label: "24H", seconds: 86_400, buckets: 48 },
  { id: "7d", label: "7D", seconds: 7 * 86_400, buckets: 56 },
  { id: "30d", label: "30D", seconds: 30 * 86_400, buckets: 60 },
] as const;
export type ChartRangeId = (typeof CHART_RANGES)[number]["id"];

export type ChartBucket = {
  /** Unix seconds. */
  start: number;
  end: number;
  /** The price at the bucket's end; null before the first trade the history knows of. */
  price: number | null;
  /** Quote token traded inside the bucket. */
  volume: number;
  trades: number;
};

/**
 * The history cut into equal stretches of time. A stretch with no trade keeps the price of the
 * one before it — the price didn't move — and the last one ends at the pool's price now.
 */
export function bucketize(pool: Pool, orientation: Orientation, history: PoolHistory, rangeId: ChartRangeId): ChartBucket[] {
  const range = CHART_RANGES.find((entry) => entry.id === rangeId)!;
  const width = range.seconds / range.buckets;
  const begin = history.to - range.seconds;
  const buckets: ChartBucket[] = Array.from({ length: range.buckets }, (_, index) => ({
    start: begin + index * width,
    end: begin + (index + 1) * width,
    price: null,
    volume: 0,
    trades: 0,
  }));

  let last: number | null = null;
  let cursor = 0;
  for (const bucket of buckets) {
    while (cursor < history.trades.length && history.trades[cursor].time < bucket.end) {
      const trade = history.trades[cursor++];
      last = shownPrice(trade, orientation);
      if (trade.time >= bucket.start) {
        bucket.volume += quoteVolume(trade, orientation);
        bucket.trades += 1;
      }
    }
    bucket.price = last;
  }
  buckets[buckets.length - 1].price = currentPrice(pool, orientation);
  return buckets;
}
