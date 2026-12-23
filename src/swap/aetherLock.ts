import { encodeFunctionData, parseAbi } from "viem";

import { TOKENS } from "../config/tokens";
import { AETHER_AGGREGATOR } from "./quoteConfig";
import { client } from "./quoteProviders";
import type { Token } from "./types";

/**
 * AETHER locked for a lower swap fee. The tokens sit in AetherLock, a contract with no owner; which
 * amounts earn which discount is set on the diamond, which is also where the lock's address is read
 * from, so a change there needs no release.
 */
export const AETHER = TOKENS.find((token: Token) => token.symbol === "AETHER") as Token;
const AETHER_ADDRESS = AETHER.address as `0x${string}`;

const DIAMOND_ABI = parseAbi([
  "struct Tier { uint128 minLocked; uint16 discountBps; }",
  "function feeBps() view returns (uint16)",
  "function feeDiscount() view returns (address lock, Tier[] tiers)",
]);
const LOCK_ABI = parseAbi([
  "function UNLOCK_DELAY() view returns (uint256)",
  "function lockedOf(address account) view returns (uint256)",
  "function unlockOf(address account) view returns (uint256 amount, uint256 availableAt)",
  "function lock(uint256 amount)",
  "function requestUnlock(uint256 amount)",
  "function cancelUnlock()",
  "function withdraw()",
]);
const ERC20_ABI = parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
]);

export type LockTier = { minLocked: bigint; discountBps: number };
export type LockTerms = {
  /** null while no lock is set: nothing earns a discount then. */
  lock: `0x${string}` | null;
  tiers: LockTier[];
  feeBps: number;
  unlockSeconds: number;
};
export type LockPosition = {
  balance: bigint;
  allowance: bigint;
  locked: bigint;
  unlocking: bigint;
  /** Unix seconds. */
  availableAt: number;
};

export async function loadLockTerms(): Promise<LockTerms> {
  const diamond = { address: AETHER_AGGREGATOR as `0x${string}`, abi: DIAMOND_ABI } as const;
  const [fee, discount] = await client.multicall({
    contracts: [
      { ...diamond, functionName: "feeBps" },
      { ...diamond, functionName: "feeDiscount" },
    ],
  });
  if (fee.status !== "success") throw fee.error;
  const off: LockTerms = { lock: null, tiers: [], feeBps: Number(fee.result), unlockSeconds: 0 };
  // The multicall itself answered, so this one failing is the diamond saying it has no such function.
  if (discount.status !== "success") return off;
  const [lock, tiers] = discount.result;
  if (!tiers.length) return off;
  const delay = await client.readContract({ address: lock, abi: LOCK_ABI, functionName: "UNLOCK_DELAY" });
  return { ...off, lock, tiers: tiers.map((tier) => ({ minLocked: tier.minLocked, discountBps: tier.discountBps })), unlockSeconds: Number(delay) };
}

export async function loadLockPosition(lock: `0x${string}`, account: `0x${string}`): Promise<LockPosition> {
  const [balance, allowance, locked, [unlocking, availableAt]] = await client.multicall({
    allowFailure: false,
    contracts: [
      { address: AETHER_ADDRESS, abi: ERC20_ABI, functionName: "balanceOf", args: [account] },
      { address: AETHER_ADDRESS, abi: ERC20_ABI, functionName: "allowance", args: [account, lock] },
      { address: lock, abi: LOCK_ABI, functionName: "lockedOf", args: [account] },
      { address: lock, abi: LOCK_ABI, functionName: "unlockOf", args: [account] },
    ],
  });
  return { balance, allowance, locked, unlocking, availableAt: Number(availableAt) };
}

/** The discount a locked amount earns, as the contract works it out. */
export const discountFor = (tiers: LockTier[], locked: bigint): number =>
  tiers.reduce((best, tier) => (locked >= tier.minLocked ? tier.discountBps : best), 0);

/** The swap fee left after a discount, in bps. */
export const feeAfter = (feeBps: number, discountBps: number): number => (feeBps * (10000 - discountBps)) / 10000;

export const lockCall = (amount: bigint) => encodeFunctionData({ abi: LOCK_ABI, functionName: "lock", args: [amount] });
export const requestUnlockCall = (amount: bigint) => encodeFunctionData({ abi: LOCK_ABI, functionName: "requestUnlock", args: [amount] });
export const cancelUnlockCall = () => encodeFunctionData({ abi: LOCK_ABI, functionName: "cancelUnlock" });
export const withdrawCall = () => encodeFunctionData({ abi: LOCK_ABI, functionName: "withdraw" });
