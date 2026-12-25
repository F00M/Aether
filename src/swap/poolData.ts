import { formatUnits } from "viem";

import { POOL_ABI, type Pool } from "./liquidity";
import { readSlots } from "./poolReads";
import { POOL_MANAGER } from "./quoteConfig";
import { fetchServerPoolHistory } from "./poolSnapshot";
import { client, fetchRawLogs, getLatestBlockNumber, SMALL_LOG_WINDOW } from "./quoteProviders";
import { amountsOf, BLOCKS_PER_DAY, hasWords, HISTORY_DAYS, SWAP_TOPIC, swapRows, V2_SYNC_TOPIC, type RawLog, type SwapRow } from "./swapEvents";
import { MAX_TICK, MIN_TICK, priceAtSqrtRatio } from "./v3Math";
import { ticksInWords, v4BitmapSlot, v4NetOf, v4TickSlot } from "./v4Pools";

/**
 * What a pool's own page shows beyond its current state: where its liquidity sits across prices
 * (V2 spreads it evenly, so only V3 and V4 have one to show), and what has been traded through it.
 * Both are read straight from the chain — a V2 or V3 pool's own contract, or the PoolManager that
 * holds every V4 pool — and its `Swap` events; there is no indexer or price feed behind any of it.
 */

// ------------------------------------------------------------------ liquidity across prices

/** Liquidity that is active while the price is inside [tickLower, tickUpper). */
export type LiquiditySegment = { tickLower: number; tickUpper: number; liquidity: bigint };
export type LiquidityProfile = {
  /** Ascending and contiguous from `fromTick` to `toTick`. */
  segments: LiquiditySegment[];
  fromTick: number;
  toTick: number;
};

// How far either side of the price the profile reaches: a factor of 8 in price.
const PROFILE_REACH_TICKS = Math.round(Math.log(8) / Math.log(1.0001));
// A bitmap word covers 256 tick spacings; past this many the read isn't worth its size.
const MAX_BITMAP_WORDS = 240;
const MAX_INITIALIZED_TICKS = 500;
// viem splits a multicall into requests of about 1 KB of calldata by default — hundreds of tick
// reads would become dozens of requests. These are cheap reads; a few large requests serve better.
const MULTICALL_BYTES = 16_384;

async function readV4Slots(slots: bigint[]): Promise<bigint[]> {
  const values = (await readSlots(slots, (to: `0x${string}`, data: `0x${string}`) => client.request({ method: "eth_call", params: [{ to, data }, "latest"] }))) as (bigint | null)[];
  if (values.some((value) => value === null)) throw new Error("Could not read the pool's ticks");
  return values as bigint[];
}

/** The pool's tick bitmap, one value per word asked for. */
async function readBitmaps(pool: Pool, words: number[]): Promise<bigint[]> {
  if (pool.version === "v4") return readV4Slots(words.map((word) => v4BitmapSlot(pool.id, word)));
  return (await client.multicall({
    allowFailure: false,
    batchSize: MULTICALL_BYTES,
    contracts: words.map((word) => ({ address: pool.id, abi: POOL_ABI, functionName: "tickBitmap", args: [word] }) as const),
  })) as bigint[];
}

/** What each tick adds to the active liquidity when the price crosses it upwards. */
async function readNet(pool: Pool, ticks: number[]): Promise<bigint[]> {
  if (!ticks.length) return [];
  if (pool.version === "v4") return (await readV4Slots(ticks.map((tick) => v4TickSlot(pool.id, tick)))).map(v4NetOf);
  const details = await client.multicall({
    allowFailure: false,
    batchSize: MULTICALL_BYTES,
    contracts: ticks.map((tick) => ({ address: pool.id, abi: POOL_ABI, functionName: "ticks", args: [tick] }) as const),
  });
  return details.map((entry) => (entry as readonly [bigint, bigint, ...unknown[]])[1]);
}

/**
 * Active liquidity at every price around the current one. The pool keeps, per initialized tick,
 * the liquidity that switches on (or off) when the price crosses it; walking those outward from
 * the current tick, starting from the liquidity in range now, rebuilds the whole curve.
 */
