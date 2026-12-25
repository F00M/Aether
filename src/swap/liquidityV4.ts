import { encodeAbiParameters, encodeFunctionData, parseAbi, parseAbiParameters } from "viem";

import { TOKENS } from "../config/tokens";
import { loadToken } from "./activity";
import type { Call, Pool, Position } from "./liquidity";
import { V3_FEE_TIERS, isNative, isWeth } from "./liquidity";
import { loadPoolFeed } from "./poolFeed";
import { readSlots, v4PoolId, v4StateSlot } from "./poolReads";
import { fetchServerV4Pools } from "./poolSnapshot";
import { ETH_ADDRESS, POSITION_MANAGER, STATE_VIEW, WETH } from "./quoteConfig";
import { client } from "./quoteProviders";
import type { Token } from "./types";
import { amountsForLiquidity, sqrtRatioAtTick } from "./v3Math";
import { decodeV4Pools, listedCurrencies, listedV4Keys, readV4Pools, type V4Key, type V4PoolState, type V4PoolsPayload } from "./v4Pools";

/**
 * Uniswap V4 liquidity through the official PositionManager: the same three things a position owner
 * does as on V3 (liquidity.ts), in V4's terms. Only pools without a hook are handled: a hook runs
 * its own code on every deposit and withdrawal, which nothing here could describe to the owner.
 */
export const V4_POSITION_MANAGER = POSITION_MANAGER as `0x${string}`;
export const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3" as const;

export const V4_POSITION_MANAGER_ABI = parseAbi([
  "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }",
  "struct PermitDetails { address token; uint160 amount; uint48 expiration; uint48 nonce; }",
  "struct PermitBatch { PermitDetails[] details; address spender; uint256 sigDeadline; }",
  "function balanceOf(address) view returns (uint256)",
  "function ownerOf(uint256) view returns (address)",
  "function nextTokenId() view returns (uint256)",
  "function poolKeys(bytes25) view returns (address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)",
  "function getPoolAndPositionInfo(uint256) view returns (PoolKey key, uint256 info)",
  "function getPositionLiquidity(uint256) view returns (uint128)",
  "function multicall(bytes[] data) payable returns (bytes[] results)",
  "function initializePool(PoolKey key, uint160 sqrtPriceX96) payable returns (int24)",
  "function permitBatch(address owner, PermitBatch batch, bytes signature) payable returns (bytes)",
  "function modifyLiquidities(bytes unlockData, uint256 deadline) payable",
]);
const PERMIT2_ABI = parseAbi(["function allowance(address owner, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)"]);
const STATE_VIEW_ABI = parseAbi([
  "function getPositionInfo(bytes32 poolId, address owner, int24 tickLower, int24 tickUpper, bytes32 salt) view returns (uint128 liquidity, uint256 feeGrowthInside0Last, uint256 feeGrowthInside1Last)",
  "function getFeeGrowthInside(bytes32 poolId, int24 tickLower, int24 tickUpper) view returns (uint256 feeGrowthInside0, uint256 feeGrowthInside1)",
]);

const ETH = (TOKENS as Token[]).find(isNative)!;
const native = ETH_ADDRESS as `0x${string}`;
const loadCurrency = (address: string): Promise<Token> => (address.toLowerCase() === ETH_ADDRESS ? Promise.resolve(ETH) : loadToken(address));
/** A pool token as V4 names it: native ETH is the zero address. */
export const currencyOf = (token: Token) => (isNative(token) ? native : (token.address as `0x${string}`));
const keyOf = (pool: Pick<Pool, "token0" | "token1" | "fee" | "tickSpacing">) => ({ currency0: currencyOf(pool.token0), currency1: currencyOf(pool.token1), fee: pool.fee, tickSpacing: pool.tickSpacing, hooks: native });

const ethCall = (to: string, data: string) => client.request({ method: "eth_call", params: [{ to: to as `0x${string}`, data: data as `0x${string}` }, "latest"] }) as Promise<string>;

// ------------------------------------------------------------------ pools

async function withTokens(states: V4PoolState[]): Promise<Pool[]> {
  return Promise.all(
    states.map(async (state) => {
      const [token0, token1] = await Promise.all([loadCurrency(state.currency0), loadCurrency(state.currency1)]);
      return {
        version: "v4" as const,
        id: state.id,
        token0,
        token1,
        fee: state.fee,
        tickSpacing: state.tickSpacing,
        sqrtPriceX96: state.sqrtPriceX96,
        tick: state.tick,
        liquidity: state.liquidity,
        balance0: state.balance0,
        balance1: state.balance1,
      };
    }),
  );
}

