import { formatUnits } from "viem";

import { useTransaction } from "@/components/pools/use-transaction";
import { formatAmount } from "@/lib/format";
import { refreshAfterDividends } from "@/lib/queries";
import { claimDividendsCall, dividendsClaimedIn } from "@/swap/aetherDividends";
import { AUSD } from "@/swap/aetherUsd";

export const paidText = (amount: bigint) => `${formatAmount(Number(formatUnits(amount, AUSD.decimals)))} ${AUSD.symbol}`;

/** Claims the dividends of the wallet's locked AETHER. */
export function useDividendsTransaction() {
  const { send, ...rest } = useTransaction(refreshAfterDividends);
  return {
    ...rest,
    claim: (amount: bigint) =>
      send({
        submitted: "Claim submitted",
        confirmed: "Claimed",
        failed: "Claim failed",
        detail: paidText(amount),
        // More may have been paid in before it was mined.
        settled: (logs) => paidText(dividendsClaimedIn(logs)),
        prepare: () => ({ call: claimDividendsCall() }),
      }),
  };
}