export async function loadLiquidityProfile(pool: Pool): Promise<LiquidityProfile> {
  const spacing = pool.tickSpacing;
  const compressed = (tick: number) => Math.floor(tick / spacing);
  let fromTick = Math.max(MIN_TICK, pool.tick - PROFILE_REACH_TICKS);
  let toTick = Math.min(MAX_TICK, pool.tick + PROFILE_REACH_TICKS);

  let firstWord = compressed(fromTick) >> 8;
  let lastWord = compressed(toTick) >> 8;
  if (lastWord - firstWord + 1 > MAX_BITMAP_WORDS) {
    // A pool with a spacing of 1: keep the words nearest the price and shorten the reach to match.
    const centre = compressed(pool.tick) >> 8;
    firstWord = centre - MAX_BITMAP_WORDS / 2;
    lastWord = centre + MAX_BITMAP_WORDS / 2 - 1;
    fromTick = Math.max(fromTick, (firstWord << 8) * spacing);
    toTick = Math.min(toTick, (((lastWord + 1) << 8) - 1) * spacing);
  }
  const words = Array.from({ length: lastWord - firstWord + 1 }, (_, index) => firstWord + index);
  const bitmaps = await readBitmaps(pool, words);

  let initialized = ticksInWords(words, bitmaps, spacing).filter((tick) => tick >= fromTick && tick <= toTick);
  if (initialized.length > MAX_INITIALIZED_TICKS) {
    // Keep the ticks nearest the price; the curve is only known as far as the furthest one kept.
    initialized = initialized.sort((a, b) => Math.abs(a - pool.tick) - Math.abs(b - pool.tick)).slice(0, MAX_INITIALIZED_TICKS);
    fromTick = Math.max(fromTick, Math.min(...initialized));
    toTick = Math.min(toTick, Math.max(...initialized));
  }
  initialized.sort((a, b) => a - b);

  const nets = await readNet(pool, initialized);
  const net = new Map(initialized.map((tick, index) => [tick, nets[index]]));
  const atLeastZero = (value: bigint) => (value > 0n ? value : 0n);

  // Upward from the current tick: crossing a tick adds its net liquidity.
  const above: LiquiditySegment[] = [];
  let liquidity = pool.liquidity;
  let edge = pool.tick;
  for (const tick of initialized) {
    if (tick <= pool.tick) continue;
    above.push({ tickLower: edge, tickUpper: tick, liquidity: atLeastZero(liquidity) });
    liquidity += net.get(tick)!;
    edge = tick;
  }
  if (edge < toTick) above.push({ tickLower: edge, tickUpper: toTick, liquidity: atLeastZero(liquidity) });

  // Downward: crossing a tick removes it.
  const below: LiquiditySegment[] = [];
  liquidity = pool.liquidity;
  edge = pool.tick;
  for (const tick of [...initialized].reverse()) {
    if (tick > pool.tick) continue;
    if (tick < edge) below.push({ tickLower: tick, tickUpper: edge, liquidity: atLeastZero(liquidity) });
    liquidity -= net.get(tick)!;
    edge = tick;
  }
  if (edge > fromTick) below.push({ tickLower: fromTick, tickUpper: edge, liquidity: atLeastZero(liquidity) });

  return { segments: [...below.reverse(), ...above], fromTick, toTick };
}

/** The active liquidity at a tick, from a profile. */
export function liquidityAt(profile: LiquidityProfile, tick: number): bigint {
  // Segments are few (one per initialized tick), so a scan is plenty.
  for (const segment of profile.segments) if (tick >= segment.tickLower && tick < segment.tickUpper) return segment.liquidity;
  return 0n;
}

// ------------------------------------------------------------------ what was traded

export type PoolTrade = {
  /** Unix seconds. */
  time: number;
  block: number;
  /** The pool's price after the trade: token1 per token0, in human units. */
  price: number;
  /** How much of each token changed hands, unsigned, in human units. */
  volume0: number;
  volume1: number;
};

export type PoolHistory = {
  /** Oldest first. */
  trades: PoolTrade[];
  /** Unix seconds: the stretch the trades cover. */
  from: number;
  to: number;
  /** The last block that was read. */
  toBlock: number;
  /** False when part of the range could not be read; totals are then low, not wrong. */
  complete: boolean;
};

const DAY_SECONDS = 86_400;
const HISTORY_WINDOW = 50_000n;
const HISTORY_MIN_WINDOW = 5_000n;
// Read again on every update: an endpoint that is a few blocks behind leaves out the trades it has
// not seen yet. Together with a short wait this stays inside the ten blocks every endpoint serves.
const HISTORY_OVERLAP = 6;
const UPDATE_WINDOW = 10n;
// Further behind than this (a tab that was in the background), the server is asked again.
const UPDATE_REACH = 30;
// A window that comes back this full has probably been cut off by the endpoint.
const TRUNCATION_SUSPECT = 9_500;
const human = (value: bigint, decimals: number) => Number(formatUnits(value, decimals));