type FeedPool = { currency0: string; currency1: string; fee: number; tickSpacing: number; createdAt: number };

/** The V4 pools between listed tokens, from the pool feed the router keeps. */
async function listedKeys(): Promise<V4Key[]> {
  const feed = (await loadPoolFeed()) as { v4ByCurrency: Map<string, FeedPool[]> } | null;
  if (!feed) throw new Error("The pool list could not be loaded");
  // Every pool is filed under both its currencies; taking it from the first one lists it once.
  const pools = [...listedCurrencies].flatMap((currency) => (feed.v4ByCurrency.get(currency) ?? []).filter((pool) => pool.currency0 === currency));
  return listedV4Keys(pools.map((pool) => [pool.currency0, pool.currency1, pool.fee, pool.tickSpacing, pool.createdAt]));
}

/**
 * The V4 pools between listed tokens that have liquidity in range. Anyone can open a V4 pool at any
 * fee, and about half of these pairs' pools are empty, so the idle ones are left out of the list.
 */
export async function loadV4Pools(): Promise<Pool[]> {
  const served = decodeV4Pools((await fetchServerV4Pools()) as V4PoolsPayload | null);
  return withTokens(served ?? (await readV4Pools(await listedKeys(), ethCall)));
}

/**
 * One V4 pool by its id. The PositionManager remembers the key of every pool it has made a position
 * in; the others are looked for among the listed pairs. The id is the hash of the key, so a wrong
 * key cannot pass for it.
 */
export async function loadV4Pool(id: `0x${string}`): Promise<Pool> {
  const [currency0, currency1, fee, tickSpacing, hooks] = await client.readContract({
    address: V4_POSITION_MANAGER,
    abi: V4_POSITION_MANAGER_ABI,
    functionName: "poolKeys",
    args: [id.slice(0, 52) as `0x${string}`],
  });
  let key: V4Key | undefined = tickSpacing === 0 ? (await listedKeys()).find((entry) => v4PoolId(entry) === id.toLowerCase()) : { currency0, currency1, fee, tickSpacing, hooks };
  if (key && v4PoolId(key) !== id.toLowerCase()) key = undefined;
  if (!key) throw new Error("Not a Uniswap V4 pool");
  if (key.hooks.toLowerCase() !== ETH_ADDRESS) throw new Error("This pool uses a hook");
  const [state] = await readV4Pools([key], ethCall, { includeIdle: true });
  if (!state) throw new Error("Not a Uniswap V4 pool");
  return (await withTokens([state]))[0];
}

/** The V4 pools of two tokens (sorted as V4 does) at the usual fees, whether or not they are made yet. */
export async function findV4Pools([token0, token1]: [Token, Token]): Promise<{ fee: number; id: `0x${string}`; open: boolean }[]> {
  const pools = V3_FEE_TIERS.map(({ fee, tickSpacing }) => ({ fee, id: v4PoolId(keyOf({ token0, token1, fee, tickSpacing })) as `0x${string}` }));
  const heads = (await readSlots(pools.map(({ id }) => v4StateSlot(id)), ethCall)) as (bigint | null)[];
  if (heads.some((head) => head === null)) throw new Error("Could not read the V4 pools");
  // The price is the low 160 bits; a pool nobody has opened has none.
  return pools.map((pool, index) => ({ ...pool, open: BigInt.asUintN(160, heads[index]!) > 0n }));
}

// ------------------------------------------------------------------ positions

// V4's position NFTs are not enumerable, and finding them by their Transfer events needs a log range
// few endpoints serve. This is the creation code of contracts/src/probe/PositionScan.sol: run
// through eth_call, never deployed, it asks ownerOf for each id in a range and answers the ones the
// wallet owns, newest first, one 32-byte word each.
const POSITION_SCAN_CODE =
  "0x6080604052348015600e575f80fd5b506040516100cb3803806100cb833981016040819052602b91608f565b6040516331a9108f60e11b5f526020810180835b858110606e578060045260208460245f8b5afa15606757868451036067578082526020820191505b5f1901603f565b5081810382f35b80516001600160a01b0381168114608a575f80fd5b919050565b5f805f806080858703121560a1575f80fd5b60a8856075565b935060b4602086016075565b604086015160609096015194979096509250505056fe";
// ~2,700 gas per id: 10,000 of them stay well inside the 50M an endpoint allows one eth_call.
const SCAN_CHUNK = 10_000n;
// Reading more than this many position NFTs for one wallet isn't worth the RPC round.
const MAX_POSITIONS = 60;

const ownedIds = new Map<string, bigint[]>();

