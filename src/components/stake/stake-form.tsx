"use client";

import { useState } from "react";
import Link from "next/link";
import { useConnectModal } from "@rainbow-me/rainbowkit";
import { parseUnits } from "viem";
import { useAccount } from "wagmi";

import { TxNotice } from "@/components/pools/tx-state";
import { StakeIcon } from "@/components/stake/stake-icon";
import { LockHint } from "@/components/stake/lock-hint";
import { amountText, boostText, rewardText, useStakingTransaction } from "@/components/stake/stake-transaction";
import { AmountField } from "@/components/ui/amount-field";
import { DetailRow } from "@/components/ui/detail-row";
import { Segmented } from "@/components/ui/segmented";
import { boostOf, DAY_SECONDS, madeOf, weightWith, type Stakeable, type Staking } from "@/swap/aetherStaking";

type Mode = "stake" | "unstake";
const MODES = [
  { value: "stake", label: "Stake" },
  { value: "unstake", label: "Unstake" },
] as const;

/** Stakes or takes the stake out: the same amount field, and what it earns or gives back. */
export function StakeForm({ what, staking: latest }: { what: Stakeable; staking: Staking }) {
  const { address } = useAccount();
  const { openConnectModal } = useConnectModal();
  const { tx, busy, wrongNetwork, stake, unstake, reset } = useStakingTransaction(what);
  const [mode, setMode] = useState<Mode>("stake");
  const [text, setText] = useState("");

  // What the form went by when it was sent: once it is mined, the latest already has the amount in it.
  const [sent, setSent] = useState<Staking | null>(null);
  const { program, position } = sent ?? latest;
  const stakedText = (value: bigint) => amountText(what.token, value);

  const staking = mode === "stake";
  const amount = parseUnits(text || "0", what.token.decimals);
  const available = position ? (staking ? position.balance : position.staked) : null;
  const short = available !== null && amount > available;
  const everything = !staking && position !== null && amount === position.staked && position.earned > 0n;

  const staked = position?.staked ?? 0n;
  const remaining = short ? staked : staked - amount;

  // What the whole stake would earn a day, with this amount in it and in everyone's total. Staking counts
  // the locked AETHER anew.
  const locked = position?.locked ?? 0n;
  const own = weightWith(program, staked + amount, locked);
  const total = program.totalWeight - (position?.weight.counted ?? 0n) + own;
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

  /** Where to get some of what is staked. */
  const source = what.id === "lp" ? { href: `/pools/${what.token.address}`, text: "Add liquidity to get LP tokens" } : { href: "/ausd", text: `Mint ${what.token.symbol} with USDC` };

  const label = () => {
    if (!address) return "Connect wallet";
    if (wrongNetwork) return "Switch to Sepolia";
    if (amount === 0n) return "Enter an amount";
    if (short) return staking ? `Insufficient ${what.token.symbol}` : "More than you have staked";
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
        token={what.token}
        icon={<StakeIcon what={what} size="sm" />}
        value={text}
        onChange={type}
        available={available === null ? null : { label: staking ? "Balance" : "Staked", amount: available }}
        disabled={busy}
      />

      <dl className="space-y-2 text-[13px]">
        {what.made.length > 1 ? (
          <DetailRow label="Worth">
            {madeOf(what, latest, amount)
              .map((part) => amountText(part.token, part.amount))
              .join(" + ")}
          </DetailRow>
        ) : null}
        {staking ? (
          <>
            {what.boosts ? <DetailRow label="Boost">{own > 0n ? boostText(boostOf(staked + amount, own)) : "—"}</DetailRow> : null}
            <DetailRow label="You earn">{rewardText(daily)} a day</DetailRow>
          </>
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

      {staking && what.boosts && position && !short && (amount > 0n || staked === 0n) ? <LockHint program={program} staked={staked + amount} locked={locked} /> : null}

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
            <Link href={source.href} className="underline decoration-line-2 underline-offset-2 transition-colors hover:text-accent">
              {source.text}
            </Link>
          </p>
        ) : null}
      </div>
    </div>
  );
}
