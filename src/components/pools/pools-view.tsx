"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { useConnectModal } from "@rainbow-me/rainbowkit";
import { useAccount } from "wagmi";

import { currentPrice, feeLabel, formatPriceValue, hasPrice, orientationOf, versionLabel } from "@/components/pools/pool-format";
import { MissingNote, Notice, PairIcons, PositionCard, TokenName, card, outlineButton, positionKey, solidButton, stagger } from "@/components/pools/pool-parts";
import { summarizeDay, tvlOf, unitOf } from "@/components/pools/pool-stats";
import { RemoveLiquidityModal } from "@/components/pools/remove-liquidity-modal";
import { usePositions } from "@/components/pools/use-positions";
import { Segmented } from "@/components/ui/segmented";
import { TOKENS } from "@/config/tokens";
import { compact, formatFigure, formatUsdc } from "@/lib/format";
import { poolsDayQuery, poolsQuery, v2PoolsQuery, v4PoolsQuery } from "@/lib/queries";
import { V3_FEE_TIERS, isWeth, type Pool, type PoolVersion, type Position } from "@/swap/liquidity";
import type { PoolDay } from "@/swap/poolData";
import { usdcPrices, type UsdcPrices } from "@/swap/poolPrices";
import type { Token } from "@/swap/types";

const REFRESH_MS = 60_000;
const DAY_REFRESH_MS = 5 * 60_000;
const NO_PRICES: UsdcPrices = new Map();
const NO_TRADES: PoolDay = { volume0: 0, volume1: 0, trades: 0 };

type Tab = "pools" | "positions";
type Dialog = { kind: "remove" | "collect"; position: Position } | null;

export function PoolsView() {
  const { address } = useAccount();
  const [tab, setTab] = useState<Tab>("pools");
  const [dialog, setDialog] = useState<Dialog>(null);

  const v2 = useQuery({ ...v2PoolsQuery(), refetchInterval: REFRESH_MS });
  const v3 = useQuery({ ...poolsQuery(), refetchInterval: REFRESH_MS });
  const v4 = useQuery({ ...v4PoolsQuery(), refetchInterval: REFRESH_MS });
  const reads = [
    { version: "V2", query: v2 },
    { version: "V3", query: v3 },
    { version: "V4", query: v4 },
  ];
  // All of them, or nothing yet: they are listed by pair, so a later one would land between the rows
  // already on screen. A version that failed for good leaves the others' list up.
  const loading = reads.some(({ query }) => query.isPending);
  const [pools, prices] = useMemo(() => {
    if (loading || (!v2.data && !v3.data && !v4.data)) return [undefined, NO_PRICES];
    const all = [...(v2.data ?? []), ...(v3.data ?? []), ...(v4.data ?? [])];
    const worth = usdcPrices(all);
    return [byPair(all, worth), worth];
  }, [loading, v2.data, v3.data, v4.data]);
  const day = useQuery({
    ...poolsDayQuery(pools),
    enabled: Boolean(pools?.length),
    // One that failed is not left for as long as one that is only getting old.
    refetchInterval: ({ state }) => (state.status === "error" ? REFRESH_MS : DAY_REFRESH_MS),
    staleTime: 60_000,
  });
  const owned = usePositions(address);
  const missing = reads.filter(({ query }) => query.isError && !query.data);

  return (
    <div className="space-y-5">
      <Segmented
        kind="tabs"
        label="What to show"
        value={tab}
        onChange={setTab}
        className="w-full sm:w-fit"
        options={[
          { value: "pools", label: "All pools" },
          {
            value: "positions",
            label: (
              <>
                My positions
                {owned.positions.length ? <span className="nums rounded-full bg-accent-wash px-1.5 text-[12px] leading-[18px] text-accent">{owned.positions.length}</span> : null}
              </>
            ),
          },
        ]}
      />

      {/* Keyed so the panel that arrives plays its entrance. */}
      <div key={tab} className="animate-rise" role="tabpanel">
        {tab === "pools" ? (
          <PoolBrowser
            pools={pools}
            prices={prices}
            day={day.data}
            dayLoading={day.isPending && Boolean(pools?.length)}
            loading={loading}
            missing={pools ? missing.map(({ version }) => version) : []}
            refreshing={reads.some(({ query }) => query.isFetching) && !loading}
            onRetry={() => missing.forEach(({ query }) => void query.refetch())}
          />
        ) : (
          <Positions
            connected={Boolean(address)}
            loading={owned.loading}
            failed={owned.failed}
            missing={owned.missing}
            positions={owned.positions}
            onRetry={owned.retry}
            onBrowse={() => setTab("pools")}
            onRemove={(position) => setDialog({ kind: "remove", position })}
            onCollect={(position) => setDialog({ kind: "collect", position })}
          />
        )}
      </div>

      {dialog ? <RemoveLiquidityModal position={dialog.position} feesOnly={dialog.kind === "collect"} onClose={() => setDialog(null)} /> : null}
    </div>
  );
}

