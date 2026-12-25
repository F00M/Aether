import { toEventSelector } from "viem";

/** The first topic of the event each version of a pool logs when it trades. */
export const SWAP_TOPIC = {
  v2: toEventSelector("Swap(address,uint256,uint256,uint256,uint256,address)"),
  v3: toEventSelector("Swap(address,address,int256,int256,uint160,uint128,int24)"),
  // Names the pool in its first topic. Its data starts with the same three words as V3's: the two
  // amounts and the price.
  v4: toEventSelector("Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)"),
};
// V2's swap has no price in it. The pool logs what it holds right before, and that ratio is the price.
export const V2_SYNC_TOPIC = toEventSelector("Sync(uint112,uint112)");
// One every 12 seconds. A day often has fewer, as slots go by without a block, but never more.
export const BLOCKS_PER_DAY = 7_200n;
/** How far back a pool's trades are read. */
export const HISTORY_DAYS = 30;

export type RawLog = { address?: string; topics?: string[]; data: string; blockNumber: string; logIndex: string; blockTimestamp?: string };

const WORD = 64;
export const hasWords = (log: RawLog, count: number) => (log?.data?.length ?? 0) >= 2 + count * WORD;
const wordOf = (log: RawLog, index: number) => BigInt(`0x${log.data.slice(2 + index * WORD, 2 + (index + 1) * WORD)}`);
const unsigned = (value: bigint) => (value < 0n ? -value : value);

/** What a swap moved of each token, unsigned. V2 logs what came in and what went out; the others log the difference. */
export function amountsOf(log: RawLog): [bigint, bigint] {
  if (log.topics?.[0] === SWAP_TOPIC.v2) return [unsigned(wordOf(log, 0) - wordOf(log, 2)), unsigned(wordOf(log, 1) - wordOf(log, 3))];
  return [unsigned(BigInt.asIntN(256, wordOf(log, 0))), unsigned(BigInt.asIntN(256, wordOf(log, 1)))];
}

/**
 * One trade, small enough to send thousands of: its block, its place in the block, when it was (Unix
 * seconds, 0 when the endpoint left it out), the amounts of both tokens in hex, and then the price
 * after it: the pool's square root price, or for a V2 pool what it held of each token.
 */
export type SwapRow = [block: number, index: number, time: number, amount0: string, amount1: string, ...price: [string] | [string, string]];

/** The trades in a pool's events. */
export function swapRows(logs: RawLog[]): SwapRow[] {
  const placeOf = (log: RawLog, offset = 0) => `${Number(log.blockNumber)}-${Number(log.logIndex) + offset}`;
  const held = new Map(logs.filter((log) => log?.topics?.[0] === V2_SYNC_TOPIC && hasWords(log, 2)).map((log) => [placeOf(log), log]));
  const hex = (value: bigint) => value.toString(16);
  return logs.flatMap((log): SwapRow[] => {
    const isV2 = log?.topics?.[0] === SWAP_TOPIC.v2;
    // V3 and V4: amount0, amount1, sqrtPriceX96, liquidity, tick — one 32-byte word each.
    if (log?.topics?.[0] === V2_SYNC_TOPIC || !hasWords(log, isV2 ? 4 : 5)) return [];
    const sync = isV2 ? held.get(placeOf(log, -1)) : null;
    if (sync === undefined) return [];
    const [amount0, amount1] = amountsOf(log);
    const price: [string] | [string, string] = sync ? [hex(wordOf(sync, 0)), hex(wordOf(sync, 1))] : [hex(wordOf(log, 2))];
    return [[Number(log.blockNumber), Number(log.logIndex), log.blockTimestamp ? Number(log.blockTimestamp) : 0, hex(amount0), hex(amount1), ...price]];
  });
}
