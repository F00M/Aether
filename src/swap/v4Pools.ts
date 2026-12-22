import { keccak256 } from "viem";

import { TOKENS } from "../config/tokens";
import { readSlots, signed, v4PoolId, v4StateSlot, word } from "./poolReads";
import { ETH_ADDRESS } from "./quoteConfig";
import type { Token } from "./types";
import { MAX_TICK, MIN_TICK, amountsForLiquidity, sqrtRatioAtTick } from "./v3Math";

/**
 * Uniswap V4 pools for the Pools page, read from the PoolManager's storage. One contract holds
 * every V4 pool, so nothing on-chain says what a single pool holds: that is worked out here from
 * its liquidity at each price. Shared by the browser and the server snapshot (lib/pool-snapshot.js),
 * which each pass in their own `ethCall`.
 */
export type EthCall = (to: string, data: string) => Promise<string>;

export type V4Key = {
  currency0: `0x${string}`;
  currency1: `0x${string}`;
  fee: number;
  tickSpacing: number;
  hooks: `0x${string}`;
};

export type V4PoolState = V4Key & {
  id: `0x${string}`;
  sqrtPriceX96: bigint;
  tick: number;
  liquidity: bigint;
  /** What the pool's liquidity is made of at the current price. */
  balance0: bigint;
  balance1: bigint;
};

// Fees of 100% and up are flags for pools whose hook sets the fee.
const DYNAMIC_FEE = 1_000_000;
// How far from the price ticks are read to work out what a pool holds: a factor of 100 either way.
const HOLDINGS_REACH = Math.round(Math.log(100) / Math.log(1.0001));

const mappingSlot = (key: number, base: bigint) => BigInt(keccak256(`0x${word(key)}${word(base)}`));
/** Where the PoolManager keeps a pool's tick bitmap word, and a tick's liquidity. */
export const v4BitmapSlot = (id: string, index: number) => mappingSlot(index, v4StateSlot(id) + 5n);
export const v4TickSlot = (id: string, tick: number) => mappingSlot(tick, v4StateSlot(id) + 4n);
/** What a tick adds to the active liquidity when the price crosses it upwards: the high half of its slot. */
export const v4NetOf = (value: bigint) => signed(value >> 128n, 128);

const compressed = (tick: number, spacing: number) => Math.floor(tick / spacing);

/** Bitmap words that cover `reach` ticks either side of `tick`, inside the pool's usable range. */
function wordsAround(tick: number, spacing: number, reach: number): number[] {
  const first = compressed(Math.max(MIN_TICK, tick - reach), spacing) >> 8;
  const last = compressed(Math.min(MAX_TICK, tick + reach), spacing) >> 8;
  return Array.from({ length: last - first + 1 }, (_, index) => first + index);
}

/** The ticks a run of bitmap words marks as initialized, ascending. */
export function ticksInWords(words: number[], bitmaps: bigint[], spacing: number): number[] {
  const ticks: number[] = [];
  bitmaps.forEach((bitmap, index) => {
    if (bitmap === 0n) return;
    for (let bit = 0; bit < 256; bit++) if ((bitmap >> BigInt(bit)) & 1n) ticks.push((words[index] * 256 + bit) * spacing);
  });
  return ticks;
}

/**
 * What a pool's liquidity amounts to: the active liquidity walked outward from the price, tick by
 * tick. Past the last tick known, what is left is taken to run to the end of the range, which is
 * exactly what a full-range position does.
 */
export function holdings(state: { sqrtPriceX96: bigint; tick: number; liquidity: bigint }, net: Map<number, bigint>): { balance0: bigint; balance1: bigint } {
  const ticks = [...net.keys()].sort((a, b) => a - b);
  const between = (from: number, to: number, liquidity: bigint) => (liquidity > 0n ? amountsForLiquidity(state.sqrtPriceX96, sqrtRatioAtTick(from), sqrtRatioAtTick(to), liquidity) : { amount0: 0n, amount1: 0n });

  let balance0 = 0n;
  let liquidity = state.liquidity;
  let edge = state.tick;
  for (const tick of [...ticks.filter((entry) => entry > state.tick), MAX_TICK]) {
    balance0 += between(edge, tick, liquidity).amount0;
    liquidity += net.get(tick) ?? 0n;
    edge = tick;
  }
  let balance1 = 0n;
  liquidity = state.liquidity;
  // The price sits somewhere inside its own tick, so the first stretch down starts from the tick above.
  edge = Math.min(state.tick + 1, MAX_TICK);
  for (const tick of [...ticks.filter((entry) => entry <= state.tick).reverse(), MIN_TICK]) {
    balance1 += between(tick, edge, liquidity).amount1;
    liquidity -= net.get(tick) ?? 0n;
    edge = tick;
  }
  return { balance0, balance1 };
}

