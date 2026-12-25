import { encodeFunctionData, erc20Abi, formatUnits, parseAbi, parseEventLogs, zeroAddress, type Log } from "viem";

import { AETHER } from "./aetherLock";
import { AUSD } from "./aetherUsd";
import { notDeployed } from "./notDeployed";
import type { PermitTerms, PermitWithDeadline } from "./permit";
import { client } from "./quoteProviders";
import type { Token } from "./types";

/**
 * Staking for AETHER: aUSD, or the token of the Uniswap V2 pool aUSD/AETHER, each with a contract of its
 * own. The rewards come from a budget paid in beforehand, shared every second among those staking by how
 * much they have in, and the stake can be taken out at any time.
 *
 * The pool's contract also counts locked AETHER, which makes a stake weigh up to twice what is in it, and
 * its code can be replaced: new code is named first, and takes over no sooner than a delay later.
 */
// Like aUSD's own, these addresses follow from the contract's code, and the pool's from its two tokens.
// ZEPHYR names the code that boosted staking runs.
const STAKING_ADDRESS = "0xf5e585aE12c658E5DdbE5eB796Ad0A19799be009" as const;
const LP_STAKING_ADDRESS = "0xB5B0D32639d0787f699CbF7bEEAB9D2C6545Bb0c" as const;
const ZEPHYR_ADDRESS = "0x80416db980cace2B15fA9fCE70587e8989A89539" as const;
/** Where the AETHER is locked that a boost goes by. */
export const LOCK_ADDRESS = "0x35ca009e59C673bCfBD7F36d7Ae899e7D4d5FeD0" as const;
const LP_TOKEN = "0x7687CEe27dAED8Aa08674Ab75056CA99B0E74bc4" as const;

