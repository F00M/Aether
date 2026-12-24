"use client";

import { useState } from "react";
import Link from "next/link";
import { useConnectModal } from "@rainbow-me/rainbowkit";
import { parseUnits } from "viem";
import { useAccount } from "wagmi";

import { TxNotice } from "@/components/pools/tx-state";
import { rewardText, stakedText, useStakingTransaction } from "@/components/stake/stake-transaction";
import { AmountField } from "@/components/ui/amount-field";
import { DetailRow } from "@/components/ui/detail-row";
import { Segmented } from "@/components/ui/segmented";
import { DAY_SECONDS, type Staking } from "@/swap/aetherStaking";
import { AUSD } from "@/swap/aetherUsd";

type Mode = "stake" | "unstake";
const MODES = [
  { value: "stake", label: "Stake" },
  { value: "unstake", label: "Unstake" },
] as const;

/** Stakes aUSD or takes it out: the same amount field, and what it earns or gives back. */
export function StakeForm({ staking: latest }: { staking: Staking }) {
  const { address } = useAccount();
  const { openConnectModal } = useConnectModal();
  const { tx, busy, wrongNetwork, stake, unstake, reset } = useStakingTransaction();
  const [mode, setMode] = useState<Mode>("stake");
  const [text, setText] = useState("");

  // What the form went by when it was sent: once it is mined, the latest already has the amount in it.
  const [sent, setSent] = useState<Staking | null>(null);
  const { program, position } = sent ?? latest;

  const staking = mode === "stake";
  const amount = parseUnits(text || "0", AUSD.decimals);
  const available = position ? (staking ? position.balance : position.staked) : null;
  const short = available !== null && amount > available;
  const everything = !staking && position !== null && amount === position.staked && position.earned > 0n;

  const staked = position?.staked ?? 0n;
  const remaining = short ? staked : staked - amount;

  // What the whole stake would earn a day, with this amount in it and in everyone's total.
  const own = staked + amount;
  const total = program.totalStaked + amount;
  const daily = total > 0n ? (program.perSecond * DAY_SECONDS * own) / total : 0n;

  const type = (value: string) => {
    setText(value);
    reset();
  };
  const submit = async () => {
    if (!address) return openConnectModal?.();
    setSent(latest);
    if (await (staking ? stake(amount) : unstake(amount, everything))) setText("");
    setSent(null);
  };

  const label = () => {
    if (!address) return "Connect wallet";
    if (wrongNetwork) return "Switch to Sepolia";
    if (amount === 0n) return "Enter an amount";
    if (short) return staking ? `Insufficient ${AUSD.symbol}` : "More than you have staked";
    return staking ? "Stake" : "Unstake";
  };
  const disabled = busy || (Boolean(address) && !wrongNetwork && (amount === 0n || short || !position));

  return (
    <div className="space-y-4">
      <Segmented
        label="Stake or unstake"
        kind="tabs"
        value={mode}
        onChange={(value) => {
          setMode(value);
          type("");
        }}
        options={MODES.map((option) => ({ ...option, disabled: busy }))}
      />

      <AmountField
        label={staking ? "You stake" : "You unstake"}
        token={AUSD}
        value={text}
        onChange={type}
        available={available === null ? null : { label: staking ? "Balance" : "Staked", amount: available }}
        disabled={busy}
      />

      <dl className="space-y-2 text-[13px]">
        {staking ? (
          <DetailRow label="You earn">{rewardText(daily)} a day</DetailRow>
        ) : (
          <>
            <DetailRow label="You receive">
              {stakedText(amount)}
              {everything ? ` + ${rewardText(position.earned)}` : null}
            </DetailRow>
            <DetailRow label="Still staked">{stakedText(remaining)}</DetailRow>
          </>
        )}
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
        {staking && !busy && position?.balance === 0n ? (
          <p className="text-center text-[13px] text-ink-2">
            <Link href="/ausd" className="underline decoration-line-2 underline-offset-2 transition-colors hover:text-accent">
              Mint {AUSD.symbol} with USDC
            </Link>
          </p>
        ) : null}
      </div>
    </div>
  );
}
