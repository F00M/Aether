"use client";

import { useState } from "react";
import { useConnectModal } from "@rainbow-me/rainbowkit";
import { useQuery } from "@tanstack/react-query";
import { formatUnits, parseUnits } from "viem";
import { useAccount } from "wagmi";

import { shareText } from "@/components/lock/dividends-section";
import { useLockTransaction } from "@/components/lock/lock-transaction";
import { TxNotice } from "@/components/pools/tx-state";
import { AmountField } from "@/components/ui/amount-field";
import { DetailRow } from "@/components/ui/detail-row";
import { Segmented } from "@/components/ui/segmented";
import { TokenIcon } from "@/components/ui/token-icon";
import { formatAmount, formatFee, formatWhen } from "@/lib/format";
import { dividendsQuery } from "@/lib/queries";
import { AETHER, discountFor, feeAfter, lockCall, requestUnlockCall, type LockPosition, type LockTerms } from "@/swap/aetherLock";

type Mode = "lock" | "unlock";
const MODES = [
  { value: "lock", label: "Lock" },
  { value: "unlock", label: "Unlock" },
] as const;

/** Locks AETHER, or asks for some of it back: the same amount field, and what it does to the swap fee. */
export function LockForm({ terms, lock, position: latest, now }: { terms: LockTerms; lock: `0x${string}`; position: LockPosition | null; now: number }) {
  const { address } = useAccount();
  const { openConnectModal } = useConnectModal();
  const { tx, busy, wrongNetwork, send, reset } = useLockTransaction();
  const [mode, setMode] = useState<Mode>("lock");
  const [text, setText] = useState("");
  // What the form went by when it was sent: once it is mined, the latest already has the amount in it.
  const [sent, setSent] = useState<LockPosition | null>(null);
  const dividends = useQuery(dividendsQuery(address)).data;
  const position = sent ?? latest;

  const locking = mode === "lock";
  let amount = 0n;
  try {
    amount = text ? parseUnits(text, AETHER.decimals) : 0n;
  } catch {
    // More decimals than the token has: treated as no amount until it is corrected.
  }
  const available = position ? (locking ? position.balance : position.locked) : null;
  const short = available !== null && amount > available;
  const locked = position?.locked ?? 0n;
  const after = short ? locked : locking ? locked + amount : locked - amount;
  const feeNow = feeAfter(terms.feeBps, discountFor(terms.tiers, locked));
  const feeThen = feeAfter(terms.feeBps, discountFor(terms.tiers, after));
  // What everyone else has locked stays as it is.
  const others = dividends?.position ? dividends.totalLocked - dividends.position.locked : null;
  const shareNow = others === null ? null : shareText(locked, others + locked);
  const shareThen = others === null ? null : shareText(after, others + after);
  const days = Math.round(terms.unlockSeconds / 86_400);
  const ready = position ? position.unlocking > 0n && now >= position.availableAt * 1000 : false;

  const type = (value: string) => {
    setText(value);
    reset();
  };
  const submit = async () => {
    if (!address) return openConnectModal?.();
    setSent(latest);
    const landed = await send(
      locking
        ? { to: lock, data: lockCall(amount), amount, approve: true, submitted: "Lock submitted", confirmed: "Locked", failed: "Lock failed" }
        : { to: lock, data: requestUnlockCall(amount), amount, submitted: "Unlock submitted", confirmed: "Unlock started", failed: "Unlock failed" },
    );
    if (landed) setText("");
    setSent(null);
  };

  const label = () => {
    if (!address) return "Connect wallet";
    if (wrongNetwork) return "Switch to Sepolia";
    if (amount === 0n) return "Enter an amount";
    if (short) return locking ? `Insufficient ${AETHER.symbol}` : "More than you have locked";
    if (!locking) return "Unlock";
    return position && position.allowance < amount ? "Approve & lock" : "Lock";
  };
  const disabled = busy || (Boolean(address) && !wrongNetwork && (amount === 0n || short || !position));
  const count = (value: bigint) => formatAmount(Number(formatUnits(value, AETHER.decimals)));

  return (
    <div className="space-y-4">
      <Segmented
        label="Lock or unlock"
        kind="tabs"
        value={mode}
        onChange={(value) => {
          setMode(value);
          type("");
        }}
        options={MODES.map((option) => ({ ...option, disabled: busy }))}
      />

      <AmountField
        label="Amount"
        token={AETHER}
        icon={<TokenIcon token={AETHER} size="sm" />}
        value={text}
        onChange={type}
        available={available === null ? null : { label: locking ? "Balance" : "Locked", amount: available }}
        disabled={busy}
      />

      <dl className="space-y-2 text-[13px]">
        <DetailRow label="Swap fee">
          {amount > 0n && feeThen !== feeNow ? (
            <>
              <span className="text-ink-2">{formatFee(feeNow)} →</span> {formatFee(feeThen)}
            </>
          ) : (
            formatFee(feeNow)
          )}
        </DetailRow>
        {shareNow !== null ? (
          <DetailRow label="Dividend share">
            {amount > 0n && shareThen !== shareNow ? (
              <>
                <span className="text-ink-2">{shareNow} →</span> {shareThen}
              </>
            ) : (
              shareNow
            )}
          </DetailRow>
        ) : null}
        {locking ? (
          <DetailRow label="Time to unlock">{days} days</DetailRow>
        ) : (
          <DetailRow label="Available">{amount > 0n && !short ? formatWhen(now + terms.unlockSeconds * 1000) : `${days} days after you unlock`}</DetailRow>
        )}
      </dl>

      {!locking && position && position.locked > 0n && position.unlocking > 0n ? (
        <p className="rounded-field border border-warn/25 bg-warn/8 px-3 py-2 text-[13px] leading-relaxed text-warn">
          {ready
            ? `The ${count(position.unlocking)} ${AETHER.symbol} ready to withdraw is paid out in the same transaction.`
            : `This joins the ${count(position.unlocking)} ${AETHER.symbol} already unlocking and restarts its ${days} days.`}
        </p>
      ) : null}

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