/** Something that can be staked, and the contract that takes it. */
export type Stakeable = {
  id: "ausd" | "lp";
  /** Its page. */
  href: string;
  name: string;
  contract: `0x${string}`;
  /** Whether locked AETHER raises a stake's share. */
  boosts: boolean;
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
  boosts: false,
  token: { address: AUSD.address as `0x${string}`, symbol: AUSD.symbol, decimals: AUSD.decimals },
  made: [AUSD],
  domain: { name: "Aether USD", version: "1" },
};
export const LP_STAKING: Stakeable = {
  id: "lp",
  href: "/stake/lp",
  name: `${AUSD.symbol} / ${AETHER.symbol} LP`,
  contract: LP_STAKING_ADDRESS,
  boosts: true,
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
const BOOST_ABI = parseAbi([
  "function totalWeight() view returns (uint256)",
  "function boostPerLock() view returns (uint256)",
  "function weightOf(address account) view returns (uint256 counted, uint256 current)",
  "function refresh(address[] accounts)",
]);
const LOCK_ABI = parseAbi(["function lockedOf(address account) view returns (uint256)"]);
const ZEPHYR_ABI = parseAbi([
  "function pending() view returns (address)",
  "function readyAt() view returns (uint256)",
]);
const POOL_ABI = parseAbi(["function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)", "function totalSupply() view returns (uint256)"]);

export type StakingProgram = {
  totalStaked: bigint;
  /** What all stakes count for together, boosts included: rewards are shared by it. */
  totalWeight: bigint;
  /** How much of the staked token one locked AETHER lets count twice; 0 where nothing does. */
  boostPerLock: bigint;
  /** AETHER paid out every second, to everyone together: 0 once the budget is spent. */
  perSecond: bigint;
  /** What is left of the budget. */
  left: bigint;
  /** When it runs out, in seconds. While nobody stakes it waits, and this moves on with the clock. */
  ends: number;
  /** How long a budget is spread over, in seconds. */
  period: number;
};
export type StakingPosition = {
  balance: bigint;
  staked: bigint;
  earned: bigint;
  /** What the stake counts for, and what it would if it were counted again now. */
  weight: Weight;
  locked: bigint;
};
export type Weight = { counted: bigint; current: bigint };

export const DAY_SECONDS = 86_400n;

/**
 * What a year at today's rate and total would pay, in percent of a stake without a boost. `weightValue` is
 * what all that counts is worth, in the same money as the price. null while it cannot be told: AETHER has no price in the
 * pools, or nobody stakes and there is nothing to share it over.
 */
export function stakingApr({ perSecond }: StakingProgram, weightValue: number | null, aetherPrice: number | undefined): number | null {
  if (perSecond === 0n) return 0;
  if (!aetherPrice || !weightValue) return null;
  const yearly = Number(formatUnits(perSecond * DAY_SECONDS * 365n, AETHER.decimals)) * aetherPrice;
  return (yearly / weightValue) * 100;
}

/** As much as a lock can make a stake count for. */
export const FULL_BOOST = 2;
const AETHER_UNIT = 10n ** BigInt(AETHER.decimals);

/** What a stake counts for with this much AETHER locked, as the contract works it out. */
export function weightWith({ boostPerLock }: StakingProgram, staked: bigint, locked: bigint): bigint {
  const boosted = (locked * boostPerLock) / AETHER_UNIT;
  return staked + (boosted < staked ? boosted : staked);
}
/** 1 without a boost, up to FULL_BOOST. */
export const boostOf = (staked: bigint, weight: bigint): number => (staked > 0n ? Number((weight * 10_000n) / staked) / 10_000 : 1);
/** The AETHER still to be locked for a stake to count for the most it can. */
export function lockForFullBoost({ boostPerLock }: StakingProgram, staked: bigint, locked: bigint): bigint {
  if (boostPerLock === 0n) return 0n;
  const needed = (staked * AETHER_UNIT + boostPerLock - 1n) / boostPerLock;
  return needed > locked ? needed - locked : 0n;
}

// How much later than now an addition may land and still be enough.
const FUNDING_MARGIN = 600n;

/**
 * The least AETHER that can be added to a budget. An addition is spread together with what is left over
 * a whole new period, and must not bring the daily amount down. aUSD's contract refuses one that would: it
 * has to make up for the time that has already gone, until the budget is spent. The boosted one takes any.
 */
export function leastFunding({ boosts }: Stakeable, { perSecond, left, period }: StakingProgram): bigint {
  if (perSecond === 0n || boosts) return 0n;
  const whole = BigInt(period);
  const gone = whole - left / perSecond + FUNDING_MARGIN;
  return (perSecond + 1n) * (gone < whole ? gone : whole);
}

/** The AETHER paid out every second once this much is added, and for how many seconds. */
export function fundedWith({ perSecond, left, period }: StakingProgram, amount: bigint): { perSecond: bigint; seconds: number } {
  const next = (left + amount) / BigInt(period);
  // Too little for a whole new period at the rate that is running: it lasts longer by that much instead.
  return next < perSecond ? { perSecond, seconds: Number((left + amount) / perSecond) } : { perSecond: next, seconds: period };
}

export type Staking = {
  program: StakingProgram;
  /** null while no wallet is connected. */
  position: StakingPosition | null;
  /** For a pool's token, how many there are and what the pool holds of each of its two; else null. */
  pool: { supply: bigint; held: readonly [bigint, bigint] } | null;
  /** New code that is waiting to take over the contract, and from when it can, in seconds. */
  upgrade: { code: `0x${string}`; readyAt: number } | null;
};

/** What some of the staked token stands for: itself, or that share of what the pool holds. */
export function madeOf({ token, made }: Stakeable, { pool }: Staking, amount: bigint): { token: Token; amount: bigint }[] {
  if (!pool) return made.filter(({ address }) => address === token.address).map((entry) => ({ token: entry, amount }));
  return made.map((entry, index) => ({ token: entry, amount: pool.supply > 0n ? (pool.held[index] * amount) / pool.supply : 0n }));
}

type Reads = readonly [totalStaked: bigint, program: readonly [bigint, bigint, bigint], period: bigint, staked: bigint, earned: bigint, balance: bigint];
const withoutBoost = ([totalStaked, [perSecond, left, ends], period, staked, earned, balance]: Reads): { program: StakingProgram; position: StakingPosition } => ({
  program: { totalStaked, totalWeight: totalStaked, boostPerLock: 0n, perSecond, left, ends: Number(ends), period: Number(period) },
  position: { balance, staked, earned, weight: { counted: staked, current: staked }, locked: 0n },
});

/**
 * The program and a wallet's part in it, in one read so that they always describe the same moment.
 * null while there is no staking contract at its address.
 */
export async function loadStaking({ id, contract, token }: Stakeable, account: `0x${string}` | undefined): Promise<Staking | null> {
  const who = account ?? contract;
  const staking = { address: contract, abi: STAKING_ABI } as const;
  const boosted = { address: contract, abi: BOOST_ABI } as const;
  const pool = { address: token.address, abi: POOL_ABI } as const;
  const code = { address: ZEPHYR_ADDRESS, abi: ZEPHYR_ABI } as const;
  const reads = [
    { ...staking, functionName: "totalStaked" },
    { ...staking, functionName: "program" },
    { ...staking, functionName: "period" },
    { ...staking, functionName: "stakedOf", args: [who] },
    { ...staking, functionName: "earned", args: [who] },
    { address: token.address, abi: erc20Abi, functionName: "balanceOf", args: [who] },
  ] as const;
  try {
    if (id === "ausd") {
      const { program, position } = withoutBoost(await client.multicall({ allowFailure: false, contracts: reads }));
      return { program, position: account ? position : null, pool: null, upgrade: null };
    }
    const [a, b, c, d, e, f, supply, held, totalWeight, boostPerLock, [counted, current], locked, pending, readyAt] = await client.multicall({
      allowFailure: false,
      contracts: [
        ...reads,
        { ...pool, functionName: "totalSupply" },
        { ...pool, functionName: "getReserves" },
        { ...boosted, functionName: "totalWeight" },
        { ...boosted, functionName: "boostPerLock" },
        { ...boosted, functionName: "weightOf", args: [who] },
        { address: LOCK_ADDRESS, abi: LOCK_ABI, functionName: "lockedOf", args: [who] },
        { ...code, functionName: "pending" },
        { ...code, functionName: "readyAt" },
      ],
    });
    const { program, position } = withoutBoost([a, b, c, d, e, f]);
    return {
      program: { ...program, totalWeight, boostPerLock },
      position: account ? { ...position, weight: { counted, current }, locked } : null,
      pool: { supply, held: [held[0], held[1]] },
      upgrade: pending === zeroAddress ? null : { code: pending, readyAt: Number(readyAt) },
    };
  } catch (error) {
    if (notDeployed(error as Error)) return null;
    throw error;
  }
}

/** What each of these wallets' stakes counts for; null for one that could not be read. */
export async function boostedWeights({ contract }: Stakeable, accounts: `0x${string}`[]): Promise<(Weight | null)[]> {
  const answers = await client.multicall({ contracts: accounts.map((account) => ({ address: contract, abi: BOOST_ABI, functionName: "weightOf", args: [account] }) as const) });
  return answers.map(({ status, result }) => (status === "success" ? { counted: result[0], current: result[1] } : null));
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
/** Has the AETHER these wallets have locked counted again. Anyone may, for anyone. */
export const refreshCall = (what: Stakeable, accounts: `0x${string}`[]) => call(what, encodeFunctionData({ abi: BOOST_ABI, functionName: "refresh", args: [accounts] }));
/** Adds to the rewards. Anyone may, and nobody can take them out again. */
export const fundCall = (what: Stakeable, amount: bigint) => call(what, encodeFunctionData({ abi: STAKING_ABI, functionName: "fund", args: [amount] }));
