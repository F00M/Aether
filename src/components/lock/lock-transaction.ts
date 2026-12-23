import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { erc20Abi, formatUnits } from "viem";
import { useAccount, usePublicClient, useSendTransaction, useSwitchChain, useWriteContract } from "wagmi";

import { describeError, type TxState } from "@/components/pools/tx-state";
import { notify } from "@/components/ui/toaster";
import { formatAmount } from "@/lib/format";
import { gasToSend } from "@/lib/gas";
import { refreshAfterLock } from "@/lib/queries";
import { AETHER } from "@/swap/aetherLock";

const SEPOLIA_ID = 11155111;

export const formatWhen = (ms: number) => new Date(ms).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

type LockStep = {
  to: `0x${string}`;
  data: `0x${string}`;
  amount: bigint;
  /** Set when the lock has to pull the tokens in first. */
  approve?: boolean;
  submitted: string;
  confirmed: string;
  failed: string;
};

/** Sends one lock transaction and keeps the page's word on where it is. Resolves to whether it landed. */
export function useLockTransaction() {
  const { address, chain } = useAccount();
  const publicClient = usePublicClient();
  const queryClient = useQueryClient();
  const { switchChainAsync } = useSwitchChain();
  const { sendTransactionAsync } = useSendTransaction();
  const { writeContractAsync } = useWriteContract();
  const [tx, setTx] = useState<TxState>({ kind: "idle" });
  const wrongNetwork = Boolean(address) && chain?.id !== SEPOLIA_ID;
  const busy = tx.kind === "working";

  const send = async ({ to, data, amount, approve = false, submitted, confirmed, failed }: LockStep): Promise<boolean> => {
    if (!address || !publicClient || busy) return false;
    const detail = `${formatAmount(Number(formatUnits(amount, AETHER.decimals)))} ${AETHER.symbol}`;
    const token = { address: AETHER.address as `0x${string}`, abi: erc20Abi } as const;
    try {
      if (wrongNetwork) {
        setTx({ kind: "working", label: "Switch to Sepolia in your wallet…" });
        await switchChainAsync({ chainId: SEPOLIA_ID });
        setTx({ kind: "idle" });
        return false;
      }
      setTx({ kind: "working", label: "Checking…" });
      let afterApproval = false;
      if (approve) {
        // Asked of the chain, not of the last read: an approval from an attempt that was then called
        // off still stands, and must not be paid for twice.
        const granted = await publicClient.readContract({ ...token, functionName: "allowance", args: [address, to] });
        if (granted < amount) {
          setTx({ kind: "working", label: `Approve ${AETHER.symbol} in your wallet…` });
          const hash = await writeContractAsync({ ...token, functionName: "approve", args: [to, amount] });
          setTx({ kind: "working", label: "Waiting for the approval to confirm…" });
          notify({ id: hash, hash, status: "pending", title: "Approval submitted", detail: AETHER.symbol });
          const receipt = await publicClient.waitForTransactionReceipt({ hash });
          const approved = receipt.status === "success";
          notify({ id: hash, hash, status: approved ? "success" : "error", title: approved ? "Approval confirmed" : "Approval failed" });
          if (!approved) throw new Error("The approval reverted on-chain");
          afterApproval = true;
          setTx({ kind: "working", label: "Checking…" });
        }
      }
      const gas = await gasToSend(publicClient, { account: address, to, data }, { afterApproval, refusal: "This would fail right now. Try again in a few seconds." });
      setTx({ kind: "working", label: "Confirm in your wallet…" });
      const hash = await sendTransactionAsync({ to, data, gas });
      setTx({ kind: "working", label: "Waiting for confirmation…" });
      notify({ id: hash, hash, status: "pending", title: submitted, detail });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      const landed = receipt.status === "success";
      notify({ id: hash, hash, status: landed ? "success" : "error", title: landed ? confirmed : failed, detail });
      if (!landed) throw new Error("The transaction reverted on-chain");
      setTx({ kind: "idle" });
      refreshAfterLock(queryClient);
      return true;
    } catch (error) {
      refreshAfterLock(queryClient);
      setTx({ kind: "error", message: describeError(error, "The transaction could not be sent.") });
      return false;
    }
  };

  return { tx, busy, wrongNetwork, send, reset: () => setTx((current) => (current.kind === "error" ? { kind: "idle" } : current)) };
}
