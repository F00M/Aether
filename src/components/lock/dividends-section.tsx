"use client";

import { useQuery } from "@tanstack/react-query";
import { formatUnits } from "viem";
import { useAccount } from "wagmi";

import { paidText, useDividendsTransaction } from "@/components/lock/dividends-transaction";
import { accentButton, card, outlineButton } from "@/components/pools/pool-parts";
import { TxNotice } from "@/components/pools/tx-state";
import { ContractLink, FactRow, Figure } from "@/components/ui/detail-row";
import { formatAmount, formatPercent, formatWhen, shortenAddress } from "@/lib/format";
import { dividendsQuery } from "@/lib/queries";
import { DIVIDENDS_ADDRESS, dividendShare } from "@/swap/aetherDividends";
import { AETHER } from "@/swap/aetherLock";
import { AUSD } from "@/swap/aetherUsd";

const REFRESH_MS = 30_000;
const PERIODS: Record<number, string> = { 3_600: "hour", 86_400: "day", 604_800: "week" };

/** 4.76%, and never 0.00% for a share that is not nothing. */
export const shareText = (share: bigint, total: bigint) => {
  const percent = dividendShare(share, total);
  if (percent === 0) return share > 0n ? "<0.01%" : "0%";
  return percent < 0.01 ? "<0.01%" : formatPercent(percent);
};

/** The part of the swap fees that goes to those who lock, and claiming it. Not there while it is not deployed. */
export function DividendsSection() {
  const { address } = useAccount();
  const { data, isPending, refetch } = useQuery({
    ...dividendsQuery(address),
    refetchInterval: REFRESH_MS,
    // Another wallet changes only the position: the rest stays on screen while that is read.
    placeholderData: (previous) => previous && { ...previous, position: null },
  });
  const { tx, busy, wrongNetwork, claim } = useDividendsTransaction();
  const frame = `${card} min-w-0 px-4 pb-3 pt-3.5 sm:px-5 lg:col-start-1 lg:row-start-2`;

  if (isPending) return <div className={`${card} skeleton h-[311px] lg:col-start-1 lg:row-start-2`} aria-label="Loading" />;
  if (data === null) return null;
  if (!data) {
    return (
      <section className={frame}>
        <h2 className="text-[15px] font-semibold tracking-tight">Dividends</h2>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-3 pb-1">
          <p className="text-[13px] text-ink-2">Dividends could not be read from the RPC.</p>
          <button type="button" onClick={() => refetch()} className={outlineButton}>
            Try again
          </button>
        </div>
      </section>
    );
  }

  const { last, period, totalLocked, position } = data;
  const figure = (value: string | undefined) => {
    if (address && !position) return <span className="skeleton inline-block h-6 w-24 rounded align-middle" aria-label="Loading" />;
    return value ?? "—";
  };

  return (
    <section className={frame}>
      <h2 className="text-[15px] font-semibold tracking-tight">Dividends</h2>
      {/* Two equal columns, until an amount is too long for its half of a phone: then one above the other. */}
      <dl className="mt-3 flex flex-wrap gap-4 *:min-w-fit *:grow *:basis-[40%]">
        <Figure label="Claimable">{figure(position ? paidText(position.claimable) : undefined)}</Figure>
        <Figure label="Your share">{figure(position ? shareText(position.locked, totalLocked) : undefined)}</Figure>
      </dl>
      {position && (position.claimable > 0n || busy) ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => claim(position.claimable)}
          className={`${accentButton} mt-4 disabled:cursor-not-allowed disabled:bg-inset-2 disabled:text-ink-3`}
        >
          {wrongNetwork ? "Switch to Sepolia" : `Claim ${AUSD.symbol}`}
        </button>
      ) : null}
      {tx.kind === "idle" ? null : (
        <div className="mt-3">
          <TxNotice state={tx} />
        </div>
      )}
      <dl className="mt-3 divide-y divide-line border-t border-line text-[13px]">
        <FactRow label="Last paid">{last ? `${paidText(last.amount)} · ${formatWhen(last.start * 1000)}` : "Nothing yet"}</FactRow>
        <FactRow label="Total locked">
          {formatAmount(Number(formatUnits(totalLocked, AETHER.decimals)))} {AETHER.symbol}
        </FactRow>
        <FactRow label="Contract">
          <ContractLink address={DIVIDENDS_ADDRESS}>{shortenAddress(DIVIDENDS_ADDRESS)}</ContractLink>
        </FactRow>
      </dl>
      <p className="border-t border-line pb-1 pt-2.5 text-[13px] leading-relaxed text-ink-2">
        Half of every swap fee, paid over a day in {AUSD.symbol} and shared by what is locked each {PERIODS[period] ?? "period"}.
      </p>
    </section>
  );
}
