"use client";

import { useMemo, useRef, useState, type ReactNode } from "react";
import { keepPreviousData, useIsFetching, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { formatUnits } from "viem";

import { useUsdcPrices } from "@/components/pools/use-usdc-prices";
import { ColumnChart, ColumnTable, type ColumnDatum } from "@/components/stats/column-chart";
import { valueOf } from "@/components/stake/stake-value";
import { Segmented } from "@/components/ui/segmented";
import { ShowMore } from "@/components/ui/show-more";
import { TokenIcon } from "@/components/ui/token-icon";
import { compact, formatAmount, formatFigure, formatUsdc } from "@/lib/format";
import { dividendsQuery, dividendTotalsQuery, stakingQuery, statsQuery } from "@/lib/queries";
import { loadToken } from "@/swap/activity";
import { AETHER } from "@/swap/aetherLock";
import { STAKEABLES } from "@/swap/aetherStaking";
import { AUSD } from "@/swap/aetherUsd";
import { usdcPriceOf, type UsdcPrices } from "@/swap/poolPrices";
import { buildStats, type PairTotal, type Stats, type TokenTotal } from "@/swap/stats";
import type { Token } from "@/swap/types";

const RANGES = [
  { id: "7d", label: "7 days", days: 7 },
  { id: "30d", label: "30 days", days: 30 },
  { id: "all", label: "All time", days: null },
] as const;
type RangeId = (typeof RANGES)[number]["id"];

const REFRESH_MS = 60_000;
// Rows a table shows before "Show more".
const TOP_ROWS = 5;
// The first key of everything this page reads that changes with time.
const READS = new Set(["aether-stats", "aether-pools", "aether-dividends", "aether-staking"]);
const NO_PRICES: UsdcPrices = new Map();

const formatCount = (value: number) => value.toLocaleString("en-US");
/** Token amounts span 18 orders of magnitude here; past a million the digits stop mattering. */
function formatToken(amount: bigint, decimals: number): string {
  const value = Number(formatUnits(amount, decimals));
  if (value >= 1e15) return value.toExponential(2);
  if (value >= 1e6) return compact(value);
  return formatAmount(value);
}
/** Axis ticks are already clean numbers: 2500 → "2.5K", 5000 → "5K". */
const formatAxis = (value: number) =>
  value >= 1e9 ? `${+(value / 1e9).toFixed(1)}B` : value >= 1e6 ? `${+(value / 1e6).toFixed(1)}M` : value >= 1e3 ? `${+(value / 1e3).toFixed(1)}K` : String(+value.toFixed(4));
const formatDay = (ms: number, withYear = false) =>
  new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", ...(withYear ? { year: "numeric" } : {}) });

export function StatsView() {
  const [range, setRange] = useState<RangeId>("30d");
  const [allFees, setAllFees] = useState(false);
  const [allPairs, setAllPairs] = useState(false);
  const rangeDays = RANGES.find((entry) => entry.id === range)!.days;

  const queryClient = useQueryClient();
  const reads = { predicate: ({ queryKey }: { queryKey: readonly unknown[] }) => READS.has(String(queryKey[0])) };
  const refreshing = useIsFetching(reads) > 0;
  const refresh = () => void queryClient.invalidateQueries(reads);

  const history = useQuery({
    ...statsQuery(),
    refetchInterval: REFRESH_MS,
  });
  // null until they are in. The counts don't wait for them, only what is in USDC does.
  const prices = useUsdcPrices();

  // The range only re-slices what is already loaded, and `dataUpdatedAt` is the clock, so
  // switching it is instant and every number below comes from the same slice.
  const stats = useMemo(
    () => (history.data ? buildStats(history.data.swaps, { prices: prices ?? NO_PRICES, now: history.dataUpdatedAt, rangeDays }) : null),
    [history.data, history.dataUpdatedAt, prices, rangeDays],
  );

  const fees = useMemo(() => (allFees ? stats?.fees : stats?.fees.slice(0, TOP_ROWS)) ?? [], [stats, allFees]);
  const pairs = useMemo(() => (allPairs ? stats?.pairs : stats?.pairs.slice(0, TOP_ROWS)) ?? [], [stats, allPairs]);
  // Only the tokens on screen are named: the long tail is mostly tokens off the list, each of them a read.
  const tokenAddresses = useMemo(() => {
    const addresses = [...fees.map((fee) => fee.token), ...pairs.flatMap((pair) => pair.tokens)];
    return [...new Set(addresses.map((address) => address.toLowerCase()))].sort();
  }, [fees, pairs]);
  const tokens = useQuery({
    queryKey: ["aether-stats-tokens", tokenAddresses],
    queryFn: async () => new Map((await Promise.all(tokenAddresses.map(loadToken))).map((token, index) => [tokenAddresses[index], token])),
    enabled: tokenAddresses.length > 0,
    placeholderData: keepPreviousData,
    staleTime: Infinity,
  });
  const tokenOf = (address: string) => tokens.data?.get(address.toLowerCase());

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Segmented label="Date range" value={range} onChange={setRange} options={RANGES.map((entry) => ({ value: entry.id, label: entry.label }))} />
        <button
          type="button"
          onClick={refresh}
          disabled={refreshing}
          className="ml-auto h-9 rounded-lg px-3 text-[13px] font-medium text-ink-2 transition-colors hover:bg-inset hover:text-ink disabled:opacity-60"
        >
          {refreshing ? "Refreshing…" : "Refresh"}
        </button>
      </div>

      {history.isPending ? (
        <LoadingState />
      ) : !stats ? (
        <section className="rounded-card border border-line bg-surface px-5 py-12 text-center shadow-card">
          <p className="text-[14px] text-ink-2">The swap history could not be loaded from the RPC.</p>
          <button
            type="button"
            onClick={() => history.refetch()}
            className="mt-4 h-9 rounded-xl border border-line bg-surface px-4 text-[13px] font-medium text-ink transition-colors hover:bg-inset"
          >
            Try again
          </button>
        </section>
      ) : (
        <div className="animate-rise space-y-4">
          {history.data && !history.data.complete ? (
            <p className="rounded-field border border-warn/25 bg-warn/8 px-3.5 py-2.5 text-[13px] leading-relaxed text-warn">
              Part of the history could not be read, so these totals may be low.
            </p>
          ) : null}
          <Totals stats={stats} priced={prices !== null} />
          <Charts stats={stats} priced={prices !== null} />
          {/* Each at its own height: opening one table must not stretch the other. */}
          <div className="grid items-start gap-4 lg:grid-cols-2">
            <TableCard title="Fees collected" total={stats.fees.length} expanded={allFees} onExpand={setAllFees} empty="No protocol fee was charged in this range.">
              {prices ? <FeesTable fees={fees} tokenOf={tokenOf} /> : <div className="skeleton mb-2 mt-3 h-[210px] rounded" aria-label="Loading" />}
            </TableCard>
            <TableCard title="Most traded pairs" total={stats.pairs.length} expanded={allPairs} onExpand={setAllPairs} empty="No swaps in this range.">
              <PairsTable pairs={pairs} swaps={stats.swaps} tokenOf={tokenOf} />
            </TableCard>
          </div>
          <Protocol prices={prices} />
          <p className="text-[13px] leading-relaxed text-ink-2">
            Only swaps executed by Aether are counted. Those without {AUSD.symbol} or USDC on either side, and the dividends due, are valued at current pool prices.
            {prices && stats.unpriced ? ` ${formatCount(stats.unpriced)} ${stats.unpriced === 1 ? "swap" : "swaps"} without a price ${stats.unpriced === 1 ? "is" : "are"} not in the volume.` : null}
          </p>
        </div>
      )}
    </div>
  );
}