/**
 * The state of each pool and what it holds. A pool with no price is left out; one with nothing in
 * range is kept only with `includeIdle`. Throws when the chain could not be read, so that a failed
 * read is never shown as an empty pool.
 */
export async function readV4Pools(keys: V4Key[], ethCall: EthCall, { includeIdle = false } = {}): Promise<V4PoolState[]> {
  const ids = keys.map((key) => v4PoolId(key) as `0x${string}`);
  const complete = (values: (bigint | null)[]): bigint[] => {
    if (values.some((value) => value === null)) throw new Error("Could not read the V4 pools");
    return values as bigint[];
  };
  const heads = complete(await readSlots(ids.flatMap((id) => [v4StateSlot(id), v4StateSlot(id) + 3n]), ethCall));
  const live = keys
    .map((key, index) => ({
      ...key,
      id: ids[index],
      sqrtPriceX96: heads[2 * index] & ((1n << 160n) - 1n),
      tick: Number(signed((heads[2 * index] >> 160n) & 0xffffffn, 24)),
      liquidity: heads[2 * index + 1] & ((1n << 128n) - 1n),
    }))
    .filter((pool) => pool.sqrtPriceX96 > 0n && (includeIdle || pool.liquidity > 0n));

  // Every pool's bitmap in one read, then every initialized tick in another.
  const words = live.map((pool) => wordsAround(pool.tick, pool.tickSpacing, HOLDINGS_REACH));
  const bitmaps = complete(await readSlots(live.flatMap((pool, index) => words[index].map((entry) => v4BitmapSlot(pool.id, entry))), ethCall));
  let cursor = 0;
  const ticks = live.map((pool, index) => {
    const own = bitmaps.slice(cursor, (cursor += words[index].length));
    return ticksInWords(words[index], own, pool.tickSpacing);
  });
  const nets = complete(await readSlots(live.flatMap((pool, index) => ticks[index].map((tick) => v4TickSlot(pool.id, tick))), ethCall));
  cursor = 0;
  return live.map((pool, index) => {
    const own = nets.slice(cursor, (cursor += ticks[index].length));
    return { ...pool, ...holdings(pool, new Map(ticks[index].map((tick, i) => [tick, v4NetOf(own[i])]))) };
  });
}

/** The listed tokens as V4 currencies: native ETH is the zero address there. */
export const listedCurrencies = new Set((TOKENS as Token[]).map((token) => (token.address === "ETH" ? ETH_ADDRESS : token.address.toLowerCase())));

/** The pools of a feed (poolFeedRows.js, v4 rows) that trade two listed tokens against each other. */
export function listedV4Keys(rows: [string, string, number, number, number][]): V4Key[] {
  return rows
    .filter(([a, b, fee]) => fee < DYNAMIC_FEE && listedCurrencies.has(a.toLowerCase()) && listedCurrencies.has(b.toLowerCase()))
    .map(([a, b, fee, tickSpacing]) => ({ currency0: a as `0x${string}`, currency1: b as `0x${string}`, fee, tickSpacing, hooks: ETH_ADDRESS as `0x${string}` }));
}

type Row = [string, string, number, number, string, number, string, string, string];
export type V4PoolsPayload = { v: 1; at: number; pools: Row[] };

export function encodeV4Pools(pools: V4PoolState[], at: number): V4PoolsPayload {
  const hex = (value: bigint) => value.toString(16);
  return {
    v: 1,
    at,
    pools: pools.map((pool) => [pool.currency0, pool.currency1, pool.fee, pool.tickSpacing, hex(pool.sqrtPriceX96), pool.tick, hex(pool.liquidity), hex(pool.balance0), hex(pool.balance1)]),
  };
}

export function decodeV4Pools(payload: V4PoolsPayload | null): V4PoolState[] | null {
  if (payload?.v !== 1 || !Array.isArray(payload.pools)) return null;
  const big = (value: string) => BigInt(`0x${value}`);
  return payload.pools.map(([currency0, currency1, fee, tickSpacing, sqrtPriceX96, tick, liquidity, balance0, balance1]) => {
    const key = { currency0: currency0 as `0x${string}`, currency1: currency1 as `0x${string}`, fee, tickSpacing, hooks: ETH_ADDRESS as `0x${string}` };
    return { ...key, id: v4PoolId(key) as `0x${string}`, sqrtPriceX96: big(sqrtPriceX96), tick, liquidity: big(liquidity), balance0: big(balance0), balance1: big(balance1) };
  });
}
