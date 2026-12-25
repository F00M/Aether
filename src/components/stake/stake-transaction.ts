import { formatUnits } from "viem";

import { useTransaction } from "@/components/pools/use-transaction";
import { formatAmount } from "@/lib/format";
import { refreshAfterStaking } from "@/lib/queries";
import { AETHER } from "@/swap/aetherLock";
import { claimCall, claimedIn, exitCall, fundCall, fundingAllowance, refreshCall, stakeCall, stakeTerms, unstakeCall, type Stakeable } from "@/swap/aetherStaking";

/** "12.5 aUSD": an amount of any token. */
export const amountText = ({ symbol, decimals }: { symbol: string; decimals: number }, amount: bigint) => `${formatAmount(Number(formatUnits(amount, decimals)))} ${symbol}`;
export const rewardText = (amount: bigint) => amountText(AETHER, amount);
/** "1.25x": how many times what is in it a stake counts for. */
export const boostText = (boost: number) => `${Number(boost.toFixed(2))}x`;

/** Stakes, takes the stake out again, claims the AETHER it has earned, has its boost counted again, or adds AETHER to the rewards. */
export function useStakingTransaction(what: Stakeable) {
  const { send, ...rest } = useTransaction(refreshAfterStaking(what));
  const stakedText = (amount: bigint) => amountText(what.token, amount);
  return {
    ...rest,
    stake: (amount: bigint) =>
      send({
        submitted: "Stake submitted",
        confirmed: "Staked",
        failed: "Stake failed",
        detail: stakedText(amount),
        prepare: async ({ allow }) => {
          const { permit, approved } = await allow(stakeTerms(what), amount);
          return { call: stakeCall(what, amount, permit), afterApproval: approved };
        },
      }),
    /** `everything` takes the rewards out along with the whole stake. */
    unstake: (amount: bigint, everything: boolean) =>
      send({
        submitted: "Unstake submitted",
        confirmed: "Unstaked",
        failed: "Unstake failed",
        detail: stakedText(amount),
        settled: everything ? (logs) => `${stakedText(amount)} + ${rewardText(claimedIn(what, logs))}` : undefined,
        prepare: () => ({ call: everything ? exitCall(what) : unstakeCall(what, amount) }),
      }),
    claim: (amount: bigint) =>
      send({
        submitted: "Claim submitted",
        confirmed: "Claimed",
        failed: "Claim failed",
        detail: rewardText(amount),
        // Rewards kept coming in until it was mined.
        settled: (logs) => rewardText(claimedIn(what, logs)),
        prepare: () => ({ call: claimCall(what) }),
      }),
    updateBoost: (boost: string) =>
      send({
        submitted: "Boost update submitted",
        confirmed: "Boost updated",
        failed: "Boost update failed",
        detail: boost,
        prepare: ({ account }) => ({ call: refreshCall(what, [account]) }),
      }),
    fund: (amount: bigint) =>
      send({
        submitted: "Rewards submitted",
        confirmed: "Rewards added",
        failed: "Adding rewards failed",
        detail: rewardText(amount),
        prepare: async ({ account, approve }) => {
          const approves = (await fundingAllowance(what, account)) < amount;
          if (approves) await approve({ token: AETHER.address as `0x${string}`, symbol: AETHER.symbol, spender: what.contract, amount });
          return { call: fundCall(what, amount), afterApproval: approves };
        },
      }),
  };
}
