"use client";

import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAccount } from "wagmi";

import { LockForm } from "@/components/lock/lock-form";
import { formatWhen, useLockTransaction } from "@/components/lock/lock-transaction";
import { card, outlineButton } from "@/components/pools/pool-parts";
import { TxNotice } from "@/components/pools/tx-state";
import { formatAmount, formatFee } from "@/lib/format";
import { lockPositionQuery, lockTermsQuery } from "@/lib/queries";
import { AETHER, cancelUnlockCall, discountFor, feeAfter, withdrawCall, type LockPosition, type LockTerms } from "@/swap/aetherLock";
import { formatUnits } from "viem";

const REFRESH_MS = 30_000;

/** Whole tokens read in full: a tier is "1,000,000", not "1.00M". */
const formatLocked = (amount: bigint) => formatAmount(Number(formatUnits(amount, AETHER.decimals)));

/** The clock, for telling a wait that is over from one that is not. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

export function LockView() {
  const { address } = useAccount();
  const terms = useQuery({ ...lockTermsQuery(), staleTime: 60_000 });
  const lock = terms.data?.lock;
  const position = useQuery({ ...lockPositionQuery(lock, address), enabled: Boolean(lock && address), refetchInterval: REFRESH_MS });
  const now = useNow();

  if (terms.isPending) return <LoadingState />;
  if (!terms.data) {
    return (
      <section className={`${card} px-5 py-12 text-center`}>
        <p className="text-[14px] text-ink-2">The lock could not be read from the RPC.</p>
        <button type="button" onClick={() => terms.refetch()} className={`${outlineButton} mt-4`}>
          Try again
        </button>
      </section>
    );
  }
  if (!lock) {
    return (
      <section className={`${card} px-5 py-12 text-center`}>
        <p className="text-[14px] text-ink-2">Locking is not available right now. Swaps pay the full {formatFee(terms.data.feeBps)} fee.</p>
      </section>
    );
  }

  const held = position.data ?? null;
  return (
    <div className="animate-rise grid grid-cols-1 items-start gap-4 sm:gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,440px)] lg:grid-rows-[auto_1fr]">
      <section className={`${card} min-w-0 p-4 sm:p-5 lg:col-start-2 lg:row-span-2 lg:row-start-1`}>
        <LockForm key={address ?? "none"} terms={terms.data} lock={lock} position={held} now={now} />
      </section>
      <PositionSection terms={terms.data} lock={lock} position={held} failed={position.isError && !held} onRetry={() => position.refetch()} now={now} />
      <TiersSection terms={terms.data} position={held} />
    </div>
  );
}

function PositionSection({
  terms,
  lock,
  position,
  failed,
  onRetry,
  now,
}: {
  terms: LockTerms;
  lock: `0x${string}`;
  position: LockPosition | null;
  failed: boolean;
  onRetry: () => void;
  now: number;
}) {
  const { address } = useAccount();
  const { tx, busy, wrongNetwork, send } = useLockTransaction();
  const discount = position ? discountFor(terms.tiers, position.locked) : 0;
  const loading = Boolean(address) && !position && !failed;
  const pulse = <span className="skeleton inline-block h-6 w-24 rounded align-middle" aria-label="Loading" />;
  const ready = position ? now >= position.availableAt * 1000 : false;

  return (
    <section className={`${card} min-w-0 p-4 sm:p-5 lg:col-start-1 lg:row-start-1`}>
      <h2 className="text-[15px] font-semibold tracking-tight">Your lock</h2>
      {failed ? (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
          <p className="text-[13px] text-ink-2">Your lock could not be read from the RPC.</p>
          <button type="button" onClick={onRetry} className={outlineButton}>
            Try again
          </button>
        </div>
      ) : (
        <dl className="mt-3 grid grid-cols-2 gap-4">
          <div className="min-w-0">
            <dt className="text-[13px] text-ink-2">Locked</dt>
            <dd className="mt-0.5 truncate text-[22px] font-semibold tracking-[-0.02em] text-ink sm:text-[26px]">
              {loading ? pulse : position ? formatLocked(position.locked) : "—"}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-[13px] text-ink-2">Swap fee</dt>
            <dd className="mt-0.5 flex flex-wrap items-baseline gap-x-2 text-[22px] font-semibold tracking-[-0.02em] text-ink sm:text-[26px]">
              {loading ? pulse : formatFee(feeAfter(terms.feeBps, discount))}
              {discount ? <span className="text-[13px] font-medium tracking-normal text-accent">{discount / 100}% off</span> : null}
            </dd>
          </div>
        </dl>
      )}

      {position && position.unlocking > 0n ? (
        <div className="mt-4 rounded-field border border-line bg-inset px-3.5 py-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="nums text-[15px] text-ink">
                {formatLocked(position.unlocking)} {AETHER.symbol} {ready ? "ready to withdraw" : "unlocking"}
              </p>
              {ready ? null : <p className="nums mt-0.5 text-[13px] text-ink-2">Available {formatWhen(position.availableAt * 1000)}</p>}
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => send({ to: lock, data: cancelUnlockCall(), amount: position.unlocking, submitted: "Lock submitted", confirmed: "Locked again", failed: "Lock failed" })}
                className={`${outlineButton} disabled:cursor-not-allowed disabled:text-ink-3`}
              >
                {ready ? "Lock again" : "Keep locked"}
              </button>
              {ready ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => send({ to: lock, data: withdrawCall(), amount: position.unlocking, submitted: "Withdrawal submitted", confirmed: "Withdrawn", failed: "Withdrawal failed" })}
                  className="pressable h-9 rounded-xl bg-ink px-3.5 text-[13px] font-medium text-on-fill hover:bg-ink/88 disabled:cursor-not-allowed disabled:bg-inset-2 disabled:text-ink-3"
                >
                  {wrongNetwork ? "Switch to Sepolia" : "Withdraw"}
                </button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
      {tx.kind === "idle" ? null : (
        <div className="mt-3">
          <TxNotice state={tx} />
        </div>
      )}
    </section>
  );
}

function TiersSection({ terms, position }: { terms: LockTerms; position: LockPosition | null }) {
  const rows = [{ minLocked: 0n, discountBps: 0 }, ...terms.tiers];
  const current = position ? discountFor(terms.tiers, position.locked) : null;
  return (
    <section className={`${card} min-w-0 px-4 pb-3 pt-3.5 sm:px-5 lg:col-start-1 lg:row-start-2`}>
      <h2 className="text-[15px] font-semibold tracking-tight">Swap fee by amount locked</h2>
      <table className="mt-3 w-full text-[13px]">
        <thead className="text-left text-[12px] font-medium text-ink-2">
          <tr>
            <th scope="col" className="pb-1.5 font-medium">
              Locked
            </th>
            <th scope="col" className="pb-1.5 pl-4 text-right font-medium">
              Discount
            </th>
            <th scope="col" className="pb-1.5 pl-4 text-right font-medium">
              Swap fee
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((tier) => {
            const mine = current === tier.discountBps;
            return (
              <tr key={tier.discountBps} aria-current={mine ? "true" : undefined} className="border-t border-line">
                <th scope="row" className={`nums py-2.5 text-left text-[14px] ${mine ? "font-semibold text-ink" : "font-normal text-ink"}`}>
                  {tier.minLocked ? formatLocked(tier.minLocked) : "0"} {AETHER.symbol}
                  {mine ? <span className="ml-2 rounded-md bg-accent-wash px-1.5 py-0.5 text-[12px] font-medium text-accent">You</span> : null}
                </th>
                <td className="nums py-2.5 pl-4 text-right text-ink-2">{tier.discountBps ? `${tier.discountBps / 100}%` : "—"}</td>
                <td className="nums py-2.5 pl-4 text-right text-[14px] text-ink">{formatFee(feeAfter(terms.feeBps, tier.discountBps))}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="mt-2 pb-1 text-[13px] leading-relaxed text-ink-2">The discount applies to swaps through Aether. LI.FI routes keep their own fee.</p>
    </section>
  );
}

function LoadingState() {
  return (
    <div className="grid grid-cols-1 gap-4 sm:gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,440px)]" aria-label="Loading">
      <div className="space-y-4 sm:space-y-5">
        <div className={`${card} skeleton h-[118px]`} />
        <div className={`${card} skeleton h-[250px]`} />
      </div>
      <div className={`${card} skeleton h-[290px]`} />
    </div>
  );
}