/** Finds when something between two blocks happened, from its block and the time it came with, if any. */
type Clock = (block: number, time: number) => number;

/**
 * Not every endpoint stamps a log with its block's time; between two known blocks the block number
 * places it to within a few minutes, which is finer than any bucket on the chart.
 */
const clock =
  (start: number, head: number, from: number, to: number): Clock =>
  (block, time) =>
    time || Math.round(from + ((to - from) * (block - start)) / Math.max(1, head - start));

/** When two blocks were made, in Unix seconds, and the clock between them. */
async function clockBetween(start: bigint, head: bigint): Promise<{ from: number; to: number; timeOf: Clock }> {
  const [first, last] = await Promise.all([start, head].map((blockNumber) => client.getBlock({ blockNumber }).catch(() => null)));
  const to = last ? Number(last.timestamp) : Math.floor(Date.now() / 1000);
  const from = first ? Number(first.timestamp) : to - (Number(head - start) * DAY_SECONDS) / Number(BLOCKS_PER_DAY);
  return { from, to, timeOf: clock(Number(start), Number(head), from, to) };
}

async function scanTrades(pool: Pool, fromBlock: bigint, toBlock: bigint): Promise<{ logs: RawLog[]; complete: boolean }> {
  const source =
    pool.version === "v4"
      ? { address: POOL_MANAGER, topic0: SWAP_TOPIC.v4, topics: [pool.id] }
      : { address: pool.id, topic0: pool.version === "v2" ? [SWAP_TOPIC.v2, V2_SYNC_TOPIC] : SWAP_TOPIC.v3 };
  const result = (await fetchRawLogs({ ...source, fromBlock, toBlock, window: SMALL_LOG_WINDOW })) as { logs: RawLog[]; complete: boolean };
  const span = toBlock - fromBlock;
  if (result.logs.length < TRUNCATION_SUSPECT) return result;
  if (span <= HISTORY_MIN_WINDOW) return { logs: result.logs, complete: false };
  const middle = fromBlock + span / 2n;
  const [left, right] = await Promise.all([scanTrades(pool, fromBlock, middle), scanTrades(pool, middle + 1n, toBlock)]);
  return { logs: [...left.logs, ...right.logs], complete: left.complete && right.complete };
}

/** Trades as the chart reads them, oldest first. */
function tradesFrom(pool: Pool, rows: SwapRow[], timeOf: Clock): PoolTrade[] {
  const { decimals: decimals0 } = pool.token0;
  const { decimals: decimals1 } = pool.token1;
  const read = (hex: string) => BigInt(`0x${hex}`);
  return rows
    .map(([block, , time, amount0, amount1, first, second]) => ({
      time: timeOf(block, time),
      block,
      price: second === undefined ? priceAtSqrtRatio(read(first), decimals0, decimals1) : human(read(second), decimals1) / human(read(first), decimals0),
      volume0: human(read(amount0), decimals0),
      volume1: human(read(amount1), decimals1),
    }))
    .sort((a, b) => a.block - b.block);
}

/** The history the server holds, or null when it has no answer. */
async function serverHistory(pool: Pool): Promise<PoolHistory | null> {
  const held = await fetchServerPoolHistory(pool.id);
  if (!held) return null;
  const { from, to, fromTime, toTime, rows } = held;
  return { trades: tradesFrom(pool, rows, clock(from, to, fromTime, toTime)), from: fromTime, to: toTime, toBlock: to, complete: true };
}

/**
 * The pool's trades over the last HISTORY_DAYS, read from its Swap events: from the server, or from the
 * chain when it has no answer. Given the history of a moment ago, it reads only the blocks since.
 */
