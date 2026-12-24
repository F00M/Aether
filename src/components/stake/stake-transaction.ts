import { formatUnits } from "viem";

import { useTransaction } from "@/components/pools/use-transaction";
import { formatAmount } from "@/lib/format";
import { refreshAfterStaking } from "@/lib/queries";
import { AETHER } from "@/swap/aetherLock";
import { AUSD_TERMS, claimCall, claimedIn, exitCall, stakeCall, unstakeCall } from "@/swap/aetherStaking";
import { AUSD } from "@/swap/aetherUsd";

export const stakedText = (amount: bigint) => `${formatAmount(Number(formatUnits(amount, AUSD.decimals)))} ${AUSD.symbol}`;
export const rewardText = (amount: bigint) => `${formatAmount(Number(formatUnits(amount, AETHER.decimals)))} ${AETHER.symbol}`;

/** Stakes aUSD, takes it out again, or claims the AETHER it has earned. */
export function useStakingTransaction() {
  const { send, ...rest } = useTransaction(refreshAfterStaking);
  return {
    ...rest,
    stake: (amount: bigint) =>
      send({
        submitted: "Stake submitted",
        confirmed: "Staked",
        failed: "Stake failed",
        detail: stakedText(amount),
        prepare: async ({ allow }) => {
          const { permit, approved } = await allow(AUSD_TERMS, amount);
          return { call: stakeCall(amount, permit), afterApproval: approved };
        },
      }),
    /** `everything` takes the rewards out along with the whole stake. */
    unstake: (amount: bigint, everything: boolean) =>
      send({
        submitted: "Unstake submitted",
        confirmed: "Unstaked",
        failed: "Unstake failed",
        detail: stakedText(amount),
        settled: everything ? (logs) => `${stakedText(amount)} + ${rewardText(claimedIn(logs))}` : undefined,
        prepare: () => ({ call: everything ? exitCall() : unstakeCall(amount) }),
      }),
    claim: (amount: bigint) =>
      send({
        submitted: "Claim submitted",
        confirmed: "Claimed",
        failed: "Claim failed",
        detail: rewardText(amount),
        // Rewards kept coming in until it was mined.
        settled: (logs) => rewardText(claimedIn(logs)),
        prepare: () => ({ call: claimCall() }),
      }),
  };
}