function Totals({ stats, priced }: { stats: Stats; priced: boolean }) {
  return (
    <dl className={tiles}>
      <Tile label="Swaps" value={formatCount(stats.swaps)} />
      <Tile label="Wallets" value={formatCount(stats.wallets)} />
      <Tile label="Volume" unit="USDC" value={priced ? formatUsdc(stats.volume) : undefined} />
      <Tile label="Fees" unit="USDC" value={priced ? formatUsdc(stats.feeValue) : undefined} />
    </dl>
  );
}

/** What stands in Aether's own contracts now, whatever range the rest of the page is on. */
function Protocol({ prices }: { prices: UsdcPrices | null }) {
  const dividends = useQuery({ ...dividendsQuery(undefined), refetchInterval: REFRESH_MS });
  const totals = useQuery({ ...dividendTotalsQuery(), refetchInterval: REFRESH_MS });
  const staking = useQueries({ queries: STAKEABLES.map((what) => ({ ...stakingQuery(what, undefined), refetchInterval: REFRESH_MS })) });
  const figure = (query: { isPending: boolean }, amount: bigint | undefined, decimals: number) =>
    query.isPending ? undefined : amount === undefined ? "—" : formatFigure(Number(formatUnits(amount, decimals)));
  const waiting = totals.data?.waiting.reduce((sum, { token, amount }) => sum + Number(formatUnits(amount, token.decimals)) * (usdcPriceOf(prices ?? NO_PRICES, token) ?? 0), 0);

  // One of them unread would make the sum too low without saying so. One that is not open yet has nothing in it.
  const staked = staking.some(({ data }) => data === undefined)
    ? undefined
    : STAKEABLES.reduce((sum, what, index) => {
        const { data } = staking[index];
        return data ? sum + (valueOf(what, data, data.program.totalStaked, prices ?? NO_PRICES) ?? 0) : sum;
      }, 0);

  return (
    <section>
      <h2 className="mb-3 mt-2 text-[14px] font-medium text-ink">Lock, stake and dividends</h2>
      <dl className={tiles}>
        <Tile label="Locked" unit={AETHER.symbol} value={figure(dividends, dividends.data?.totalLocked, AETHER.decimals)} />
        <Tile label="Staked" unit="USDC" value={staking.some(({ isPending }) => isPending) || !prices ? undefined : staked === undefined ? "—" : formatUsdc(staked)} />
        <Tile label="Dividends paid" unit={AUSD.symbol} value={figure(totals, totals.data?.paid, AUSD.decimals)} />
        <Tile label="Dividends due" unit={AUSD.symbol} value={totals.isPending || !prices ? undefined : waiting === undefined ? "—" : formatUsdc(waiting)} />
      </dl>
    </section>
  );
}