async function scanOwned(account: `0x${string}`, first: bigint, last: bigint): Promise<bigint[]> {
  const args = encodeAbiParameters(parseAbiParameters("address, address, uint256, uint256"), [V4_POSITION_MANAGER, account, first, last]);
  const answer = (await client.request({ method: "eth_call", params: [{ data: `${POSITION_SCAN_CODE}${args.slice(2)}` as `0x${string}` }, "latest"] })) as string;
  return Array.from({ length: (answer.length - 2) / 64 }, (_, index) => BigInt(`0x${answer.slice(2 + index * 64, 2 + (index + 1) * 64)}`));
}

/** The ids of every V4 position NFT the wallet owns, newest first. */
async function ownedPositionIds(account: `0x${string}`): Promise<bigint[]> {
  const manager = { address: V4_POSITION_MANAGER, abi: V4_POSITION_MANAGER_ABI } as const;
  const [balance, next] = await client.multicall({
    allowFailure: false,
    contracts: [
      { ...manager, functionName: "balanceOf", args: [account] },
      { ...manager, functionName: "nextTokenId" },
    ],
  });
  if (balance === 0n) return [];

  // The ids found last time still being the wallet's, and as many as it owns, spares the scan.
  const key = account.toLowerCase();
  const known = ownedIds.get(key);
  if (known && BigInt(known.length) === balance) {
    const owners = await client.multicall({ allowFailure: true, contracts: known.map((id) => ({ ...manager, functionName: "ownerOf", args: [id] }) as const) });
    if (owners.every((owner) => String(owner.result).toLowerCase() === key)) return known;
  }

  const ranges: [bigint, bigint][] = [];
  for (let last = next - 1n; last > 0n; last -= SCAN_CHUNK) ranges.push([last > SCAN_CHUNK ? last - SCAN_CHUNK + 1n : 1n, last]);
  const ids = (await Promise.all(ranges.map(([first, last]) => scanOwned(account, first, last)))).flat();
  ownedIds.set(key, ids);
  return ids;
}

const int24 = (value: bigint) => Number(BigInt.asIntN(24, value));
// Both counters wrap around by design, so only their difference modulo 2^256 means anything.
const feesSince = (growth: bigint, last: bigint, liquidity: bigint) => (BigInt.asUintN(256, growth - last) * liquidity) >> 128n;

/** The wallet's V4 positions that still hold liquidity, newest first. */
export async function loadV4Positions(account: `0x${string}`): Promise<Position[]> {
  const ids = (await ownedPositionIds(account)).slice(0, MAX_POSITIONS);
  if (!ids.length) return [];
  const manager = { address: V4_POSITION_MANAGER, abi: V4_POSITION_MANAGER_ABI } as const;
  const [infos, liquidities] = await Promise.all([
    client.multicall({ allowFailure: false, contracts: ids.map((id) => ({ ...manager, functionName: "getPoolAndPositionInfo", args: [id] }) as const) }),
    client.multicall({ allowFailure: false, contracts: ids.map((id) => ({ ...manager, functionName: "getPositionLiquidity", args: [id] }) as const) }),
  ]);
  // Withdrawing on V4 pays the fees out with it, so a position without liquidity holds nothing.
  const open = ids
    .map((tokenId, index) => {
      const [key, info] = infos[index];
      // PositionInfo, from the low end: a subscriber flag (8 bits), then the two ticks (24 each).
      return { tokenId, key, liquidity: liquidities[index], tickLower: int24(info >> 8n), tickUpper: int24(info >> 32n) };
    })
    .filter((entry) => entry.liquidity > 0n && entry.key.hooks.toLowerCase() === ETH_ADDRESS);
  if (!open.length) return [];

  const keys = new Map(open.map((entry) => [v4PoolId(entry.key), entry.key as V4Key]));
  const view = { address: STATE_VIEW as `0x${string}`, abi: STATE_VIEW_ABI } as const;
  const [states, stored, growth] = await Promise.all([
    readV4Pools([...keys.values()], ethCall, { includeIdle: true }).then(withTokens),
    client.multicall({
      allowFailure: false,
      contracts: open.map(
        ({ key, tokenId, tickLower, tickUpper }) =>
          ({ ...view, functionName: "getPositionInfo", args: [v4PoolId(key) as `0x${string}`, V4_POSITION_MANAGER, tickLower, tickUpper, `0x${tokenId.toString(16).padStart(64, "0")}`] }) as const,
      ),
    }),
    client.multicall({
      allowFailure: false,
      contracts: open.map(({ key, tickLower, tickUpper }) => ({ ...view, functionName: "getFeeGrowthInside", args: [v4PoolId(key) as `0x${string}`, tickLower, tickUpper] }) as const),
    }),
  ]);
  const pools = new Map(states.map((pool) => [pool.id as string, pool]));

  return open.flatMap(({ tokenId, key, liquidity, tickLower, tickUpper }, index) => {
    const pool = pools.get(v4PoolId(key));
    if (!pool) return [];
    const held = amountsForLiquidity(pool.sqrtPriceX96, sqrtRatioAtTick(tickLower), sqrtRatioAtTick(tickUpper), liquidity);
    return [
      {
        tokenId,
        pool,
        tickLower,
        tickUpper,
        liquidity,
        amount0: held.amount0,
        amount1: held.amount1,
        fees0: feesSince(growth[index][0], stored[index][1], liquidity),
        fees1: feesSince(growth[index][1], stored[index][2], liquidity),
        inRange: pool.tick >= tickLower && pool.tick < tickUpper,
      },
    ];
  });
}

