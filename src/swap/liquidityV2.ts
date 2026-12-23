import { encodeAbiParameters, encodeFunctionData, parseAbi, parseAbiParameters, parseSignature, zeroAddress } from "viem";

import { TOKENS } from "../config/tokens";
import { loadToken } from "./activity";
import { byAddress, isNative, isWeth, poolHasWeth, type Call, type Position, type V2Pool } from "./liquidity";
import { V2_FACTORY, V2_ROUTER } from "./quoteConfig";
import { client } from "./quoteProviders";
import type { Token } from "./types";
import { MAX_TICK, MIN_TICK, tickAtPrice } from "./v3Math";

/**
 * Uniswap V2 liquidity through the official Router02: what a position owner does on V3
 * (liquidity.ts), in V2's terms. A V2 pool spreads every deposit over all prices and gives the
 * depositor its own token in return, so a position is a balance of that token: it has no range and
 * no NFT. The pool keeps the fees it earns, so they come out with the liquidity.
 */
const FACTORY = V2_FACTORY as `0x${string}`;
export const V2_SPENDER = V2_ROUTER as `0x${string}`;
/** Every V2 pool takes the same 0.3%. */
const V2_FEE = 3000;
const SEPOLIA_ID = 11155111;

const FACTORY_ABI = parseAbi(["function getPair(address, address) view returns (address)", "function allPairsLength() view returns (uint256)"]);
const PAIR_ABI = parseAbi([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function nonces(address) view returns (uint256)",
  "function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)",
]);
const ROUTER_ABI = parseAbi([
  "function addLiquidity(address tokenA, address tokenB, uint256 amountADesired, uint256 amountBDesired, uint256 amountAMin, uint256 amountBMin, address to, uint256 deadline) returns (uint256 amountA, uint256 amountB, uint256 liquidity)",
  "function addLiquidityETH(address token, uint256 amountTokenDesired, uint256 amountTokenMin, uint256 amountETHMin, address to, uint256 deadline) payable returns (uint256 amountToken, uint256 amountETH, uint256 liquidity)",
  "function removeLiquidity(address tokenA, address tokenB, uint256 liquidity, uint256 amountAMin, uint256 amountBMin, address to, uint256 deadline) returns (uint256 amountA, uint256 amountB)",
  "function removeLiquidityWithPermit(address tokenA, address tokenB, uint256 liquidity, uint256 amountAMin, uint256 amountBMin, address to, uint256 deadline, bool approveMax, uint8 v, bytes32 r, bytes32 s) returns (uint256 amountA, uint256 amountB)",
  "function removeLiquidityETHSupportingFeeOnTransferTokens(address token, uint256 liquidity, uint256 amountTokenMin, uint256 amountETHMin, address to, uint256 deadline) returns (uint256 amountETH)",
  "function removeLiquidityETHWithPermitSupportingFeeOnTransferTokens(address token, uint256 liquidity, uint256 amountTokenMin, uint256 amountETHMin, address to, uint256 deadline, bool approveMax, uint8 v, bytes32 r, bytes32 s) returns (uint256 amountETH)",
]);

// ------------------------------------------------------------------ pools

function squareRoot(value: bigint): bigint {
  if (value < 2n) return value;
  // Newton's method, from a power of two above the root.
  let root = 1n << BigInt((value.toString(2).length + 1) >> 1);
  for (;;) {
    const next = (root + value / root) >> 1n;
    if (next >= root) return root;
    root = next;
  }
}

/** A V2 pool in V3's terms: it holds what one position over every price would, and that ratio is its price. */
function toPool(id: `0x${string}`, [token0, token1]: [Token, Token], [reserve0, reserve1]: readonly [bigint, bigint, ...unknown[]], supply: bigint): V2Pool {
  const priced = reserve0 > 0n && reserve1 > 0n;
  return {
    version: "v2",
    id,
    token0,
    token1,
    fee: V2_FEE,
    tickSpacing: 1,
    sqrtPriceX96: priced ? squareRoot((reserve1 << 192n) / reserve0) : 0n,
    tick: priced ? tickAtPrice(Number(reserve1) / Number(reserve0), 0, 0) : 0,
    liquidity: squareRoot(reserve0 * reserve1),
    balance0: reserve0,
    balance1: reserve1,
    supply,
  };
}

