import { useState } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { Log } from "viem";
import { useAccount, usePublicClient, useSignTypedData, useSwitchChain } from "wagmi";

import { describeError, isUserRejection, type TxState } from "@/components/pools/tx-state";
import { useApproval } from "@/components/pools/use-approval";
import { notify } from "@/components/ui/toaster";
import { useSendTransaction } from "@/hooks/useSendTransaction";
import { gasToSend } from "@/lib/gas";
import { deadlineIn } from "@/swap/liquidity";
import { checkPermit, permitFor, permitTypedData, type PermitTerms, type PermitWithDeadline } from "@/swap/permit";

const SEPOLIA_ID = 11155111;
const DEADLINE_SECONDS = 1200;

type Call = { to: `0x${string}`; data: `0x${string}` };
/** The transaction to send, and whether an approval was needed just before it. */
type Prepared = { call: Call; afterApproval?: boolean };
/** Lets the token of `terms` be taken, for exactly `amount`. */
type Allow = (terms: PermitTerms, amount: bigint) => Promise<{ permit: PermitWithDeadline | null; approved: boolean }>;
/** The same with an approval, for a call that takes no signed permit. */
type Approve = ReturnType<typeof useApproval>;

export type Transaction = {
  submitted: string;
  confirmed: string;
  failed: string;
  /** What it is about, e.g. "100 aUSD". */
  detail: string;
  /** The same once it has landed, where only the receipt tells the exact amount. */
  settled?: (logs: Log[]) => string;
  prepare: (wallet: { account: `0x${string}`; allow: Allow; approve: Approve }) => Prepared | Promise<Prepared>;
};

/**
 * Sends a transaction of one contract call and keeps the form's word on where it is. `refresh` reads
 * again what it can have changed. `send` resolves to whether it landed.
 */
export function useTransaction(refresh: (queryClient: QueryClient) => void) {
  const { address, chain } = useAccount();
  const publicClient = usePublicClient();
  const queryClient = useQueryClient();
  const { switchChainAsync } = useSwitchChain();
  const { sendTransactionAsync } = useSendTransaction();
  const { signTypedDataAsync } = useSignTypedData();
  const [tx, setTx] = useState<TxState>({ kind: "idle" });
  const approve = useApproval(setTx);
  const wrongNetwork = Boolean(address) && chain?.id !== SEPOLIA_ID;
  const busy = tx.kind === "working";

  // A signature allows the token to be taken, for free and in the transaction that takes it. Where
  // one cannot be given (a contract wallet, for one) it takes an approval.
  const allowFrom =
    (account: `0x${string}`): Allow =>
    async ({ token, symbol, spender, domain }, amount) => {
      const deadline = deadlineIn(DEADLINE_SECONDS);
      const asked = await permitFor({ token, owner: account, spender, value: amount, deadline });
      if (!asked) return { permit: null, approved: false };
      setTx({ kind: "working", label: `Sign the ${symbol} permission in your wallet…` });
      const signature = await signTypedDataAsync(permitTypedData(domain, asked)).catch((error) => {
        if (isUserRejection(error)) throw error;
        return null;
      });
      const signed = signature ? await checkPermit(asked, signature) : null;
      if (!signed) await approve({ token, symbol, spender, amount });
      return { permit: signed && { ...signed, deadline }, approved: !signed };
    };

  const send = async ({ submitted, confirmed, failed, detail, settled, prepare }: Transaction): Promise<boolean> => {
    if (!address || !publicClient || busy) return false;
    try {
      if (wrongNetwork) {
        setTx({ kind: "working", label: "Switch to Sepolia in your wallet…" });
        await switchChainAsync({ chainId: SEPOLIA_ID });
        setTx({ kind: "idle" });
        return false;
      }
      setTx({ kind: "working", label: "Checking…" });
      const { call, afterApproval } = await prepare({ account: address, allow: allowFrom(address), approve });
      setTx({ kind: "working", label: "Checking…" });
      const gas = await gasToSend(publicClient, { account: address, ...call }, { afterApproval, refusal: "This would fail right now. Try again in a few seconds." });
      setTx({ kind: "working", label: "Confirm in your wallet…" });
      const hash = await sendTransactionAsync({ ...call, gas });
      setTx({ kind: "working", label: "Waiting for confirmation…" });
      notify({ id: hash, hash, status: "pending", title: submitted, detail });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      const landed = receipt.status === "success";
      notify({ id: hash, hash, status: landed ? "success" : "error", title: landed ? confirmed : failed, detail: landed && settled ? settled(receipt.logs) : detail });
      if (!landed) throw new Error("The transaction reverted on-chain");
      setTx({ kind: "idle" });
      refresh(queryClient);
      return true;
    } catch (error) {
      refresh(queryClient);
      setTx({ kind: "error", message: describeError(error, "The transaction could not be sent.") });
      return false;
    }
  };

  return { tx, busy, wrongNetwork, send, reset: () => setTx((current) => (current.kind === "error" ? { kind: "idle" } : current)) };
}
