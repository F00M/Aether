"use client";

import { useState, type ReactNode } from "react";
import { useConnectModal } from "@rainbow-me/rainbowkit";
import { formatUnits, parseUnits } from "viem";
import { useAccount } from "wagmi";

import { formatWhen, useLockTransaction } from "@/components/lock/lock-transaction";
import { TxNotice } from "@/components/pools/tx-state";
import { Segmented } from "@/components/ui/segmented";
import { TokenIcon } from "@/components/ui/token-icon";
import { sanitizeAmount } from "@/lib/amount-input";
import { formatAmount, formatFee } from "@/lib/format";
import { AETHER, discountFor, feeAfter, lockCall, requestUnlockCall, type LockPosition, type LockTerms } from "@/swap/aetherLock";

type Mode = "lock" | "unlock";
const MODES = [
  { value: "lock", label: "Lock" },
  { value: "unlock", label: "Unlock" },
] as const;

/** Locks AETHER, or asks for some of it back: the same amount field, and what it does to the swap fee. */
export function LockForm({ terms, lock, position, now }: { terms: LockTerms; lock: `0x${string}`; position: LockPosition | null; now: number }) {
  const { address } = useAccount();
  const { openConnectModal } = useConnectModal();
  const { tx, busy, wrongNetwork, send, reset } = useLockTransaction();
  const [mode, setMode] = useState<Mode>("lock");
  const [text, setText] = useState("");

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
  const days = Math.round(terms.unlockSeconds / 86_400);
  const ready = position ? position.unlocking > 0n && now >= position.availableAt * 1000 : false;

  const type = (value: string) => {
    setText(value);
    reset();
  };
  const submit = async () => {
    if (!address) return openConnectModal?.();
    const landed = await send(
      locking
        ? { to: lock, data: lockCall(amount), amount, approve: true, submitted: "Lock submitted", confirmed: "Locked", failed: "Lock failed" }
        : { to: lock, data: requestUnlockCall(amount), amount, submitted: "Unlock submitted", confirmed: "Unlock started", failed: "Unlock failed" },
    );
    if (landed) setText("");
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

      <div className="rounded-field border border-line bg-inset px-3.5 py-2.5 focus-within:border-accent/60">
        <div className="flex items-center justify-between gap-2 text-[13px] text-ink-2">
          <span>Amount</span>
          {available !== null ? (
            <button
              type="button"
              disabled={busy || available === 0n}
              onClick={() => type(formatUnits(available, AETHER.decimals))}
              // The padding is tap area only; the negative margin keeps the row's height.
              className="nums -my-2.5 min-w-0 truncate py-2.5 pl-3 transition-colors hover:text-accent disabled:hover:text-ink-2"
            >
              {locking ? "Balance" : "Locked"}: {count(available)}
            </button>
          ) : null}
        </div>
        <div className="mt-1 flex items-center gap-3">
          <input
            aria-label={`${AETHER.symbol} amount`}
            value={text}
            onChange={(event) => {
              const next = sanitizeAmount(event.target.value);
              if (next !== null) type(next);
            }}
            disabled={busy}
            placeholder="0.0"
            inputMode="decimal"
            autoComplete="off"
            className="amount-input min-w-0 flex-1 bg-transparent text-[22px] outline-none placeholder:text-ink-3 disabled:cursor-not-allowed"
          />
          <span className="flex shrink-0 items-center gap-1.5 text-[14px] font-medium">
            <TokenIcon token={AETHER} size="sm" />
            {AETHER.symbol}
          </span>
        </div>
      </div>

      <dl className="space-y-2 text-[13px]">
        <Row label="Swap fee">
          {amount > 0n && feeThen !== feeNow ? (
            <>
              <span className="text-ink-2">{formatFee(feeNow)} →</span> {formatFee(feeThen)}
            </>
          ) : (
            formatFee(feeNow)
          )}
        </Row>
        {locking ? (
          <Row label="Time to unlock">{days} days</Row>
        ) : (
          <Row label="Available">{amount > 0n && !short ? formatWhen(now + terms.unlockSeconds * 1000) : `${days} days after you unlock`}</Row>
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

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <dt className="shrink-0 text-ink-2">{label}</dt>
      <dd className="nums min-w-0 text-right text-ink">{children}</dd>
    </div>
  );
}