/** Every V2 pool between the listed tokens that holds anything. */
export async function loadV2Pools(): Promise<V2Pool[]> {
  // ETH trades through WETH pools, so it is not a pool token of its own.
  const listed = (TOKENS as Token[]).filter((token) => !isNative(token));
  const pairs = listed.flatMap((a, index) => listed.slice(index + 1).map((b) => byAddress(a, b)));
  const addresses = await client.multicall({
    allowFailure: false,
    contracts: pairs.map(([a, b]) => ({ address: FACTORY, abi: FACTORY_ABI, functionName: "getPair", args: [a.address as `0x${string}`, b.address as `0x${string}`] }) as const),
  });
  const existing = pairs.map((tokens, index) => ({ tokens, address: addresses[index] })).filter(({ address }) => address !== zeroAddress);
  const state = await client.multicall({
    allowFailure: false,
    contracts: existing.flatMap(({ address }) => [{ address, abi: PAIR_ABI, functionName: "getReserves" } as const, { address, abi: PAIR_ABI, functionName: "totalSupply" } as const]),
  });
  return existing
    .map(({ tokens, address }, index) => toPool(address, tokens, state[index * 2] as readonly [bigint, bigint, number], state[index * 2 + 1] as bigint))
    .filter((pool) => pool.liquidity > 0n);
}

/**
 * One V2 pool by its address, listed tokens or not. Checked against the factory like V3's: only a
 * pool the factory made is one.
 */
export async function loadV2Pool(address: `0x${string}`): Promise<V2Pool> {
  const shape = await client.multicall({
    allowFailure: true,
    contracts: [
      { address, abi: PAIR_ABI, functionName: "token0" },
      { address, abi: PAIR_ABI, functionName: "token1" },
      { address, abi: PAIR_ABI, functionName: "getReserves" },
      { address, abi: PAIR_ABI, functionName: "totalSupply" },
      { address: FACTORY, abi: FACTORY_ABI, functionName: "getPair", args: [zeroAddress, zeroAddress] },
    ] as const,
  });
  if (shape[4].status === "failure") throw shape[4].error;
  const [token0, token1, reserves, supply] = shape.map((entry) => entry.result) as [`0x${string}` | undefined, `0x${string}` | undefined, readonly [bigint, bigint, number] | undefined, bigint | undefined];
  if (!token0 || !token1 || !reserves || supply === undefined) throw new Error("Not a Uniswap V2 pool");
  const official = await client.readContract({ address: FACTORY, abi: FACTORY_ABI, functionName: "getPair", args: [token0, token1] });
  if (official.toLowerCase() !== address.toLowerCase()) throw new Error("Not a Uniswap V2 pool");
  const tokens = (await Promise.all([loadToken(token0), loadToken(token1)])) as [Token, Token];
  return toPool(address, tokens, reserves, supply);
}

/** What `liquidity` of the pool's own token stands for: that share of everything the pool holds. */
export const pairAmounts = (pool: V2Pool, liquidity: bigint) =>
  pool.supply > 0n ? { amount0: (liquidity * pool.balance0) / pool.supply, amount1: (liquidity * pool.balance1) / pool.supply } : { amount0: 0n, amount1: 0n };

// ------------------------------------------------------------------ positions

// Nothing on chain lists the V2 pools a wallet has a share of, so every pool is asked. This is the
// creation code of contracts/src/probe/PairScan.sol: run through eth_call, never deployed, it goes
// through the factory's list from one index to another and answers the pools where the wallet has a
// balance, one 32-byte word each.
const PAIR_SCAN_CODE =
  "0x608060405234801561000f575f80fd5b5060405161010638038061010683398101604081905261002e916100c5565b604051604081016080820160a0830180631e3dd18b60e01b85526370a0823160e01b8452876004850152865b8681116100a3578060048701526020846024888d5afa1561009b5783515f8552602085602488845afa1561009957845115610099578083526020830192505b505b60010161005a565b5081810382f35b80516001600160a01b03811681146100c0575f80fd5b919050565b5f805f80608085870312156100d8575f80fd5b6100e1856100aa565b93506100ef602086016100aa565b604086015160609096015194979096509250505056fe";
// ~8,000 gas per pool: most endpoints allow this many in one eth_call. One that allows less says so
// in its error, as does one whose answer would be too long, and the range is then halved.
const SCAN_CHUNK = 4_000n;
const SCAN_MIN = 250n;
const SCAN_TOO_LARGE = /gas|size/i;
// Reading more than this many positions for one wallet isn't worth the RPC round.
const MAX_POSITIONS = 60;