const tiles = "grid grid-cols-2 gap-4 lg:grid-cols-4";

/** `value` is undefined while it is being read. */
function Tile({ label, value, unit }: { label: string; value: string | undefined; unit?: string }) {
  return (
    <div className="min-w-0 rounded-card border border-line bg-surface px-4 py-3.5 shadow-card">
      {/* The unit rides on the label's line: beside the figure it wrapped mid-word on a phone
          ("ET / H"), and the two tiles that have one stopped lining up with the two that don't. On the
          narrowest phones it goes under a longer label. */}
      <dt className="flex flex-wrap items-baseline justify-between gap-x-2 whitespace-nowrap text-[13px] text-ink-2">
        {label}
        {unit ? <span className="text-[12px] font-medium text-ink-3">{unit}</span> : null}
      </dt>
      {/* Proportional figures: tabular digits look loose at this size. */}
      <dd className="mt-1 truncate text-[26px] font-semibold leading-tight tracking-[-0.02em] text-ink">
        {value ?? <span className="skeleton block h-7 w-24 rounded" aria-label="Loading" />}
      </dd>
    </div>
  );
}

function Charts({ stats, priced }: { stats: Stats; priced: boolean }) {
  const weekly = stats.buckets.some((bucket) => bucket.days > 1);
  const per = weekly ? "week" : "day";
  const name = (start: number, days: number) =>
    days > 1 ? `Week of ${formatDay(start, true)}` : formatDay(start, true);

  const swaps: ColumnDatum[] = stats.buckets.map((bucket) => ({
    key: bucket.start,
    tick: formatDay(bucket.start),
    name: name(bucket.start, bucket.days),
    value: bucket.swaps,
    display: `${formatCount(bucket.swaps)} ${bucket.swaps === 1 ? "swap" : "swaps"}`,
  }));
  const volume: ColumnDatum[] = stats.buckets.map((bucket) => ({
    key: bucket.start,
    tick: formatDay(bucket.start),
    name: name(bucket.start, bucket.days),
    value: bucket.volume,
    display: `${formatUsdc(bucket.volume)} USDC`,
  }));

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <ChartCard
        title={`Swaps per ${per}`}
        data={swaps}
        integer
        formatTick={formatAxis}
        columns={[weekly ? "Week" : "Day", "Swaps"]}
      />
      {priced ? (
        <ChartCard
          title={`Volume per ${per}, in USDC`}
          data={volume}
          formatTick={formatAxis}
          columns={[weekly ? "Week" : "Day", "Volume"]}
        />
      ) : (
        <div className="skeleton h-[250px] rounded-card" aria-label="Loading volume" />
      )}
    </div>
  );
}

