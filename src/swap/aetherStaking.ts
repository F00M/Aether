import { encodeFunctionData, erc20Abi, formatUnits, parseAbi, parseEventLogs, type Log } from "viem";

import { AETHER } from "./aetherLock";
import { AUSD } from "./aetherUsd";
import { notDeployed } from "./notDeployed";
import type { PermitTerms, PermitWithDeadline } from "./permit";
import { client } from "./quoteProviders";
import type { Token } from "./types";

/**
 * Staking for AETHER: aUSD, or the token of the Uniswap V2 pool aUSD/AETHER. Each has a contract of its
 * own with the same code. The rewards come from a budget paid in beforehand, shared every second among
 * those staking by how much they have in, and the stake can be taken out at any time.
 */
// Like aUSD's own, these addresses follow from the contract's code, and the pool's from its two tokens.
const STAKING_ADDRESS = "0xf5e585aE12c658E5DdbE5eB796Ad0A19799be009" as const;
const LP_STAKING_ADDRESS = "0xc5015B854d4d220F3cd6979C38b2D8953A9F7CEd" as const;
const LP_TOKEN = "0x7687CEe27dAED8Aa08674Ab75056CA99B0E74bc4" as const;

/** Something that can be staked, and the contract that takes it. */
export type Stakeable = {
  id: "ausd" | "lp";
  /** Its page. */
  href: string;
  name: string;
  contract: `0x${string}`;
  token: { address: `0x${string}`; symbol: string; decimals: number };
  /** What it stands for: the token itself, or the two that a pool's token is a share of. */
  made: readonly Token[];
  /** How the token names itself in what a wallet signs. */
  domain: PermitTerms["domain"];
};
export const AUSD_STAKING: Stakeable = {
  id: "ausd",
  href: "/stake",
  name: AUSD.symbol,
  contract: STAKING_ADDRESS,
  token: { address: AUSD.address as `0x${string}`, symbol: AUSD.symbol, decimals: AUSD.decimals },
  made: [AUSD],
  domain: { name: "Aether USD", version: "1" },
};
export const LP_STAKING: Stakeable = {
  id: "lp",
  href: "/stake/lp",
  name: `${AUSD.symbol} / ${AETHER.symbol} LP`,
  contract: LP_STAKING_ADDRESS,
  token: { address: LP_TOKEN, symbol: "LP", decimals: 18 },
  // In the pool's own order.
  made: [AUSD, AETHER],
  domain: { name: "Uniswap V2", version: "1" },
};
export const STAKEABLES = [AUSD_STAKING, LP_STAKING] as const;

const STAKING_ABI = parseAbi([
  "function totalStaked() view returns (uint256)",
  "function stakedOf(address account) view returns (uint256)",
  "function earned(address account) view returns (uint256)",
  "function program() view returns (uint256 perSecond, uint256 left, uint256 ends)",
  "function period() view returns (uint256)",
  "function fund(uint256 amount)",
  "function stake(uint256 amount)",
  "function stakeWithPermit(uint256 amount, uint256 deadline, uint8 v, bytes32 r, bytes32 s)",
  "function unstake(uint256 amount)",
  "function claim()",
  "function exit()",
  "event Claimed(address indexed account, uint256 amount)",
]);
const POOL_ABI = parseAbi(["function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)", "function totalSupply() view returns (uint256)"]);

export type StakingProgram = {
  totalStaked: bigint;
  /** AETHER paid out every second, to everyone together: 0 once the budget is spent. */
  perSecond: bigint;
  /** What is left of the budget. */
  left: bigint;
  /** When it runs out, in seconds. While nobody stakes it waits, and this moves on with the clock. */
  ends: number;
  /** How long a budget is spread over, in seconds. */
  period: number;
};
export type StakingPosition = { balance: bigint; staked: bigint; earned: bigint };

export const DAY_SECONDS = 86_400n;

/**
 * What a year at today's rate and total would pay, in percent of the stake. `stakedValue` is what all of
 * it is worth, in the same money as the price. null while it cannot be told: AETHER has no price in the
 * pools, or nobody stakes and there is nothing to share it over.
 */
export function stakingApr({ perSecond }: StakingProgram, stakedValue: number | null, aetherPrice: number | undefined): number | null {
  if (perSecond === 0n) return 0;
  if (!aetherPrice || !stakedValue) return null;
  const yearly = Number(formatUnits(perSecond * DAY_SECONDS * 365n, AETHER.decimals)) * aetherPrice;
  return (yearly / stakedValue) * 100;
}

// How much later than now an addition may land and still be enough.
const FUNDING_MARGIN = 600n;

/**
 * The least AETHER that can be added to a budget. An addition is spread together with what is left over
 * a whole new period, and the contract refuses one that would bring the daily amount down: it has to
 * make up for the time that has already gone. Any amount will do once the budget is spent.
 */