export async function loadPoolHistory(pool: Pool, known?: PoolHistory): Promise<PoolHistory> {
  if (!known?.complete) {
    const held = await serverHistory(pool);
    if (held) return held;
  }
  const head: bigint = await getLatestBlockNumber();
  if (head === 0n) throw new Error("Could not reach an RPC endpoint");
  if (known?.complete && Number(head) - known.toBlock > UPDATE_REACH) {
    const held = await serverHistory(pool);
    if (held) return held;
  }
  const reach = BigInt(HISTORY_DAYS) * BLOCKS_PER_DAY;
  const first = head > reach ? head - reach : 0n;
  const kept = known?.complete && known.toBlock > Number(first) ? known : null;
  if (kept && Number(head) <= kept.toBlock) return kept;
  const start = kept ? BigInt(kept.toBlock - HISTORY_OVERLAP) : first;

  const width = kept && Number(head) - kept.toBlock <= UPDATE_REACH ? UPDATE_WINDOW : HISTORY_WINDOW;
  const windows: [bigint, bigint][] = [];
  for (let from = start; from <= head; from += width) windows.push([from, from + width - 1n < head ? from + width - 1n : head]);
  const [parts, { from, to, timeOf }] = await Promise.all([Promise.all(windows.map(([lowest, highest]) => scanTrades(pool, lowest, highest))), clockBetween(start, head)]);
  const trades = tradesFrom(pool, swapRows(parts.flatMap((part) => part.logs)), timeOf);
  const complete = parts.every((part) => part.complete);
  if (!kept) {
    // Nothing read is not the same as nothing traded.
    if (!complete && !trades.length) throw new Error("The pool's trades could not be read");
    return { trades, from, to, toBlock: Number(head), complete };
  }

  // Part of the new blocks could not be read: what is known stands, and the next read starts there.
  if (!complete) return kept;
  const before = kept.trades.filter((trade) => trade.block >= Number(first));
  // The blocks read twice count as they are now, unless the endpoint had yet to see them.
  const settled = before.filter((trade) => trade.block < Number(start));
  const twice = trades.filter((trade) => trade.block <= kept.toBlock).length;
  const merged = twice >= before.length - settled.length ? [...settled, ...trades] : [...before, ...trades.filter((trade) => trade.block > kept.toBlock)];
  return { trades: merged, from: kept.from + (to - kept.to), to, toBlock: Number(head), complete };
}

// ------------------------------------------------------------------ the last day, every pool

/** One pool's trading over the last day, unsigned, in human units of each token. */
export type PoolDay = { volume0: number; volume1: number; trades: number };

/**
 * The last day of trades of every pool in the list, from two log reads: enough for the list's volume
 * and APR columns without a history read per pool. V2 and V3 pools log their own trades, the
 * PoolManager logs those of every V4 pool with the pool's id. A pool that is not in the answer had
 * no trades, so an answer with a part missing is none at all: it throws.
 */
export async function loadPoolsDay(pools: Pool[]): Promise<Map<string, PoolDay>> {
  const byPool = new Map<string, PoolDay>();
  if (!pools.length) return byPool;
  const head: bigint = await getLatestBlockNumber();
  if (head === 0n) throw new Error("Could not reach an RPC endpoint");
  const start = head > BLOCKS_PER_DAY ? head - BLOCKS_PER_DAY : 0n;
  const known = new Map(pools.map((pool) => [pool.id.toLowerCase(), pool]));
  const inManager = pools.filter((pool) => pool.version === "v4").map((pool) => pool.id);
  const ownLog = pools.filter((pool) => pool.version !== "v4").map((pool) => pool.id);
  const sources = [
    ...(ownLog.length ? [{ address: ownLog, topic0: [SWAP_TOPIC.v2, SWAP_TOPIC.v3] }] : []),
    ...(inManager.length ? [{ address: POOL_MANAGER, topic0: SWAP_TOPIC.v4, topics: [inManager] }] : []),
  ];
  const [reads, { to, timeOf }] = await Promise.all([
    Promise.all(sources.map((source) => fetchRawLogs({ ...source, fromBlock: start, toBlock: head }))) as Promise<{ logs: RawLog[]; complete: boolean }[]>,
    clockBetween(start, head),
  ]);
  if (reads.some((read) => !read.complete)) throw new Error("Could not read the day's trades");

  for (const log of reads.flatMap((read) => read.logs)) {
    const pool = known.get(log?.address?.toLowerCase() ?? "") ?? known.get(log?.topics?.[1]?.toLowerCase() ?? "");
    if (!pool || !hasWords(log, pool.version === "v2" ? 4 : 2) || timeOf(Number(log.blockNumber), Number(log.blockTimestamp ?? 0)) < to - DAY_SECONDS) continue;
    const [amount0, amount1] = amountsOf(log);
    const day = byPool.get(pool.id.toLowerCase()) ?? { volume0: 0, volume1: 0, trades: 0 };
    day.volume0 += human(amount0, pool.token0.decimals);
    day.volume1 += human(amount1, pool.token1.decimals);
    day.trades += 1;
    byPool.set(pool.id.toLowerCase(), day);
  }
  return byPool;
}