// ------------------------------------------------------------------ paying in

export type Permit = { details: { token: `0x${string}`; amount: bigint; expiration: number; nonce: number }[]; spender: `0x${string}`; sigDeadline: bigint };

/**
 * What the wallet has to sign so that the PositionManager can take `amounts` through Permit2, or
 * null when it may take them already. The permission covers those amounts and runs out with
 * `deadline`.
 */
export async function permitFor(owner: `0x${string}`, amounts: { token: `0x${string}`; amount: bigint }[], deadline: bigint): Promise<Permit | null> {
  if (!amounts.length) return null;
  const current = await client.multicall({
    allowFailure: false,
    contracts: amounts.map(({ token }) => ({ address: PERMIT2, abi: PERMIT2_ABI, functionName: "allowance", args: [owner, token, V4_POSITION_MANAGER] }) as const),
  });
  const details = amounts.flatMap(({ token, amount }, index) => {
    const [allowed, expiration, nonce] = current[index];
    if (allowed >= amount && BigInt(expiration) >= deadline) return [];
    return [{ token, amount, expiration: Number(deadline), nonce }];
  });
  return details.length ? { details, spender: V4_POSITION_MANAGER, sigDeadline: deadline } : null;
}

export const permitTypedData = (permit: Permit) =>
  ({
    domain: { name: "Permit2", chainId: 11155111, verifyingContract: PERMIT2 },
    types: {
      PermitBatch: [
        { name: "details", type: "PermitDetails[]" },
        { name: "spender", type: "address" },
        { name: "sigDeadline", type: "uint256" },
      ],
      PermitDetails: [
        { name: "token", type: "address" },
        { name: "amount", type: "uint160" },
        { name: "expiration", type: "uint48" },
        { name: "nonce", type: "uint48" },
      ],
    },
    primaryType: "PermitBatch",
    message: permit,
  }) as const;

// ------------------------------------------------------------------ calls

// The PositionManager runs a list of actions; these are the codes of the ones used here.
const ACTION = { decrease: 0x01, mint: 0x02, burn: 0x03, settle: 0x0b, take: 0x0e, takePair: 0x11, sweep: 0x14, wrap: 0x15, unwrap: 0x16 } as const;
/** Stands for "whatever this transaction owes, or is owed, of the token". */
const OPEN_DELTA = 0n;
/** Stands for "everything the PositionManager holds of the token". */
const CONTRACT_BALANCE = 1n << 255n;
/** Stands for the PositionManager itself as a recipient. */
const ADDRESS_THIS = "0x0000000000000000000000000000000000000002";

type Step = [code: number, params: `0x${string}`];
const POOL_KEY = "(address,address,uint24,int24,address)";
const step = (code: number, types: string, values: readonly unknown[]): Step => [code, encodeAbiParameters(parseAbiParameters(types) as Parameters<typeof encodeAbiParameters>[0], values as never)];

const settle = (currency: string, fromWallet: boolean) => step(ACTION.settle, "address, uint256, bool", [currency, OPEN_DELTA, fromWallet]);
const sweep = (currency: string, to: string) => step(ACTION.sweep, "address, address", [currency, to]);

function modifyLiquidities(steps: Step[], deadline: bigint): `0x${string}` {
  const codes = `0x${steps.map(([code]) => code.toString(16).padStart(2, "0")).join("")}` as `0x${string}`;
  const unlockData = encodeAbiParameters(parseAbiParameters("bytes, bytes[]"), [codes, steps.map(([, params]) => params)]);
  return encodeFunctionData({ abi: V4_POSITION_MANAGER_ABI, functionName: "modifyLiquidities", args: [unlockData, deadline] });
}

