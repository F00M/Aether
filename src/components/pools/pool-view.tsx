"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { useAccount } from "wagmi";

import { AddLiquidityForm } from "@/components/pools/add-liquidity-form";
import { currentPrice, feeLabel, formatPriceValue, formatTokenAmount, hasPrice, orientationOf, versionLabel } from "@/components/pools/pool-format";
import { MissingNote, Notice, PairIcons, PositionCard, TokenName, card, outlineButton, positionKey, stagger } from "@/components/pools/pool-parts";
import { CHART_RANGES, bucketize, summarize, tvlOf, unitOf, type ChartRangeId } from "@/components/pools/pool-stats";
import { PriceChart } from "@/components/pools/price-chart";
import { RemoveLiquidityModal } from "@/components/pools/remove-liquidity-modal";
import { usePositions } from "@/components/pools/use-positions";
import { useUsdcPrices } from "@/components/pools/use-usdc-prices";
import { pageTitle } from "@/components/page";
import { PoolStakeLink } from "@/components/stake/pool-stake-link";
import { Segmented } from "@/components/ui/segmented";
import { compact, formatFigure, formatUsdc, shortenAddress } from "@/lib/format";
import { poolHistoryQuery, poolQuery } from "@/lib/queries";
import type { Pool, Position } from "@/swap/liquidity";
import { loadLiquidityProfile } from "@/swap/poolData";

const EXPLORER = "https://sepolia.etherscan.io";
const POOL_REFRESH_MS = 30_000;
const PROFILE_REFRESH_MS = 60_000;
// Thirty days of events is the heaviest read on the page; the 24h figures don't need it by the second.
const HISTORY_REFRESH_MS = 5 * 60_000;

type Dialog = { kind: "remove" | "collect"; position: Position } | null;

// The answers a retry would not change, in the words of the page.
const REFUSALS: Record<string, string> = {
  // V2 is asked last, after V3 (see poolQuery).
  "Not a Uniswap V2 pool": "There is no Uniswap V2 or V3 pool at this address.",
  "Not a Uniswap V4 pool": "There is no Uniswap V4 pool with this id.",
  "This pool uses a hook": "This Uniswap V4 pool runs a hook, its own code on every deposit and withdrawal. Only pools without one are supported here.",
};

export function PoolView({ id }: { id: `0x${string}` }) {
  const pool = useQuery({ ...poolQuery(id), refetchInterval: POOL_REFRESH_MS, retry: (failures, error) => failures < 1 && !(error.message in REFUSALS) });

  if (pool.isPending) return <PoolSkeleton />;
  if (!pool.data) {
    return (
      <Notice
        text={REFUSALS[pool.error?.message ?? ""] ?? "The pool could not be loaded from the RPC."}
        action={
          <Link href="/pools" className={`${outlineButton} inline-flex items-center`}>
            Back to pools
          </Link>
        }
      />
    );
  }
  return <LoadedPool pool={pool.data} />;
}

