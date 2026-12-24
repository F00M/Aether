import { encodeFunctionData, parseAbi, parseAbiItem, parseEventLogs, type Log } from "viem";

import { TOKENS } from "../config/tokens";
import { notDeployed } from "./notDeployed";
import { AETHER_AGGREGATOR } from "./quoteConfig";
import { client, fetchEventLogs, getLatestBlockNumber } from "./quoteProviders";
import type { Token } from "./types";

/**
 * Half of every swap fee, shared with those who lock AETHER and paid in aUSD. Each payment goes by what was locked
 * when the period it falls in began, which the lock keeps a record of: nothing has to be moved or
 * signed up for, and locking just before a payment earns nothing from it.
 */
// Like aUSD's own, this address follows from the contract's code.
export const DIVIDENDS_ADDRESS = "0xB6ED97fdd003E02D0Fc4Ef581bbdF21C3cF69804" as const;
/** The lock it pays by, fixed when it was deployed. */
const LOCK_ADDRESS = "0x35ca009e59C673bCfBD7F36d7Ae899e7D4d5FeD0" as const;

const DIVIDENDS_ABI = parseAbi([
  "function period() view returns (uint256)",
  "function lastRound() view returns (uint256 start, uint256 amount, uint256 totalLocked)",
  "function claimable(address account, uint256 limit) view returns (uint256)",
  "function claim(uint256 limit) returns (uint256)",
  "event Claimed(address indexed account, uint256 amount)",
]);
const LOCK_ABI = parseAbi(["function lockedOf(address account) view returns (uint256)", "function totalLocked() view returns (uint256)"]);
const dividends = { address: DIVIDENDS_ADDRESS, abi: DIVIDENDS_ABI } as const;
const lock = { address: LOCK_ADDRESS, abi: LOCK_ABI } as const;

// A claim goes through the payments since the last one, and a transaction only has room for so many.
// What is beyond these takes another claim. At a payment an hour they go back five weeks.
const ROUNDS_PER_CLAIM = 900n;
const NO_LIMIT = 2n ** 256n - 1n;

export type Dividends = {
  /** What was last paid in, and the start of the period it was for, in seconds. null before the first. */
  last: { amount: bigint; start: number } | null;
  /** In seconds: what is locked at the start of one counts for what is paid during it. */
  period: number;
  totalLocked: bigint;
  /** null while no wallet is connected. */
  position: { claimable: bigint; locked: bigint } | null;
};

/** null while there is no dividend contract at its address. */
export async function loadDividends(account: `0x${string}` | undefined): Promise<Dividends | null> {
  const who = account ?? DIVIDENDS_ADDRESS;
  try {
    const [period, [start, amount], claimable, locked, totalLocked] = await client.multicall({
      allowFailure: false,
      contracts: [
        { ...dividends, functionName: "period" },
        { ...dividends, functionName: "lastRound" },
        { ...dividends, functionName: "claimable", args: [who, NO_LIMIT] },
        { ...lock, functionName: "lockedOf", args: [who] },
        { ...lock, functionName: "totalLocked" },
      ],
    });
    return {
      last: amount > 0n ? { amount, start: Number(start) } : null,
      period: Number(period),
      totalLocked,
      position: account ? { claimable, locked } : null,
    };
  } catch (error) {
    if (notDeployed(error as Error)) return null;
    throw error;
  }
}

/**
 * Where the diamond sends its fees: the contract that keeps half of each for the dividends and pays it
 * in as aUSD, evenly over a day (contracts/src/fees/AetherCirrus.sol, see lib/dividend-keeper.ts).
 */
export const loadFeeShare = (): Promise<`0x${string}`> =>
  client.readContract({ address: AETHER_AGGREGATOR as `0x${string}`, abi: parseAbi(["function feeRecipient() view returns (address)"]), functionName: "feeRecipient" });

const FEE_SHARE_ABI = parseAbi(["function waiting(address token) view returns (uint256 forDividends, uint256 forTreasury)"]);
const FUNDED = parseAbiItem("event Funded(address indexed account, uint256 indexed start, uint256 amount)");
// The block of the first payment.
const FIRST_PAYMENT_BLOCK = 12_400_068n;
const FEE_TOKENS = (TOKENS as Token[]).filter((token) => token.address !== "ETH");

export type DividendTotals = {
  /** Everything paid in so far, in aUSD. */
  paid: bigint;
  /** The dividends' half of the fees not paid in yet, in the tokens they came in. */
  waiting: { token: Token; amount: bigint }[];
};

export async function loadDividendTotals(): Promise<DividendTotals> {
  const [head, feeShare]: [bigint, `0x${string}`] = await Promise.all([getLatestBlockNumber(), loadFeeShare()]);
  if (head === 0n) throw new Error("Could not reach an RPC endpoint");
  const [{ logs, complete }, waiting] = await Promise.all([
    fetchEventLogs({ address: DIVIDENDS_ADDRESS, event: FUNDED, args: undefined, fromBlock: FIRST_PAYMENT_BLOCK, toBlock: head }) as Promise<{ logs: { args: { amount: bigint } }[]; complete: boolean }>,
    client.multicall({
      allowFailure: false,
      contracts: FEE_TOKENS.map((token) => ({ address: feeShare, abi: FEE_SHARE_ABI, functionName: "waiting" as const, args: [token.address as `0x${string}`] as const })),
    }),
  ]);
  // A total with payments missing from it would only be wrong.
  if (!complete) throw new Error("The payments could not all be read");
  return {
    paid: logs.reduce((sum, log) => sum + log.args.amount, 0n),
    waiting: FEE_TOKENS.map((token, index) => ({ token, amount: waiting[index][0] })).filter(({ amount }) => amount > 0n),
  };
}

/** The part of a payment a locked amount earns, in percent. */
export const dividendShare = (locked: bigint, totalLocked: bigint): number => (totalLocked > 0n ? Number((locked * 1_000_000_000n) / totalLocked) / 10_000_000 : 0);

/** The aUSD a transaction paid out, from what it left in its receipt. */
export function dividendsClaimedIn(logs: Log[]): bigint {
  return parseEventLogs({ abi: DIVIDENDS_ABI, eventName: "Claimed", logs })
    .filter((log) => log.address.toLowerCase() === DIVIDENDS_ADDRESS.toLowerCase())
    .reduce((sum, log) => sum + log.args.amount, 0n);
}

export const claimDividendsCall = () => ({ to: DIVIDENDS_ADDRESS, data: encodeFunctionData({ abi: DIVIDENDS_ABI, functionName: "claim", args: [ROUNDS_PER_CLAIM] }) });
