import { parseAbi, parseEventLogs, parseUnits, type Log } from "viem";

import { TOKENS } from "../config/tokens";
import { V3_FEE_TIERS, findV3Pools, isNative, isWeth, type Pool, type PoolVersion } from "./liquidity";
import { V2_FEE, V2_LOCKED, findV2Pool } from "./liquidityV2";
import { currencyOf, findV4Pools } from "./liquidityV4";
import { POOL_FACTORY, V2_FACTORY } from "./quoteConfig";
import type { Token } from "./types";
import { MAX_TICK, MIN_TICK, sqrtRatioAtTick, squareRoot, tickAtSqrtRatio } from "./v3Math";

/**
 * Opening a pool that does not exist yet. Uniswap makes it in the same transaction as the first
 * deposit, so until then it is described here as a pool that holds nothing at the price it is to
 * open at, and the deposit form works on that as on any other.
 */
const WETH_TOKEN = (TOKENS as Token[]).find(isWeth) as Token;

/** A pool two tokens have. `open` is false for one that was made but never given a price. */
export type FoundPool = { fee: number; id: `0x${string}`; open: boolean };

/**
 * The two tokens as a pool of this version holds them, in its own order, or null when they come to
 * the same one: only V4 holds ETH itself, in V2 and V3 it is WETH.
 */
export function pairFor(version: PoolVersion, a: Token, b: Token): [Token, Token] | null {
  const [x, y] = [a, b].map((token) => (version !== "v4" && isNative(token) ? WETH_TOKEN : token));
  const [first, second] = [x, y].map((token) => currencyOf(token).toLowerCase());
  if (first === second) return null;
  return first < second ? [x, y] : [y, x];
}

/** Which pools the pair (see pairFor) has in this version, at the usual fees. */
export async function findPools(version: PoolVersion, pair: [Token, Token]): Promise<FoundPool[]> {
  if (version === "v4") return findV4Pools(pair);
  if (version === "v3") return findV3Pools(pair);
  const pool = await findV2Pool(pair);
  return pool ? [{ ...pool, fee: V2_FEE }] : [];
}

// Past this many of one token for one of the other, a price says nothing about either (see hasPrice).
const MOST = 1e15;
// Room to put a range around the price without running off the end of the scale.
const EDGE_TICKS = 20_000;
const LOWEST = sqrtRatioAtTick(MIN_TICK + EDGE_TICKS);
const HIGHEST = sqrtRatioAtTick(MAX_TICK - EDGE_TICKS);

/**
 * A typed price, as a pool of `pair` stores it: `price` is token1 per token0, or token0 per token1
 * when `inverted`. Worked out from the digits themselves, so the pool opens at what was typed. Null
 * for no price, or one too far out to open a pool at.
 */
export function sqrtPriceOf(price: string, [token0, token1]: [Token, Token], inverted: boolean): bigint | null {
  if (!/^\d+\.?\d*$/.test(price) || !(Number(price) > 1 / MOST && Number(price) < MOST)) return null;
  const places = price.split(".")[1]?.length ?? 0;
  const digits = parseUnits(price, places);
  const one = 10n ** BigInt(places);
  const [amount1, amount0] = inverted ? [one, digits] : [digits, one];
  const sqrtPriceX96 = squareRoot((amount1 * 10n ** BigInt(token1.decimals) << 192n) / (amount0 * 10n ** BigInt(token0.decimals)));
  return sqrtPriceX96 >= LOWEST && sqrtPriceX96 <= HIGHEST ? sqrtPriceX96 : null;
}

/** The pool as it will be the moment before its first deposit. Only a V4 one has its id by then, unless it was made already. */
export function emptyPool(version: PoolVersion, [token0, token1]: [Token, Token], fee: number, sqrtPriceX96: bigint, id: `0x${string}` = "0x"): Pool {
  const state = { id, token0, token1, fee, sqrtPriceX96, tick: tickAtSqrtRatio(sqrtPriceX96), liquidity: 0n, balance0: 0n, balance1: 0n };
  if (version === "v2") return { ...state, version, tickSpacing: 1, supply: 0n };
  return { ...state, version, tickSpacing: V3_FEE_TIERS.find((tier) => tier.fee === fee)!.tickSpacing };
}

const CREATED_ABI = parseAbi([
  "event PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)",
  "event PairCreated(address indexed token0, address indexed token1, address pool, uint256 count)",
]);
const FACTORIES = new Set([POOL_FACTORY, V2_FACTORY].map((address) => address.toLowerCase()));

/** The pool a first deposit has just opened, from what its transaction logged. */
export function openedPool(pool: Pool, deposit: { liquidity: bigint; amount0: bigint; amount1: bigint; inRange: boolean }, logs: Log[]): Pool {
  const created = parseEventLogs({ abi: CREATED_ABI, logs }).find((log) => FACTORIES.has(log.address.toLowerCase()));
  const state = {
    id: created?.args.pool ?? pool.id,
    balance0: deposit.amount0,
    balance1: deposit.amount1,
  };
  if (pool.version !== "v2") return { ...pool, ...state, liquidity: deposit.inRange ? deposit.liquidity : 0n };
  const supply = deposit.liquidity + V2_LOCKED;
  return { ...pool, ...state, liquidity: supply, supply };
}