// ------------------------------------------------------------------ all pools

const VERSION_OPTIONS = [
  { value: "all", label: "All" },
  { value: "v2", label: "V2" },
  { value: "v3", label: "V3" },
  { value: "v4", label: "V4" },
] as const;
const FEE_OPTIONS = [{ value: "all", label: "All" }, ...V3_FEE_TIERS.map((tier) => ({ value: String(tier.fee), label: tier.label }))];
// The list's columns from a tablet up; a phone shows the pair and two figures.
// The price names its own token, so it takes the most room of the figures.
const ROW_GRID = "wide:grid-cols-[minmax(0,1.8fr)_minmax(0,1.25fr)_minmax(0,1fr)_minmax(0,1.1fr)_minmax(0,0.6fr)_20px]";

const tokenRank = new Map((TOKENS as Token[]).filter((token) => token.address !== "ETH").map((token, index) => [token.address.toLowerCase(), index]));
const WETH_RANK = (TOKENS as Token[]).filter((token) => token.address !== "ETH").findIndex(isWeth);
// A pool that holds less than this share of the deepest pool of its pair is listed after the rest.
const SHALLOW_SHARE = 0.01;

/**
 * The pools of every version in one list: pair by pair in the order of the token list (ETH and
 * WETH count as one), the deepest pool of a pair first. Anyone can open a V4 pool at any fee, so a
 * pair like ETH / USDC has dozens with next to nothing in them; those go below every pair's real
 * pools, and the ones that cannot trade at all below those.
 */
function byPair(pools: Pool[], prices: UsdcPrices): Pool[] {
  const rank = (token: Token) => tokenRank.get(token.address.toLowerCase()) ?? WETH_RANK;
  const entries = pools.map((pool) => {
    const [a, b] = [rank(pool.token0), rank(pool.token1)].sort((x, y) => x - y);
    const unit = unitOf(pool, orientationOf(pool), prices);
    return { pool, pair: a * 1_000 + b, tvl: unit ? tvlOf(pool, unit) : 0 };
  });
  const deepest = new Map<number, number>();
  for (const { pool, pair, tvl } of entries) if (pool.liquidity > 0n) deepest.set(pair, Math.max(deepest.get(pair) ?? 0, tvl));
  const shelf = ({ pool, pair, tvl }: (typeof entries)[number]) => (pool.liquidity === 0n ? 2 : tvl < (deepest.get(pair) ?? 0) * SHALLOW_SHARE ? 1 : 0);
  return entries.sort((x, y) => shelf(x) - shelf(y) || x.pair - y.pair || y.tvl - x.tvl).map(({ pool }) => pool);
}