/**
 * Opens a position of exactly `liquidity`, taking at most the two maximums. An ETH side is sent as
 * `value`; what the position does not need comes back in the same transaction. With `payWithEth`,
 * a WETH side is paid in ETH too: exactly what is owed gets wrapped. With `create`, the pool itself
 * is made first, at the price it is described with.
 */
export function buildV4MintCall({
  pool,
  tickLower,
  tickUpper,
  liquidity,
  amount0Max,
  amount1Max,
  value,
  recipient,
  deadline,
  payWithEth,
  permit,
  create = false,
}: {
  pool: Pool;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  amount0Max: bigint;
  amount1Max: bigint;
  value: bigint;
  recipient: `0x${string}`;
  deadline: bigint;
  payWithEth: boolean;
  /** The signed Permit2 permission, when one was needed. */
  permit: { data: Permit; signature: `0x${string}` } | null;
  create?: boolean;
}): Call {
  const key = keyOf(pool);
  const { currency0, currency1, fee, tickSpacing, hooks } = key;
  const steps: Step[] = [
    step(ACTION.mint, `${POOL_KEY}, int24, int24, uint256, uint128, uint128, address, bytes`, [[currency0, currency1, fee, tickSpacing, hooks], tickLower, tickUpper, liquidity, amount0Max, amount1Max, recipient, "0x"]),
  ];
  for (const token of [pool.token0, pool.token1]) {
    if (payWithEth && isWeth(token)) steps.push(step(ACTION.wrap, "uint256", [OPEN_DELTA]), settle(WETH, false));
    else steps.push(settle(currencyOf(token), true));
  }
  if (value > 0n) steps.push(sweep(native, recipient));
  const abi = V4_POSITION_MANAGER_ABI;
  const calls = [
    ...(create ? [encodeFunctionData({ abi, functionName: "initializePool", args: [key, pool.sqrtPriceX96] })] : []),
    ...(permit ? [encodeFunctionData({ abi, functionName: "permitBatch", args: [recipient, permit.data, permit.signature] })] : []),
    modifyLiquidities(steps, deadline),
  ];
  return { to: V4_POSITION_MANAGER, data: calls.length === 1 ? calls[0] : encodeFunctionData({ abi, functionName: "multicall", args: [calls] }), value };
}

/** Pays both tokens out to `recipient`; with `receiveEth`, a WETH side arrives as ETH. */
function takeSteps(pool: Pool, recipient: `0x${string}`, receiveEth: boolean): Step[] {
  const { currency0, currency1 } = keyOf(pool);
  const wrapped = [pool.token0, pool.token1].find(isWeth);
  if (!receiveEth || !wrapped) return [step(ACTION.takePair, "address, address, address", [currency0, currency1, recipient])];
  const other = wrapped === pool.token0 ? currency1 : currency0;
  return [
    step(ACTION.take, "address, address, uint256", [WETH, ADDRESS_THIS, OPEN_DELTA]),
    step(ACTION.unwrap, "uint256", [CONTRACT_BALANCE]),
    sweep(native, recipient),
    step(ACTION.take, "address, address, uint256", [other, recipient, OPEN_DELTA]),
  ];
}

/**
 * Withdraws `liquidity` and the fees with it. `burn` closes the position: everything comes out and
 * the NFT is deleted. The minimums are for the liquidity alone, as the fees come on top.
 */
export function buildV4RemoveCall({
  position,
  liquidity,
  amount0Min,
  amount1Min,
  recipient,
  deadline,
  receiveEth,
  burn,
}: {
  position: Position;
  liquidity: bigint;
  amount0Min: bigint;
  amount1Min: bigint;
  recipient: `0x${string}`;
  deadline: bigint;
  receiveEth: boolean;
  burn: boolean;
}): Call {
  const { pool, tokenId } = position;
  const out = burn
    ? step(ACTION.burn, "uint256, uint128, uint128, bytes", [tokenId, amount0Min, amount1Min, "0x"])
    : step(ACTION.decrease, "uint256, uint256, uint128, uint128, bytes", [tokenId, liquidity, amount0Min, amount1Min, "0x"]);
  return { to: V4_POSITION_MANAGER, data: modifyLiquidities([out, ...takeSteps(pool, recipient, receiveEth)], deadline), value: 0n };
}

/** Collects the fees without touching the liquidity: on V4 that is a withdrawal of nothing. */
export const buildV4CollectCall = (args: { position: Position; recipient: `0x${string}`; deadline: bigint; receiveEth: boolean }): Call =>
  buildV4RemoveCall({ ...args, liquidity: 0n, amount0Min: 0n, amount1Min: 0n, burn: false });