export function leastFunding({ perSecond, left, period }: StakingProgram): bigint {
  if (perSecond === 0n) return 0n;
  const whole = BigInt(period);
  const gone = whole - left / perSecond + FUNDING_MARGIN;
  return (perSecond + 1n) * (gone < whole ? gone : whole);
}

/** The AETHER paid out every second once this much is added. */
export const rateAfter = ({ left, period }: StakingProgram, amount: bigint): bigint => (left + amount) / BigInt(period);

export type Staking = {
  program: StakingProgram;
  /** null while no wallet is connected. */
  position: StakingPosition | null;
  /** For a pool's token, how many there are and what the pool holds of each of its two; else null. */
  pool: { supply: bigint; held: readonly [bigint, bigint] } | null;
};

/** What some of the staked token stands for: itself, or that share of what the pool holds. */
export function madeOf({ token, made }: Stakeable, { pool }: Staking, amount: bigint): { token: Token; amount: bigint }[] {
  if (!pool) return made.filter(({ address }) => address === token.address).map((entry) => ({ token: entry, amount }));
  return made.map((entry, index) => ({ token: entry, amount: pool.supply > 0n ? (pool.held[index] * amount) / pool.supply : 0n }));
}

/**
 * The program and a wallet's part in it, in one read so that they always describe the same moment.
 * null while there is no staking contract at its address.
 */
export async function loadStaking({ id, contract, token }: Stakeable, account: `0x${string}` | undefined): Promise<Staking | null> {
  const who = account ?? contract;
  const staking = { address: contract, abi: STAKING_ABI } as const;
  const pool = { address: token.address, abi: POOL_ABI } as const;
  const reads = [
    { ...staking, functionName: "totalStaked" },
    { ...staking, functionName: "program" },
    { ...staking, functionName: "period" },
    { ...staking, functionName: "stakedOf", args: [who] },
    { ...staking, functionName: "earned", args: [who] },
    { address: token.address, abi: erc20Abi, functionName: "balanceOf", args: [who] },
  ] as const;
  try {
    const [totalStaked, [perSecond, left, ends], period, staked, earned, balance, supply, held] =
      id === "lp"
        ? await client.multicall({ allowFailure: false, contracts: [...reads, { ...pool, functionName: "totalSupply" }, { ...pool, functionName: "getReserves" }] })
        : [...(await client.multicall({ allowFailure: false, contracts: reads })), null, null];
    return {
      program: { totalStaked, perSecond, left, ends: Number(ends), period: Number(period) },
      position: account ? { balance, staked, earned } : null,
      pool: supply === null || held === null ? null : { supply, held: [held[0], held[1]] },
    };
  } catch (error) {
    if (notDeployed(error as Error)) return null;
    throw error;
  }
}

/** The AETHER the contract may already take from a wallet for its budget. */
export const fundingAllowance = ({ contract }: Stakeable, account: `0x${string}`): Promise<bigint> =>
  client.readContract({ address: AETHER.address as `0x${string}`, abi: erc20Abi, functionName: "allowance", args: [account, contract] });

/** What the wallet has to sign to stake. */
export const stakeTerms = ({ contract, token, domain }: Stakeable): PermitTerms => ({ token: token.address, symbol: token.symbol, spender: contract, domain });

/** The AETHER a transaction paid out, from what it left in its receipt. */
export function claimedIn({ contract }: Stakeable, logs: Log[]): bigint {
  return parseEventLogs({ abi: STAKING_ABI, eventName: "Claimed", logs })
    .filter((log) => log.address.toLowerCase() === contract.toLowerCase())
    .reduce((sum, log) => sum + log.args.amount, 0n);
}

const call = ({ contract }: Stakeable, data: `0x${string}`) => ({ to: contract, data });

/** With a signed permit it needs no approval first. */
export const stakeCall = (what: Stakeable, amount: bigint, permit: PermitWithDeadline | null) =>
  call(
    what,
    permit
      ? encodeFunctionData({ abi: STAKING_ABI, functionName: "stakeWithPermit", args: [amount, permit.deadline, permit.v, permit.r, permit.s] })
      : encodeFunctionData({ abi: STAKING_ABI, functionName: "stake", args: [amount] }),
  );
export const unstakeCall = (what: Stakeable, amount: bigint) => call(what, encodeFunctionData({ abi: STAKING_ABI, functionName: "unstake", args: [amount] }));
export const claimCall = (what: Stakeable) => call(what, encodeFunctionData({ abi: STAKING_ABI, functionName: "claim" }));
/** Takes out the whole stake and the rewards with it. */
export const exitCall = (what: Stakeable) => call(what, encodeFunctionData({ abi: STAKING_ABI, functionName: "exit" }));
/** Adds to the rewards. Anyone may, and nobody can take them out again. */
export const fundCall = (what: Stakeable, amount: bigint) => call(what, encodeFunctionData({ abi: STAKING_ABI, functionName: "fund", args: [amount] }));