function ChartCard({
  title,
  data,
  integer,
  formatTick,
  columns,
}: {
  title: string;
  data: ColumnDatum[];
  integer?: boolean;
  formatTick: (value: number) => string;
  columns: [string, string];
}) {
  const [asTable, setAsTable] = useState(false);
  const empty = data.every((datum) => datum.value === 0);

  return (
    <section className="rounded-card border border-line bg-surface px-4 pb-4 pt-3.5 shadow-card sm:px-5">
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 className="text-[14px] font-medium text-ink">{title}</h2>
        <button
          type="button"
          aria-pressed={asTable}
          onClick={() => setAsTable((value) => !value)}
          className="-my-1 h-9 rounded-lg px-2.5 text-[13px] font-medium text-ink-2 sm:my-0 sm:h-7 transition-colors hover:bg-inset hover:text-ink"
        >
          {asTable ? "Show chart" : "Show table"}
        </button>
      </div>
      {asTable ? (
        <ColumnTable data={data} columns={columns} />
      ) : (
        <div className="relative">
          <ColumnChart data={data} integer={integer} formatTick={formatTick} label={title} />
          {empty ? (
            <p className="pointer-events-none absolute inset-x-11 top-1/3 text-center text-[13px] text-ink-3">
              Nothing in this range
            </p>
          ) : null}
        </div>
      )}
    </section>
  );
}

/** A table's card: its first rows, and a button under them for the rest. */
function TableCard({
  title,
  total,
  expanded,
  onExpand,
  empty,
  children,
}: {
  title: string;
  /** Rows there are in all, shown or not. */
  total: number;
  expanded: boolean;
  onExpand: (expanded: boolean) => void;
  /** Said instead of the table when it has no rows. */
  empty: string;
  children: ReactNode;
}) {
  const card = useRef<HTMLElement>(null);
  const toggle = () => {
    onExpand(!expanded);
    // Closing a long table from its foot would leave the page scrolled past it.
    if (expanded) requestAnimationFrame(() => card.current?.scrollIntoView({ block: "nearest" }));
  };

  return (
    <section ref={card} className="min-w-0 scroll-mt-20 rounded-card border border-line bg-surface px-4 pb-3 pt-3.5 shadow-card sm:px-5">
      <h2 className="text-[14px] font-medium text-ink">{title}</h2>
      {total ? children : <p className="mt-4 pb-2 text-[13px] text-ink-2">{empty}</p>}
      {total > TOP_ROWS ? (
        <ShowMore expanded={expanded} title={title} onToggle={toggle} />
      ) : null}
    </section>
  );
}

const tableHead = "text-left text-[12px] font-medium text-ink-2";

