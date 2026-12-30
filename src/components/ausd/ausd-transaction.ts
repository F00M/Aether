import { formatUnits } from "viem";

import { useTransaction, type Transaction } from "@/components/pools/use-transaction";
import { formatAmount } from "@/lib/format";
import { refreshAfterAusd } from "@/lib/queries";
import { AUSD, USDC_TERMS, buildAusdMintCall, buildAusdRedeemCall, loadAusdReserve } from "@/swap/aetherUsd";

export type AusdMode = "mint" | "redeem";

const WORDS = {
  mint: { submitted: "Mint submitted", confirmed: "Minted", failed: "Mint failed" },
  redeem: { submitted: "Redeem submitted", confirmed: "Redeemed", failed: "Redeem failed" },
} as const;

/** What the notices say about a transaction. */
type Notice = Pick<Transaction, "submitted" | "confirmed" | "failed" | "detail">;

/** Mints or redeems aUSD. The notices call it that unless `notice` names it otherwise. */
export function useAusdTransaction() {
  const { send, ...rest } = useTransaction(refreshAfterAusd);
  return {
    ...rest,
    send: (mode: AusdMode, amount: bigint, notice?: Notice) =>
      send({
        ...WORDS[mode],
        detail: `${formatAmount(Number(formatUnits(amount, AUSD.decimals)))} ${AUSD.symbol}`,
        ...notice,
        prepare: async ({ account, allow }) => {
          const reserve = await loadAusdReserve().catch(() => null);
          if (reserve?.paused) throw new Error("USDC is paused by its issuer. aUSD cannot be minted or redeemed until that ends.");
          if (mode === "redeem") return { call: buildAusdRedeemCall(account, amount) };
          const { permit, approved } = await allow(USDC_TERMS, amount);
          return { call: buildAusdMintCall(account, amount, permit), afterApproval: approved };
        },
      }),
  };
}