async function scanOwned(account: `0x${string}`, first: bigint, last: bigint): Promise<`0x${string}`[]> {
  const args = encodeAbiParameters(parseAbiParameters("address, address, uint256, uint256"), [FACTORY, account, first, last]);
  let answer: string;
  try {
    answer = await client.request({ method: "eth_call", params: [{ data: `${PAIR_SCAN_CODE}${args.slice(2)}` as `0x${string}` }, "latest"] });
  } catch (error) {
    if (last - first < SCAN_MIN || !SCAN_TOO_LARGE.test(error instanceof Error ? error.message : "")) throw error;
    const middle = (first + last) / 2n;
    return (await Promise.all([scanOwned(account, first, middle), scanOwned(account, middle + 1n, last)])).flat();
  }
  return Array.from({ length: (answer.length - 2) / 64 }, (_, index) => `0x${answer.slice(2 + index * 64 + 24, 2 + (index + 1) * 64)}` as const);
}

/** The wallet's V2 positions, in the newest pools first. */
export async function loadV2Positions(account: `0x${string}`): Promise<Position[]> {
  const count = await client.readContract({ address: FACTORY, abi: FACTORY_ABI, functionName: "allPairsLength" });
  const ranges: [bigint, bigint][] = [];
  for (let first = 0n; first < count; first += SCAN_CHUNK) ranges.push([first, first + SCAN_CHUNK < count ? first + SCAN_CHUNK - 1n : count - 1n]);
  const pairs = (await Promise.all(ranges.map(([first, last]) => scanOwned(account, first, last)))).flat().reverse().slice(0, MAX_POSITIONS);
  if (!pairs.length) return [];

  const state = await client.multicall({
    allowFailure: false,
    contracts: pairs.flatMap((address) => [
      { address, abi: PAIR_ABI, functionName: "token0" } as const,
      { address, abi: PAIR_ABI, functionName: "token1" } as const,
      { address, abi: PAIR_ABI, functionName: "getReserves" } as const,
      { address, abi: PAIR_ABI, functionName: "totalSupply" } as const,
      { address, abi: PAIR_ABI, functionName: "balanceOf", args: [account] } as const,
    ]),
  });
  const positions = await Promise.all(
    pairs.map(async (address, index) => {
      const [token0, token1, reserves, supply, liquidity] = state.slice(index * 5, index * 5 + 5) as [`0x${string}`, `0x${string}`, readonly [bigint, bigint, number], bigint, bigint];
      const pool = toPool(address, (await Promise.all([loadToken(token0), loadToken(token1)])) as [Token, Token], reserves, supply);
      return { tokenId: 0n, pool, tickLower: MIN_TICK, tickUpper: MAX_TICK, liquidity, ...pairAmounts(pool, liquidity), fees0: 0n, fees1: 0n, inRange: true };
    }),
  );
  return positions.filter((position) => position.liquidity > 0n);
}

// ------------------------------------------------------------------ calls

/**
 * The deposit for a fixed amount of one token: the other in the ratio the pool holds them, and how
 * much of the pool's own token the two bring.
 */
export function planV2Deposit({ pool, amount, side }: { pool: V2Pool; amount: bigint; side: 0 | 1 }): { liquidity: bigint; amount0: bigint; amount1: bigint } {
  const { balance0, balance1, supply } = pool;
  if (balance0 === 0n || balance1 === 0n) return { liquidity: 0n, amount0: 0n, amount1: 0n };
  const amount0 = side === 0 ? amount : (amount * balance0) / balance1;
  const amount1 = side === 1 ? amount : (amount * balance1) / balance0;
  const [from0, from1] = [(amount0 * supply) / balance0, (amount1 * supply) / balance1];
  const liquidity = from0 < from1 ? from0 : from1;
  return liquidity > 0n ? { liquidity, amount0, amount1 } : { liquidity: 0n, amount0: 0n, amount1: 0n };
}

const encode = (functionName: string, args: readonly unknown[]) =>
  // The ABI is a fixed list; the names passed below are all in it.
  encodeFunctionData({ abi: ROUTER_ABI, functionName, args } as Parameters<typeof encodeFunctionData>[0]);

