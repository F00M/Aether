import { erc20Abi } from "viem";
import { usePublicClient, useWriteContract } from "wagmi";

import type { TxState } from "@/components/pools/tx-state";
import { notify } from "@/components/ui/toaster";

/**
 * Approves a token for exactly what one transaction can take, so that no standing allowance is left
 * behind, and waits for it to confirm. Each step is reported to the form that asked.
 */
export function useApproval(report: (state: TxState) => void) {
  const publicClient = usePublicClient();
  const { writeContractAsync } = useWriteContract();

  return async ({ token, symbol, spender, amount }: { token: `0x${string}`; symbol: string; spender: `0x${string}`; amount: bigint }) => {
    if (!publicClient) return;
    report({ kind: "working", label: `Approve ${symbol} in your wallet…` });
    const hash = await writeContractAsync({ address: token, abi: erc20Abi, functionName: "approve", args: [spender, amount] });
    report({ kind: "working", label: `Waiting for the ${symbol} approval to confirm…` });
    notify({ id: hash, hash, status: "pending", title: "Approval submitted", detail: symbol });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    const confirmed = receipt.status === "success";
    notify({ id: hash, hash, status: confirmed ? "success" : "error", title: confirmed ? "Approval confirmed" : "Approval failed" });
    if (!confirmed) throw new Error(`The ${symbol} approval reverted`);
  };
}
