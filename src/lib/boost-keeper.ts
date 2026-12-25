/**
 * Ends the boosts that are no longer backed by locked AETHER. A staking contract counts a wallet's lock
 * when its stake is touched, so one that unlocks and then stays away would keep its larger share at the
 * others' expense. Anyone may have it counted again; this does it for everyone who unlocked lately.
 *
 * Server-only.
 */
import "./server-engine";

import { parseAbiItem } from "viem";

import { boostedWeights, LOCK_ADDRESS, refreshCall, STAKEABLES } from "../swap/aetherStaking";
import { fetchEventLogs, getLatestBlockNumber } from "../swap/quoteProviders";
import { reasonOf, type Keeper } from "./keeper";

const UNLOCK_REQUESTED = parseAbiItem("event UnlockRequested(address indexed account, uint256 amount, uint256 availableAt)");
// About a day of blocks: a run or two that did not happen are made up for.
const LOOKBACK = 7_200n;
// The latest ones of a run, and how many of them are counted again in one transaction.
const MOST_ACCOUNTS = 400;
const MOST_AT_ONCE = 50;

export async function refreshBoosts({ run, send }: Keeper): Promise<void> {
  try {
    const head: bigint = await getLatestBlockNumber();
    if (head === 0n) throw new Error("no endpoint answered");
    const { logs } = (await fetchEventLogs({ address: LOCK_ADDRESS, event: UNLOCK_REQUESTED, args: undefined, fromBlock: head > LOOKBACK ? head - LOOKBACK : 0n, toBlock: head })) as {
      logs: { args?: { account?: `0x${string}` } }[];
    };
    const accounts = [...new Set(logs.flatMap(({ args }) => args?.account ?? []))].slice(-MOST_ACCOUNTS);
    if (!accounts.length) return;
    for (const what of STAKEABLES.filter(({ boosts }) => boosts)) {
      const weights = await boostedWeights(what, accounts);
      const stale = accounts.filter((_, index) => weights[index] && weights[index].counted > weights[index].current).slice(-MOST_AT_ONCE);
      if (!stale.length) continue;
      const { to, data } = refreshCall(what, stale);
      if (!(await send(`boosts in ${what.name}`, to, data))) return;
    }
  } catch (error) {
    run.skipped.boosts = reasonOf(error);
  }
}
