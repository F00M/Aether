import { encodeFunctionData, erc20Abi, formatUnits, parseAbi, parseEventLogs, type Log } from "viem";

import { AETHER } from "./aetherLock";
import { AUSD } from "./aetherUsd";
import { notDeployed } from "./notDeployed";
import type { PermitTerms, PermitWithDeadline } from "./permit";
import { client } from "./quoteProviders";

/**
 * Staking aUSD for AETHER. The rewards come from a budget paid in beforehand, shared every second
 * among those staking by how much they have in, and the stake can be taken out at any time.
 */
// Like aUSD's own, this address follows from the contract's code.
export const STAKING_ADDRESS = "0xf5e585aE12c658E5DdbE5eB796Ad0A19799be009" as const;
/** What the wallet has to sign to stake: aUSD names itself this way in its signature domain. */
export const AUSD_TERMS: PermitTerms = { token: AUSD.address as `0x${string}`, symbol: AUSD.symbol, spender: STAKING_ADDRESS, domain: { name: "Aether USD", version: "1" } };

const STAKING_ABI = parseAbi([
  "function totalStaked() view returns (uint256)",
  "function stakedOf(address account) view returns (uint256)",
  "function earned(address account) view returns (uint256)",
  "function program() view returns (uint256 perSecond, uint256 left, uint256 ends)",
  "function stake(uint256 amount)",
  "function stakeWithPermit(uint256 amount, uint256 deadline, uint8 v, bytes32 r, bytes32 s)",
  "function unstake(uint256 amount)",
  "function claim()",
  "function exit()",
  "event Claimed(address indexed account, uint256 amount)",
]);
const staking = { address: STAKING_ADDRESS, abi: STAKING_ABI } as const;

export type StakingProgram = {
  totalStaked: bigint;
  /** AETHER paid out every second, to everyone together: 0 once the budget is spent. */
  perSecond: bigint;
  /** What is left of the budget. */
  left: bigint;
  /** When it runs out, in seconds. While nobody stakes it waits, and this moves on with the clock. */
  ends: number;
};
export type StakingPosition = { balance: bigint; staked: bigint; earned: bigint };

export const DAY_SECONDS = 86_400n;

/**
 * What a year at today's rate and total would pay, in percent of the stake. null while it cannot be
 * told: AETHER has no price in the pools, or nobody stakes and there is nothing to share it over.
 */
export function stakingApr({ perSecond, totalStaked }: StakingProgram, aetherPrice: number | undefined): number | null {
  if (perSecond === 0n) return 0;
  if (!aetherPrice || totalStaked === 0n) return null;
  const yearly = Number(formatUnits(perSecond * DAY_SECONDS * 365n, AETHER.decimals)) * aetherPrice;
  return (yearly / Number(formatUnits(totalStaked, AUSD.decimals))) * 100;
}

/** `position` is null while no wallet is connected. */
export type Staking = { program: StakingProgram; position: StakingPosition | null };

/**
 * The program and a wallet's part in it, in one read so that they always describe the same moment.
 * null while there is no staking contract at its address.
 */
export async function loadStaking(account: `0x${string}` | undefined): Promise<Staking | null> {
  const who = account ?? STAKING_ADDRESS;
  try {
    const [totalStaked, [perSecond, left, ends], staked, earned, balance] = await client.multicall({
      allowFailure: false,
      contracts: [
        { ...staking, functionName: "totalStaked" },
        { ...staking, functionName: "program" },
        { ...staking, functionName: "stakedOf", args: [who] },
        { ...staking, functionName: "earned", args: [who] },
        { address: AUSD.address as `0x${string}`, abi: erc20Abi, functionName: "balanceOf", args: [who] },
      ],
    });
    return { program: { totalStaked, perSecond, left, ends: Number(ends) }, position: account ? { balance, staked, earned } : null };
  } catch (error) {
    if (notDeployed(error as Error)) return null;
    throw error;
  }
}

/** The AETHER a transaction paid out, from what it left in its receipt. */
export function claimedIn(logs: Log[]): bigint {
  return parseEventLogs({ abi: STAKING_ABI, eventName: "Claimed", logs })
    .filter((log) => log.address.toLowerCase() === STAKING_ADDRESS.toLowerCase())
    .reduce((sum, log) => sum + log.args.amount, 0n);
}

const call = (data: `0x${string}`) => ({ to: STAKING_ADDRESS, data });

/** With a signed permit it needs no approval first. */
export const stakeCall = (amount: bigint, permit: PermitWithDeadline | null) =>
  call(
    permit
      ? encodeFunctionData({ abi: STAKING_ABI, functionName: "stakeWithPermit", args: [amount, permit.deadline, permit.v, permit.r, permit.s] })
      : encodeFunctionData({ abi: STAKING_ABI, functionName: "stake", args: [amount] }),
  );
export const unstakeCall = (amount: bigint) => call(encodeFunctionData({ abi: STAKING_ABI, functionName: "unstake", args: [amount] }));
export const claimCall = () => call(encodeFunctionData({ abi: STAKING_ABI, functionName: "claim" }));
/** Takes out the whole stake and the rewards with it. */
export const exitCall = () => call(encodeFunctionData({ abi: STAKING_ABI, functionName: "exit" }));