function PoolBrowser({
  pools,
  prices,
  day,
  dayLoading,
  loading,
  missing,
  refreshing,
  onRetry,
}: {
  pools: Pool[] | undefined;
  prices: UsdcPrices;
  /** The last day's trades by pool; none while they load, or when they could not be read. */
  day: Map<string, PoolDay> | undefined;
  dayLoading: boolean;
  loading: boolean;
  /** The versions whose pools could not be read, when the others' are shown. */
  missing: string[];
  refreshing: boolean;
  onRetry: () => void;
}) {
  const [search, setSearch] = useState("");
  const [version, setVersion] = useState<"all" | PoolVersion>("all");
  const [fee, setFee] = useState("all");
  const [liquidOnly, setLiquidOnly] = useState(false);

  const shown = useMemo(() => {
    const term = search.trim().toLowerCase();
    const matches = (token: Token) => token.symbol.toLowerCase().includes(term) || token.name.toLowerCase().includes(term) || token.address.toLowerCase() === term;
    return (pools ?? []).filter(
      (pool) =>
        (version === "all" || pool.version === version) &&
        (fee === "all" || pool.fee === Number(fee)) &&
        (!liquidOnly || pool.liquidity > 0n) &&
        (!term || matches(pool.token0) || matches(pool.token1)),
    );
  }, [pools, search, version, fee, liquidOnly]);

  if (loading) return <PoolSkeletons />;
  if (!pools) {
    return (
      <Notice
        text="The pools could not be loaded from the RPC."
        action={
          <button type="button" onClick={onRetry} className={outlineButton}>
            Try again
          </button>
        }
      />
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2.5">
        <label className="order-1 flex h-10 min-w-0 flex-1 items-center gap-2.5 rounded-xl border border-line bg-surface px-3.5 transition-colors focus-within:border-accent sm:w-[260px] sm:flex-none">
          <SearchIcon />
          <span className="sr-only">Search pools by token</span>
          <input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search a token"
            autoComplete="off"
            spellCheck={false}
            // 16px on a phone: iOS Safari zooms the page into any field with smaller text.
            className="min-w-0 flex-1 bg-transparent text-[16px] outline-none placeholder:text-ink-3 sm:text-[14px]"
          />
        </label>
        <Segmented label="Uniswap version" size="sm" value={version} onChange={setVersion} options={VERSION_OPTIONS} className="order-3 w-full sm:order-2 sm:w-auto" />
        <Segmented label="Fee tier" size="sm" value={fee} onChange={setFee} options={FEE_OPTIONS} className="order-3 w-full sm:order-2 sm:w-auto" />
        <button
          type="button"
          role="switch"
          aria-checked={liquidOnly}
          onClick={() => setLiquidOnly((value) => !value)}
          className="pressable order-2 flex h-10 shrink-0 items-center gap-2 rounded-xl px-1 text-[13px] font-medium text-ink-2 hover:text-ink sm:order-3"
        >
          <span className={`relative h-5 w-9 rounded-full transition-colors ${liquidOnly ? "bg-accent" : "bg-inset-2"}`}>
            <span className={`absolute left-0.5 top-0.5 size-4 rounded-full bg-surface shadow-sm transition-transform duration-200 ${liquidOnly ? "translate-x-4" : ""}`} />
          </span>
          Liquid only
        </button>
        <p className="nums order-4 ml-auto hidden items-center gap-2 text-[13px] text-ink-2 sm:flex" aria-live="polite">
          {refreshing ? <span className="size-1.5 animate-pulse rounded-full bg-accent" title="Refreshing" /> : null}
          {shown.length} of {pools.length}
        </p>
      </div>

      {missing.length ? <MissingNote what={`Uniswap ${missing.join(" and ")} pools`} onRetry={onRetry} /> : null}

      {shown.length ? (
        <>
          <div className={`${card} overflow-hidden`}>
            <div className={`hidden gap-4 border-b border-line px-5 py-2.5 text-[12px] font-medium text-ink-2 wide:grid ${ROW_GRID}`}>
              <span>Pool</span>
              <span className="text-right">Price</span>
              <span className="text-right">TVL (USDC)</span>
              <span className="whitespace-nowrap text-right">Volume 24h (USDC)</span>
              <span className="text-right">APR</span>
              <span />
            </div>
            <ul>
              {shown.map((pool, index) => (
                <li key={pool.id} className="animate-rise border-b border-line last:border-0" style={stagger(index)}>
                  <PoolRow pool={pool} prices={prices} day={day && (day.get(pool.id.toLowerCase()) ?? NO_TRADES)} dayLoading={dayLoading} />
                </li>
              ))}
            </ul>
          </div>
          <p className="text-[13px] text-ink-2">TVL and volume are estimates, valued at the prices of these pools.</p>
        </>
      ) : (
        <Notice
          text="No pool matches these filters."
          action={
            <button
              type="button"
              onClick={() => {
                setSearch("");
                setVersion("all");
                setFee("all");
                setLiquidOnly(false);
              }}
              className={outlineButton}
            >
              Clear filters
            </button>
          }
        />
      )}
    </div>
  );
}

/** One pool as a row; the whole row is the link to its page. The price is in the pool's quote token, the rest in USDC. */
function PoolRow({ pool, prices, day, dayLoading }: { pool: Pool; prices: UsdcPrices; day: PoolDay | undefined; dayLoading: boolean }) {
  const orientation = orientationOf(pool);
  const liquid = pool.liquidity > 0n;
  const unit = unitOf(pool, orientation, prices);
  const summary = unit ? summarizeDay(pool, orientation, unit, day) : null;
  const pending = <span className="skeleton inline-block h-3.5 w-12 rounded align-middle" aria-label="Loading" />;
  const apr = !day || !liquid || !summary || summary.apr === null ? "—" : `${summary.apr >= 1000 ? compact(summary.apr) : summary.apr.toFixed(2)}%`;
  const withUnit = (figure: string, symbol: string) => (
    <>
      {figure}
      <span className="text-[12px] text-ink-2"> {symbol}</span>
    </>
  );
  const inUsdc = unit?.symbol === "USDC";
  const value = (amount: number) => (inUsdc ? formatUsdc(amount) : formatFigure(amount));
  // The column heads say USDC; only a pool that could not be valued in it names its own unit.
  const cell = (amount: number) => (inUsdc || !unit ? value(amount) : withUnit(value(amount), unit.symbol));

  return (
    <Link
      href={`/pools/${pool.id}`}
      className={`group grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-4 py-3 transition-colors hover:bg-inset wide:gap-4 wide:px-5 ${ROW_GRID}`}
    >
      <span className="flex min-w-0 items-center gap-3">
        <PairIcons pool={pool} size="md" />
        <span className="min-w-0">
          <span className="block truncate text-[14px] font-semibold text-ink">
            <TokenName token={orientation.base} /> / <TokenName token={orientation.quote} />
          </span>
          <span className="block text-[12px] text-ink-2">
            {versionLabel(pool)} · {feeLabel(pool.fee)}
            {liquid ? null : " · No liquidity"}
          </span>
        </span>
      </span>

      {/* A phone: value locked over the APR. */}
      <span className="min-w-0 text-right wide:hidden">
        <span className="nums block truncate text-[14px] text-ink">{summary && unit ? withUnit(value(summary.tvl), unit.symbol) : "—"}</span>
        <span className="nums block text-[12px] text-ink-2">APR {dayLoading ? pending : apr}</span>
      </span>

      <span className="nums hidden truncate text-right text-[14px] text-ink wide:block">
        {hasPrice(pool, orientation) ? withUnit(formatPriceValue(currentPrice(pool, orientation)), orientation.quote.symbol) : "—"}
      </span>
      <span className="nums hidden truncate text-right text-[14px] text-ink wide:block">{summary ? cell(summary.tvl) : "—"}</span>
      <span className="nums hidden truncate text-right text-[14px] text-ink wide:block">
        {dayLoading ? pending : summary && summary.volume24h > 0 ? cell(summary.volume24h) : "—"}
      </span>
      <span className={`nums hidden text-right text-[14px] wide:block ${liquid && summary?.apr ? "text-accent" : "text-ink-2"}`}>{dayLoading ? pending : apr}</span>
      <span aria-hidden="true" className="hidden justify-end text-ink-3 transition-transform duration-200 group-hover:translate-x-0.5 wide:flex">
        <ArrowIcon />
      </span>
    </Link>
  );
}

function PoolSkeletons() {
  return (
    <div className="space-y-4" aria-busy="true" aria-label="Loading pools">
      <div className="flex gap-3">
        <span className="skeleton h-10 w-full max-w-[260px] rounded-xl" />
        <span className="skeleton hidden h-10 w-64 rounded-xl sm:block" />
      </div>
      <ul className={`${card} overflow-hidden`}>
        {Array.from({ length: 8 }, (_, index) => (
          <li key={index} className="flex items-center gap-3 border-b border-line px-4 py-3 last:border-0 wide:px-5">
            <span className="skeleton size-[26px] rounded-full" />
            <span className="flex-1 space-y-1.5">
              <span className="skeleton block h-4 w-32 rounded" />
              <span className="skeleton block h-3 w-12 rounded" />
            </span>
            <span className="skeleton h-4 w-20 rounded" />
          </li>
        ))}
      </ul>
    </div>
  );
}

// ------------------------------------------------------------------ positions

function Positions({
  connected,
  loading,
  failed,
  missing,
  positions,
  onRetry,
  onBrowse,
  onRemove,
  onCollect,
}: {
  connected: boolean;
  loading: boolean;
  /** True when no version's positions could be read. */
  failed: boolean;
  /** The versions whose positions could not be read. */
  missing: string[];
  positions: Position[];
  onRetry: () => void;
  onBrowse: () => void;
  onRemove: (position: Position) => void;
  onCollect: (position: Position) => void;
}) {
  const { openConnectModal } = useConnectModal();

  if (!connected) {
    return (
      <Notice
        icon={<WalletIcon />}
        text="Connect a wallet to see and manage its liquidity positions."
        action={
          <button type="button" onClick={() => openConnectModal?.()} className={solidButton}>
            Connect wallet
          </button>
        }
      />
    );
  }
  if (loading) {
    return (
      <ul className="grid gap-3 sm:gap-4 lg:grid-cols-2" aria-busy="true" aria-label="Loading positions">
        {Array.from({ length: 2 }, (_, index) => (
          <li key={index} className={`${card} p-4 sm:p-5`}>
            <div className="flex items-center gap-3">
              <span className="skeleton size-[34px] rounded-full" />
              <span className="flex-1 space-y-2">
                <span className="skeleton block h-4 w-32 rounded" />
                <span className="skeleton block h-3 w-20 rounded" />
              </span>
            </div>
            <span className="skeleton mt-5 block h-[88px] w-full rounded-field" />
            <span className="skeleton mt-3 block h-[64px] w-full rounded-field" />
          </li>
        ))}
      </ul>
    );
  }
  if (failed) {
    return (
      <Notice
        text="Your positions could not be loaded from the RPC."
        action={
          <button type="button" onClick={onRetry} className={outlineButton}>
            Try again
          </button>
        }
      />
    );
  }
  const note = missing.length ? <MissingNote what={`Your Uniswap ${missing.join(" and ")} positions`} onRetry={onRetry} /> : null;
  if (!positions.length) {
    return (
      note ?? (
      <Notice
        icon={<LayersIcon />}
        text="This wallet has no open positions. Add liquidity to a pool, and it will show up here."
        action={
          <button type="button" onClick={onBrowse} className={solidButton}>
            Browse pools
          </button>
        }
      />
      )
    );
  }

  return (
    <div className="space-y-4">
      {note}
      <ul className="grid gap-3 sm:gap-4 lg:grid-cols-2">
        {positions.map((position, index) => (
          <li key={positionKey(position)} className={`${card} animate-rise min-w-0 p-4 sm:p-5`} style={stagger(index)}>
            <PositionCard position={position} linked onRemove={() => onRemove(position)} onCollect={() => onCollect(position)} />
          </li>
        ))}
      </ul>
    </div>
  );
}

// ------------------------------------------------------------------ shared bits

function SearchIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true" className="shrink-0 text-ink-3">
      <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.6" />
      <path d="M10.5 10.5 14 14" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

function ArrowIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M3 8h10M9 4l4 4-4 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function WalletIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <rect x="2.5" y="5" width="15" height="11" rx="2.5" stroke="currentColor" strokeWidth="1.5" />
      <path d="M5 5V4.5A1.5 1.5 0 0 1 6.5 3h8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <circle cx="13.5" cy="10.5" r="1.1" fill="currentColor" />
    </svg>
  );
}

function LayersIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path d="m10 3 7 3.6-7 3.6-7-3.6L10 3Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
      <path d="m3 10.2 7 3.6 7-3.6M3 13.6l7 3.6 7-3.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