function FeesTable({ fees, tokenOf }: { fees: TokenTotal[]; tokenOf: (address: string) => Token | undefined }) {
  return (
    <table className="mt-3 w-full text-[13px]">
      <thead className={tableHead}>
        <tr>
          <th scope="col" className="pb-1.5 font-medium">
            Token
          </th>
          <th scope="col" className="pb-1.5 text-right font-medium">
            Collected
          </th>
          <th scope="col" className="pb-1.5 text-right font-medium">
            Value (USDC)
          </th>
        </tr>
      </thead>
      <tbody>
        {fees.map((fee) => {
          const token = tokenOf(fee.token);
          return (
            <tr key={fee.token} className="border-t border-line">
              <th scope="row" className="py-2 text-left font-normal">
                <TokenLabel token={token} />
              </th>
              <td className="nums py-2 text-right text-ink">{token ? formatToken(fee.amount, token.decimals) : "…"}</td>
              <td className="nums py-2 text-right text-ink-2">{fee.value === null ? "—" : formatUsdc(fee.value)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function PairsTable({ pairs, swaps, tokenOf }: { pairs: PairTotal[]; swaps: number; tokenOf: (address: string) => Token | undefined }) {
  return (
    // Fixed layout: the pair column takes what the other two leave and cuts a long name short,
    // instead of every row wrapping differently on a phone.
    <table className="mt-3 w-full table-fixed text-[13px]">
      <thead className={tableHead}>
        <tr>
          <th scope="col" className="pb-1.5 font-medium">
            Pair
          </th>
          <th scope="col" className="w-14 pb-1.5 text-right font-medium">
            Swaps
          </th>
          {/* On a phone the share is its number alone; the bar comes back when there is room. */}
          <th scope="col" className="w-16 pb-1.5 pl-4 text-right font-medium sm:w-[38%] sm:text-left">
            Share
          </th>
        </tr>
      </thead>
      <tbody>
        {pairs.map((pair) => {
          const share = swaps ? (pair.swaps / swaps) * 100 : 0;
          return (
            <tr key={pair.tokens.join("/")} className="border-t border-line">
              <th scope="row" className="py-2 text-left font-normal">
                <PairLabel first={tokenOf(pair.tokens[0])} second={tokenOf(pair.tokens[1])} />
              </th>
              <td className="nums py-2 text-right text-ink">{formatCount(pair.swaps)}</td>
              <td className="py-2 pl-4">
                <span className="flex items-center justify-end gap-2">
                  {/* A meter: the track is a lighter step of the fill's own colour. */}
                  <span className="hidden h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-accent-wash sm:block" aria-hidden="true">
                    <span className="block h-full rounded-full bg-accent" style={{ width: `${share}%` }} />
                  </span>
                  <span className="nums w-11 shrink-0 text-right text-[12px] text-ink-2">{share.toFixed(1)}%</span>
                </span>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** Two overlapping icons and "A / B" on a single line. */
function PairLabel({ first, second }: { first: Token | undefined; second: Token | undefined }) {
  if (!first || !second) return <span className="skeleton inline-block h-4 w-28 rounded align-middle" />;
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span className="flex shrink-0 items-center">
        <TokenIcon token={first} size="sm" />
        <TokenIcon token={second} size="sm" className="-ml-1.5 rounded-full ring-2 ring-surface" />
      </span>
      <span className="truncate text-ink">
        {first.symbol} <span className="text-ink-3">/</span> {second.symbol}
      </span>
    </span>
  );
}

function TokenLabel({ token }: { token: Token | undefined }) {
  if (!token) return <span className="skeleton inline-block h-4 w-16 rounded align-middle" />;
  return (
    <span className="flex items-center gap-2">
      <TokenIcon token={token} size="sm" />
      <span className="text-ink">{token.symbol}</span>
    </span>
  );
}

function LoadingState() {
  return (
    <div className="space-y-4" aria-busy="true" aria-label="Loading stats">
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {Array.from({ length: 4 }, (_, index) => (
          <div key={index} className="rounded-card border border-line bg-surface px-4 py-3.5 shadow-card">
            <span className="skeleton block h-3.5 w-16 rounded" />
            <span className="skeleton mt-2.5 block h-7 w-24 rounded" />
          </div>
        ))}
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        {Array.from({ length: 2 }, (_, index) => (
          <div key={index} className="skeleton h-[250px] rounded-card" />
        ))}
      </div>
    </div>
  );
}
