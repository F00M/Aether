"use client";

import { useState } from "react";
import { useConnectModal } from "@rainbow-me/rainbowkit";
import { formatUnits, parseUnits } from "viem";
import { useAccount } from "wagmi";

import { useAusdTransaction, type AusdMode } from "@/components/ausd/ausd-transaction";
import { TxNotice } from "@/components/pools/tx-state";
import { AmountField } from "@/components/ui/amount-field";
import { DetailRow } from "@/components/ui/detail-row";
import { Segmented } from "@/components/ui/segmented";
import { TokenIcon } from "@/components/ui/token-icon";
import { formatAmount } from "@/lib/format";
import { AUSD, USDC, type AusdHoldings } from "@/swap/aetherUsd";

const MODES = [
  { value: "mint", label: "Mint" },
  { value: "redeem", label: "Redeem" },
] as const;

/** Turns USDC into aUSD and back, one for one. */
export function AusdForm({ holdings, paused }: { holdings: AusdHoldings | null; paused: boolean }) {
  const { address } = useAccount();
  const { openConnectModal } = useConnectModal();
  const { tx, busy, wrongNetwork, send, reset } = useAusdTransaction();
  const [mode, setMode] = useState<AusdMode>("mint");
  const [text, setText] = useState("");

  const minting = mode === "mint";
  const [pay, receive] = minting ? [USDC, AUSD] : [AUSD, USDC];
  const amount = parseUnits(text || "0", pay.decimals);
  const balance = holdings ? (minting ? holdings.usdc : holdings.ausd) : null;
  // Not while one is on its way: the balance can already be without what it took.
  const short = !busy && balance !== null && amount > balance;

  const type = (value: string) => {
    setText(value);
    reset();
  };
  const submit = async () => {
    if (!address) return openConnectModal?.();
    if (await send(mode, amount)) setText("");
  };

  const label = () => {
    if (!address) return "Connect wallet";
    if (wrongNetwork) return "Switch to Sepolia";
    if (paused) return "USDC is paused";
    if (amount === 0n) return "Enter an amount";
    if (short) return `Insufficient ${pay.symbol}`;
    return minting ? "Mint" : "Redeem";
  };
  const disabled = busy || (Boolean(address) && !wrongNetwork && (paused || amount === 0n || short || !holdings));

  return (
    <div className="space-y-4">
      <Segmented
        label="Mint or redeem"
        kind="tabs"
        value={mode}
        onChange={(value) => {
          setMode(value);
          type("");
        }}
        options={MODES.map((option) => ({ ...option, disabled: busy }))}
      />

      <AmountField
        label="You pay"
        token={pay}
        icon={<TokenIcon token={pay} size="sm" />}
        value={text}
        onChange={type}
        available={balance === null ? null : { label: "Balance", amount: balance }}
        disabled={busy}
      />

      <dl className="space-y-2 text-[13px]">
        <DetailRow label="You receive">
          <span className="flex items-center justify-end gap-1.5">
            <TokenIcon token={receive} size="xs" />
            {formatAmount(Number(formatUnits(amount, receive.decimals)))} {receive.symbol}
          </span>
        </DetailRow>
        <DetailRow label="Rate">
          1 {pay.symbol} = 1 {receive.symbol}
        </DetailRow>
      </dl>

      <div className="space-y-2.5">
        <TxNotice state={tx} />
        <button
          type="button"
          onClick={submit}
          disabled={disabled}
          className={`pressable h-[50px] w-full rounded-field text-[15px] font-medium ${disabled ? "cursor-not-allowed bg-inset-2 text-ink-3" : "bg-ink text-on-fill hover:bg-ink/88"}`}
        >
          {label()}
        </button>
      </div>
    </div>
  );
}