function LoadedPool({ pool }: { pool: Pool }) {
  const { address: account } = useAccount();
  const [range, setRange] = useState<ChartRangeId>("7d");
  const [dialog, setDialog] = useState<Dialog>(null);
  const orientation = orientationOf(pool);

  const key = pool.id.toLowerCase();
  const history = useQuery({ ...poolHistoryQuery(pool), refetchInterval: HISTORY_REFRESH_MS, staleTime: 60_000 });
  const profile = useQuery({ queryKey: ["aether-pool-liquidity", key], queryFn: () => loadLiquidityProfile(pool), refetchInterval: PROFILE_REFRESH_MS, enabled: pool.version !== "v2" });
  const owned = usePositions(account);
  const mine = owned.positions.filter((position) => position.pool.id.toLowerCase() === key);

  const prices = useUsdcPrices();
  const unit = prices ? unitOf(pool, orientation, prices) : null;
  const summary = unit && history.data ? summarize(pool, orientation, unit, history.data) : null;
  const trades = history.data;
  const buckets = useMemo(() => (trades ? bucketize(pool, orientationOf(pool), trades, range) : null), [pool, trades, range]);
  const quote = orientation.quote.symbol;
  const priceUnit = `${quote} per ${orientation.base.symbol}`;
  const pending = history.isPending || !prices ? null : "—";
  const value = (amount: number) => (unit?.symbol === "USDC" ? formatUsdc(amount) : formatFigure(amount));

  return (
    <div>
      <header className="mb-5 flex flex-wrap items-center gap-x-3 gap-y-2.5">
        <Link href="/pools" aria-label="Back to pools" className="pressable flex size-9 shrink-0 items-center justify-center rounded-xl border border-line bg-surface text-ink-2 hover:border-line-2 hover:text-ink">
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M13 8H3M7 4 3 8l4 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </Link>
        <PairIcons pool={pool} />
        <h1 className={pageTitle}>
          <TokenName token={orientation.base} /> / <TokenName token={orientation.quote} />
        </h1>
        <span className="rounded-lg bg-inset px-2.5 py-1 text-[13px] font-medium text-ink-2">Uniswap {versionLabel(pool)} · {feeLabel(pool.fee)}</span>
        {pool.version === "v4" ? (
          <PoolId id={pool.id} />
        ) : (
          <a href={`${EXPLORER}/address/${pool.id}`} target="_blank" rel="noreferrer" className={idChip}>
            {shortenAddress(pool.id)} ↗
          </a>
        )}
      </header>

      {/* One column that may shrink below its content's natural width: without it the form's
          widest row sets the page's width on a phone. On a desktop the figures, chart and balances
          stack on the left beside the form; on a phone the form follows the figures, since adding
          liquidity is what the page is for. */}
      <div className="grid grid-cols-1 items-start gap-4 sm:gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,440px)] lg:grid-rows-[auto_auto_auto_1fr]">
        <dl className="grid min-w-0 grid-cols-2 gap-3 sm:gap-4 wide:grid-cols-4 lg:grid-cols-2 xl:grid-cols-4 lg:col-start-1 lg:row-start-1">
          <Figure label="TVL" value={unit ? value(tvlOf(pool, unit)) : prices ? "—" : null} unit={unit?.symbol} estimate />
          <Figure label="Volume 24h" value={summary ? value(summary.volume24h) : pending} unit={unit?.symbol} estimate />
          <Figure label="Fees 24h" value={summary ? value(summary.fees24h) : pending} unit={unit?.symbol} estimate />
          <Figure label="APR" value={summary ? (summary.apr === null ? "—" : `${summary.apr >= 1000 ? compact(summary.apr) : summary.apr.toFixed(2)}%`) : pending} />
        </dl>

        <section className={`${card} min-w-0 p-4 sm:p-5 lg:col-start-2 lg:row-span-4 lg:row-start-1`}>
          <h2 className="mb-3.5 text-[15px] font-semibold tracking-tight">Add liquidity</h2>
          {hasPrice(pool, orientation) ? (
            <AddLiquidityForm pool={pool} profile={profile.data} owned={mine.reduce((sum, position) => sum + position.liquidity, 0n)} />
          ) : (
            <p className="rounded-field border border-line bg-inset px-3.5 py-3 text-[13px] leading-relaxed text-ink-2">
              {pool.version === "v2"
                ? "This pool holds nothing, so it has no price to deposit at. Deposits are off."
                : "The last trade emptied this pool and left it without a usable price. Anything deposited now would be sold at that price, so deposits are off."}
            </p>
          )}
          <PoolStakeLink poolId={pool.id} account={account} />
        </section>

        <div className="contents">
          <section className={`${card} min-w-0 p-4 sm:p-5 lg:col-start-1 lg:row-start-2`}>
            <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-[13px] text-ink-2">Price</h2>
                <p className="mt-0.5 flex flex-wrap items-baseline gap-x-2">
                  <span className="nums text-[26px] font-medium leading-tight tracking-[-0.02em] text-ink">{hasPrice(pool, orientation) ? formatPriceValue(currentPrice(pool, orientation)) : "—"}</span>
                  <span className="text-[13px] text-ink-2">{priceUnit}</span>
                </p>
              </div>
              <Segmented label="Chart range" size="sm" value={range} onChange={setRange} options={CHART_RANGES.map((entry) => ({ value: entry.id, label: entry.label }))} />
            </div>

            {buckets ? (
              <div className="animate-fade">
                <PriceChart buckets={buckets} unit={priceUnit} quoteSymbol={quote} intraday={range === "24h"} />
              </div>
            ) : history.isError ? (
              <div className="flex h-[280px] flex-col items-center justify-center gap-3 text-center lg:h-[392px]">
                <p className="text-[13px] text-ink-2">The trade history could not be read from the RPC.</p>
                <button type="button" onClick={() => history.refetch()} className={outlineButton}>
                  Try again
                </button>
              </div>
            ) : (
              <div className="skeleton h-[280px] rounded-field lg:h-[392px]" aria-busy="true" aria-label="Loading the price chart" />
            )}
            {history.data && !history.data.complete ? (
              <p className="mt-3 text-[12px] text-warn">Part of the history could not be read, so the volume shown may be low.</p>
            ) : null}
          </section>

          <section className={`${card} min-w-0 p-4 sm:p-5 lg:col-start-1 lg:row-start-3`}>
            <h2 className="text-[13px] text-ink-2">Pool balances</h2>
            <dl className="mt-2 grid grid-cols-2 gap-3">
              {[
                { token: pool.token0, amount: pool.balance0 },
                { token: pool.token1, amount: pool.balance1 },
              ].map(({ token, amount }) => (
                <div key={token.address} className="min-w-0">
                  <dd className="nums truncate text-[18px] font-medium text-ink">{formatTokenAmount(amount, token.decimals)}</dd>
                  <dt className="text-[13px] text-ink-2">{token.symbol}</dt>
                </div>
              ))}
            </dl>
          </section>

          {owned.missing.includes(versionLabel(pool)) ? (
            <div className="min-w-0 lg:col-start-1 lg:row-start-4">
              <MissingNote what="Your positions in this pool" onRetry={owned.retry} />
            </div>
          ) : mine.length ? (
            <section className="min-w-0 lg:col-start-1 lg:row-start-4">
              <h2 className="mb-3 text-[15px] font-semibold tracking-tight">Your {mine.length === 1 ? "position" : "positions"} in this pool</h2>
              <ul className="grid gap-3 sm:gap-4">
                {mine.map((position, index) => (
                  <li key={positionKey(position)} className={`${card} animate-rise min-w-0 p-4 sm:p-5`} style={stagger(index)}>
                    <PositionCard position={position} onRemove={() => setDialog({ kind: "remove", position })} onCollect={() => setDialog({ kind: "collect", position })} />
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </div>
      </div>

      {dialog ? <RemoveLiquidityModal position={dialog.position} feesOnly={dialog.kind === "collect"} onClose={() => setDialog(null)} /> : null}
    </div>
  );
}

const idChip = "nums rounded-lg border border-line bg-surface px-2.5 py-1.5 text-[13px] text-ink-2 transition-colors hover:border-line-2 hover:text-ink";

/** A V4 pool is an entry in one shared contract: explorers have no page for it, so its id is copied. */
function PoolId({ id }: { id: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(id);
    } catch {
      return; // the browser refused; the id is still in the page's address
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1_500);
  };
  return (
    <button type="button" onClick={copy} aria-label="Copy the pool id" className={idChip}>
      <span aria-live="polite">{copied ? "Copied" : shortenAddress(id)}</span>
    </button>
  );
}

/** `estimate` marks a figure worked out from the prices of the pools, not read as such. */
function Figure({ label, value, unit, estimate = false }: { label: string; value: string | null; unit?: string; estimate?: boolean }) {
  return (
    <div className={`${card} min-w-0 px-3.5 py-3 sm:px-4 sm:py-3.5`}>
      <dt className="flex items-baseline justify-between gap-1 text-[13px] text-ink-2">
        <span className="whitespace-nowrap">{label}</span>
        {unit && value !== null && value !== "—" ? <span className="truncate text-[12px] text-ink-2">{unit}</span> : null}
      </dt>
      <dd className="nums mt-1 truncate text-[22px] font-semibold leading-tight tracking-[-0.02em] text-ink">
        {value === null ? <span className="skeleton inline-block h-6 w-20 rounded align-middle" aria-label="Loading" /> : null}
        {estimate && value !== null && value !== "—" ? <span className="font-normal text-ink-3">≈ </span> : null}
        {value}
      </dd>
    </div>
  );
}

function PoolSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading the pool">
      <div className="mb-5 flex items-center gap-3">
        <span className="skeleton size-9 rounded-xl" />
        <span className="skeleton h-8 w-56 rounded-lg" />
      </div>
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,440px)]">
        <div className="space-y-5">
          <div className="grid grid-cols-2 gap-3 sm:gap-4 wide:grid-cols-4 lg:grid-cols-2 xl:grid-cols-4">
            {Array.from({ length: 4 }, (_, index) => (
              <span key={index} className="skeleton h-[76px] rounded-card" />
            ))}
          </div>
          <span className="skeleton block h-[380px] rounded-card" />
        </div>
        <span className="skeleton h-[520px] rounded-card" />
      </div>
    </div>
  );
}