/** Deposits both tokens. With `payWithEth`, the WETH side is sent as ETH and the router returns what the pool did not need. */
export function buildV2AddCall({
  pool,
  amount0,
  amount1,
  amount0Min,
  amount1Min,
  recipient,
  deadline,
  payWithEth,
}: {
  pool: V2Pool;
  amount0: bigint;
  amount1: bigint;
  amount0Min: bigint;
  amount1Min: bigint;
  recipient: `0x${string}`;
  deadline: bigint;
  payWithEth: boolean;
}): Call {
  if (!payWithEth || !poolHasWeth(pool)) {
    return { to: V2_SPENDER, data: encode("addLiquidity", [pool.token0.address, pool.token1.address, amount0, amount1, amount0Min, amount1Min, recipient, deadline]), value: 0n };
  }
  const wethFirst = isWeth(pool.token0);
  const [token, amount, least] = wethFirst ? [pool.token1, amount1, amount1Min] : [pool.token0, amount0, amount0Min];
  const [value, leastEth] = wethFirst ? [amount0, amount0Min] : [amount1, amount1Min];
  return { to: V2_SPENDER, data: encode("addLiquidityETH", [token.address, amount, least, leastEth, recipient, deadline]), value };
}

export type PairPermit = { owner: `0x${string}`; spender: `0x${string}`; value: bigint; nonce: bigint; deadline: bigint };
export type SignedPairPermit = { v: number; r: `0x${string}`; s: `0x${string}` };

/** What the wallet has to sign so that the router can take `liquidity` of the pool's token, or null when it may already. */
export async function pairPermitFor(owner: `0x${string}`, pool: V2Pool, liquidity: bigint, deadline: bigint): Promise<PairPermit | null> {
  const [allowed, nonce] = await client.multicall({
    allowFailure: false,
    contracts: [
      { address: pool.id, abi: PAIR_ABI, functionName: "allowance", args: [owner, V2_SPENDER] },
      { address: pool.id, abi: PAIR_ABI, functionName: "nonces", args: [owner] },
    ],
  });
  return allowed >= liquidity ? null : { owner, spender: V2_SPENDER, value: liquidity, nonce, deadline };
}

export const pairPermitTypedData = (pool: V2Pool, permit: PairPermit) =>
  ({
    domain: { name: "Uniswap V2", version: "1", chainId: SEPOLIA_ID, verifyingContract: pool.id },
    types: {
      Permit: [
        { name: "owner", type: "address" },
        { name: "spender", type: "address" },
        { name: "value", type: "uint256" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    },
    primaryType: "Permit",
    message: permit,
  }) as const;

/** The signature in the parts the pool takes, or null when the pool refuses it: it cannot check one from a contract wallet. */
export async function checkPairPermit(pool: V2Pool, { owner, spender, value, deadline }: PairPermit, signature: `0x${string}`): Promise<SignedPairPermit | null> {
  try {
    const { r, s, yParity } = parseSignature(signature);
    const v = 27 + yParity;
    await client.simulateContract({ address: pool.id, abi: PAIR_ABI, functionName: "permit", args: [owner, spender, value, deadline, v, r, s] });
    return { v, r, s };
  } catch {
    return null;
  }
}

/** Withdraws `liquidity` and the fees it has earned. With `receiveEth`, the WETH side arrives as ETH. */
export function buildV2RemoveCall({
  pool,
  liquidity,
  amount0Min,
  amount1Min,
  recipient,
  deadline,
  receiveEth,
  permit,
}: {
  pool: V2Pool;
  liquidity: bigint;
  amount0Min: bigint;
  amount1Min: bigint;
  recipient: `0x${string}`;
  deadline: bigint;
  receiveEth: boolean;
  /** The signed permission for exactly `liquidity`, when one was needed. */
  permit: SignedPairPermit | null;
}): Call {
  const signed = permit ? [false, permit.v, permit.r, permit.s] : [];
  if (!receiveEth || !poolHasWeth(pool)) {
    const args = [pool.token0.address, pool.token1.address, liquidity, amount0Min, amount1Min, recipient, deadline, ...signed];
    return { to: V2_SPENDER, data: encode(permit ? "removeLiquidityWithPermit" : "removeLiquidity", args), value: 0n };
  }
  // The variant for tokens that keep a share of each transfer: it passes on what arrived, whichever token it is.
  const [token, least, leastEth] = isWeth(pool.token0) ? [pool.token1, amount1Min, amount0Min] : [pool.token0, amount0Min, amount1Min];
  const args = [token.address, liquidity, least, leastEth, recipient, deadline, ...signed];
  return { to: V2_SPENDER, data: encode(permit ? "removeLiquidityETHWithPermitSupportingFeeOnTransferTokens" : "removeLiquidityETHSupportingFeeOnTransferTokens", args), value: 0n };
}
