"use client";

import { useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useConnectModal } from "@rainbow-me/rainbowkit";
import { formatUnits } from "viem";
import { useAccount } from "wagmi";

import { paidText, useDividendsTransaction } from "@/components/lock/dividends-transaction";
import { feeLabel, formatTokenAmount, isListed, orientationOf, versionLabel } from "@/components/pools/pool-format";
import { MissingNote, Notice, PairIcons, TokenName, WalletIcon, accentButton, card, positionKey, solidButton } from "@/components/pools/pool-parts";
import { RemoveLiquidityModal } from "@/components/pools/remove-liquidity-modal";
import { TxNotice } from "@/components/pools/tx-state";
import { usePositions } from "@/components/pools/use-positions";
import { useUsdcPriceReads } from "@/components/pools/use-usdc-prices";
import { byValue, feesOf, formatTotal, liquidityOf, worthOf, type Amount, type Worth } from "@/components/portfolio/portfolio-value";
import { StakeIcon } from "@/components/stake/stake-icon";
import { rewardText, useStakingTransaction } from "@/components/stake/stake-transaction";
import { ShowMore } from "@/components/ui/show-more";
import { TokenIcon } from "@/components/ui/token-icon";
import { useNow } from "@/hooks/useNow";
import { useWalletRestored } from "@/hooks/useWalletRestored";
import { formatUsdc, formatWhen } from "@/lib/format";
import { dividendsQuery, holdingsQuery, lockPositionQuery, lockTermsQuery, stakingQuery } from "@/lib/queries";
import { AETHER } from "@/swap/aetherLock";
import { AUSD_STAKING, LP_STAKING, madeOf, STAKEABLES, type Stakeable } from "@/swap/aetherStaking";
import { AUSD } from "@/swap/aetherUsd";
import type { Position } from "@/swap/liquidity";
import type { UsdcPrices } from "@/swap/poolPrices";

const REFRESH_MS = 30_000;
const TOP_ROWS = 5;
const VALUE = "Value (USDC)";
const NO_PRICES: UsdcPrices = new Map();

export function PortfolioView() {
  const { address, status } = useAccount();
  const restored = useWalletRestored();
  const { openConnectModal } = useConnectModal();

  if (address) return <Portfolio key={address} account={address} />;
  if (!restored || status === "connecting" || status === "reconnecting") return <LoadingState />;
  return (
    <Notice
      icon={<WalletIcon />}
      text="Connect a wallet to see its tokens, positions and rewards."
      action={
        <button type="button" onClick={() => openConnectModal?.()} className={solidButton}>
          Connect wallet
        </button>
      }
    />
  );
}

/** One kind of holding: null while it is read, "failed" when it could not be. */
type Part = Amount[] | "failed" | null;

const partOf = <T,>(query: { data: T | undefined; isError: boolean }, amounts: (data: T) => Amount[]): Part =>
  query.data !== undefined ? amounts(query.data) : query.isError ? "failed" : null;

function Portfolio({ account }: { account: `0x${string}` }) {
  const live = { refetchInterval: REFRESH_MS };
  const { prices, incomplete, retry: retryPrices } = useUsdcPriceReads({ refresh: true });
  const holdings = useQuery({ ...holdingsQuery(account), ...live });
  const owned = usePositions(account);
  const terms = useQuery({ ...lockTermsQuery(), staleTime: 60_000 });
  const lock = terms.data?.lock;
  const locked = useQuery({ ...lockPositionQuery(lock, account), ...live, enabled: Boolean(lock) });
  const staking = useQueries({ queries: STAKEABLES.map((what) => ({ ...stakingQuery(what, account), ...live })) });
  const dividends = useQuery({ ...dividendsQuery(account), ...live });

  const readable = owned.loading ? null : owned.failed ? ("failed" as const) : owned.positions;
  const positionsPart = (amounts: (position: Position) => Amount[]): Part => (Array.isArray(readable) ? readable.flatMap(amounts) : readable);
  const lockPart: Part = lock
    ? partOf(locked, (data) => (data ? [{ token: AETHER, amount: data.locked + data.unlocking }] : []))
    : partOf(terms, () => []);
  const stakes = STAKEABLES.map((what, index) => ({
    what,
    staked: partOf(staking[index], (data) => (data?.position ? madeOf(what, data, data.position.staked) : [])),
    earned: partOf(staking[index], (data) => [{ token: AETHER, amount: data?.position?.earned ?? 0n }]),
  }));
  const stakingParts = stakes.map(({ staked }) => staked);
  const rewardsParts = stakes.map(({ earned }) => earned);
  const dividendsPart = partOf(dividends, (data) => [{ token: AUSD, amount: data?.position?.claimable ?? 0n }]);
  const walletPart = partOf(holdings, (data) => data);

  const missing = [
    { what: "Prices", failed: incomplete, retry: retryPrices },
    { what: "Wallet balances", failed: walletPart === "failed", retry: () => holdings.refetch() },
    { what: `Uniswap ${owned.missing.join(" and ")} positions`, failed: owned.missing.length > 0, retry: owned.retry },
    { what: "Your lock", failed: lockPart === "failed", retry: () => (terms.data ? locked : terms).refetch() },
    { what: "Your stake", failed: stakingParts.includes("failed"), retry: () => staking.forEach((read) => void (read.data === undefined && read.refetch())) },
    { what: "Dividends", failed: dividendsPart === "failed", retry: () => dividends.refetch() },
  ].filter(({ failed }) => failed);

  return (
    <div className="animate-rise space-y-4 sm:space-y-5">
      {missing.length ? <MissingNote what={listed(missing.map(({ what }) => what))} onRetry={() => missing.forEach(({ retry }) => void retry())} /> : null}
      <Summary
        prices={prices}
        partial={missing.length > 0}
        parts={[
          { label: "Wallet", amounts: [walletPart] },
          { label: "Pools", amounts: [positionsPart(liquidityOf)] },
          { label: "Locked", amounts: [lockPart] },
          { label: "Staked", amounts: stakingParts },
          { label: "Claimable", amounts: [...rewardsParts, dividendsPart, positionsPart(feesOf)] },
        ]}
      />
      <div className="grid grid-cols-1 items-start gap-4 sm:gap-5 lg:grid-cols-2">
        <div className="min-w-0 space-y-4 sm:space-y-5 lg:order-2">
          <Claimable
            prices={prices}
            loading={[...rewardsParts, dividendsPart, readable].includes(null)}
            incomplete={[...rewardsParts, dividendsPart].includes("failed") || owned.missing.length > 0}
            rewards={staking[STAKEABLES.indexOf(AUSD_STAKING)].data?.position?.earned ?? 0n}
            lpRewards={staking[STAKEABLES.indexOf(LP_STAKING)].data?.position?.earned ?? 0n}
            dividends={dividends.data?.position?.claimable ?? 0n}
            positions={owned.positions}
          />
          <Positions
            prices={prices}
            loading={[readable, lockPart, ...stakingParts].includes(null)}
            incomplete={[lockPart, ...stakingParts].includes("failed") || owned.missing.length > 0}
            positions={owned.positions}
            locked={locked.data?.locked ?? 0n}
            unlocking={locked.data?.unlocking ?? 0n}
            availableAt={locked.data?.availableAt ?? 0}
            stakes={stakes.flatMap(({ what, staked }) => (Array.isArray(staked) && staked.some(({ amount }) => amount > 0n) ? [{ what, amounts: staked }] : []))}
          />
        </div>
        <Tokens prices={prices} holdings={walletPart} />
      </div>
    </div>
  );
}

/** "Prices, your lock and dividends", as the start of a sentence. */
function listed(names: string[]): string {
  const words = names.map((name, index) => (index && !name.startsWith("Uniswap") ? name[0].toLowerCase() + name.slice(1) : name));
  return words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

// ------------------------------------------------------------------ total

function Summary({ prices, partial, parts }: { prices: UsdcPrices | null; partial: boolean; parts: { label: string; amounts: Part[] }[] }) {
  const known = (amounts: Part[]) => amounts.flatMap((part) => (Array.isArray(part) ? part : []));
  const loading = !prices || parts.some(({ amounts }) => amounts.includes(null));
  const everything = parts.flatMap(({ amounts }) => known(amounts));
  const total = prices ? worthOf(everything, prices) : null;
  const uncounted = [...new Map(everything.filter(({ token }) => total?.unpriced.includes(token.address.toLowerCase())).map(({ token }) => [token.address.toLowerCase(), token])).values()];
  const unlisted = uncounted.filter((token) => !isListed(token)).length;
  // An unlisted token is named by whoever made it, so those are counted instead of named.
  const unpriced = [...uncounted.filter(isListed).map(({ symbol }) => symbol), ...(unlisted ? [`${unlisted} unlisted ${unlisted === 1 ? "token" : "tokens"}`] : [])];

  return (
    <section className={`${card} px-4 py-4 sm:px-5`}>
      <h2 className="text-[13px] text-ink-2">{partial ? "Total of what could be read" : "Total value"}</h2>
      <p className="nums mt-0.5 text-[28px] font-semibold leading-tight tracking-[-0.02em] text-ink">
        {loading || !total ? (
          <span className="skeleton inline-block h-7 w-48 rounded align-middle" aria-label="Loading" />
        ) : total.value === null ? (
          "—"
        ) : (
          <>
            {formatTotal(total.value)} <span className="text-[15px] font-medium tracking-normal text-ink-2">USDC</span>
          </>
        )}
      </p>
      <dl className="mt-4 grid grid-cols-3 gap-x-4 gap-y-3 border-t border-line pt-3.5 rail:grid-cols-5">
        {parts.map(({ label, amounts }) => (
          <div key={label} className="min-w-0">
            <dt className="text-[13px] text-ink-2">{label}</dt>
            <dd className="nums mt-0.5 truncate text-[15px] font-medium text-ink">
              {!prices || amounts.includes(null) ? (
                <span className="skeleton inline-block h-4 w-16 rounded align-middle" aria-label="Loading" />
              ) : amounts.every((part) => part === "failed") ? (
                "—"
              ) : (
                valueText(worthOf(known(amounts), prices))
              )}
            </dd>
          </div>
        ))}
      </dl>
      {!loading && unpriced.length ? (
        <p className="mt-3 border-t border-line pt-2.5 text-[13px] text-ink-2">Not counted, no price: {unpriced.join(", ")}</p>
      ) : null}
    </section>
  );
}

const valueText = ({ value }: Worth) => (value === null ? "—" : formatUsdc(value));

// ------------------------------------------------------------------ lists

/** A card with a list that shows its first rows, and the rest when asked. */
function ListCard({
  title,
  heading,
  rows,
  loading,
  empty,
  children,
}: {
  title: string;
  /** Over the figures at the end of each row. */
  heading?: string;
  rows: ReactNode[];
  loading: boolean;
  empty: string;
  children?: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const frame = useRef<HTMLElement>(null);
  const toggle = () => {
    setExpanded(!expanded);
    // Closing a long list from its foot would leave the page scrolled past it.
    if (expanded) requestAnimationFrame(() => frame.current?.scrollIntoView({ block: "nearest" }));
  };
  return (
    <section ref={frame} className={`${card} min-w-0 scroll-mt-20 px-4 pb-2 pt-3.5 sm:px-5`} aria-busy={loading}>
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-[15px] font-semibold tracking-tight">{title}</h2>
        {heading && (loading || rows.length) ? <span className="text-[12px] text-ink-2">{heading}</span> : null}
      </div>
      {loading ? (
        <SkeletonRows />
      ) : rows.length ? (
        <ul className="mt-1.5 divide-y divide-line">{expanded ? rows : rows.slice(0, TOP_ROWS)}</ul>
      ) : (
        <p className="mt-2 pb-2.5 text-[13px] text-ink-2">{empty}</p>
      )}
      {!loading && rows.length > TOP_ROWS ? <ShowMore expanded={expanded} title={title} onToggle={toggle} /> : null}
      {children}
    </section>
  );
}

function SkeletonRows() {
  return (
    <ul className="mt-1.5 divide-y divide-line">
      {Array.from({ length: 3 }, (_, index) => (
        <li key={index} className="flex h-[61px] items-center gap-3">
          <span className="skeleton size-[26px] rounded-full" />
          <span className="skeleton h-4 w-28 rounded" />
          <span className="skeleton ml-auto h-4 w-16 rounded" />
        </li>
      ))}
    </ul>
  );
}

const rowFrame = "flex min-h-[60px] items-center gap-3 py-2.5";

/** What it is on the left, what it is worth on the right, each with a line under it. */
function RowBody({ icon, title, under, value, note }: { icon: ReactNode; title: ReactNode; under: ReactNode; value: ReactNode; note?: ReactNode }) {
  return (
    <>
      {icon}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[14px] font-medium text-ink">{title}</span>
        <span className="nums block truncate text-[13px] text-ink-2">{under}</span>
      </span>
      <span className="shrink-0 text-right">
        <span className="nums block text-[14px] text-ink">{value}</span>
        {note ? <span className="nums block text-[13px] text-ink-2">{note}</span> : null}
      </span>
    </>
  );
}

function Tokens({ prices, holdings }: { prices: UsdcPrices | null; holdings: Part }) {
  const loading = !prices || holdings === null;
  const held = prices && Array.isArray(holdings) ? holdings.filter(({ amount }) => amount > 0n) : [];
  const rows = held
    .map((holding) => ({ ...holding, worth: worthOf([holding], prices!) }))
    .sort(byValue)
    .map(({ token, amount, worth }) => (
      <li key={token.address} className={rowFrame}>
        <RowBody
          icon={<TokenIcon token={token} size="md" />}
          title={token.symbol}
          under={token.name}
          value={valueText(worth)}
          note={<span title={formatUnits(amount, token.decimals)}>{formatTokenAmount(amount, token.decimals)}</span>}
        />
      </li>
    ));
  return <ListCard title="Tokens" heading={VALUE} rows={rows} loading={loading} empty={holdings === "failed" ? "Could not be read." : "None of the listed tokens are in this wallet."} />;
}

const tokenAmount = ({ token, amount }: Amount) => `${formatTokenAmount(amount, token.decimals)} ${token.symbol}`;

function Positions({
  prices,
  loading,
  incomplete,
  positions,
  locked,
  unlocking,
  availableAt,
  stakes,
}: {
  prices: UsdcPrices | null;
  loading: boolean;
  incomplete: boolean;
  positions: Position[];
  locked: bigint;
  unlocking: bigint;
  /** Unix seconds. */
  availableAt: number;
  stakes: { what: Stakeable; amounts: Amount[] }[];
}) {
  const now = useNow();
  const pools = positions.filter(({ liquidity }) => liquidity > 0n);
  const known = prices ?? NO_PRICES;
  const unlocks = now >= availableAt * 1000 ? "Ready to withdraw" : `Until ${formatWhen(availableAt * 1000)}`;

  const aether = <TokenIcon token={AETHER} size="md" />;
  const kept = [
    ...(locked > 0n ? [{ key: "locked", href: "/lock", icon: aether, amounts: [{ token: AETHER, amount: locked }], title: "Locked", note: undefined }] : []),
    ...(unlocking > 0n ? [{ key: "unlocking", href: "/lock", icon: aether, amounts: [{ token: AETHER, amount: unlocking }], title: "Unlocking", note: unlocks }] : []),
    ...stakes.map(({ what, amounts }) => ({ key: `staked-${what.id}`, href: what.href, icon: <StakeIcon what={what} />, amounts, title: what.id === "lp" ? "Staked LP" : "Staked", note: undefined })),
  ];
  const paired = pools.length > 0 || stakes.some(({ what }) => what.made.length > 1);
  const entries = [
    ...kept.map(({ key, href, icon, amounts, title, note }) => {
      const worth = worthOf(amounts, known);
      return { key, href, worth, body: <RowBody icon={<IconSlot paired={paired}>{icon}</IconSlot>} title={title} under={amounts.map(tokenAmount).join(" + ")} value={valueText(worth)} note={note} /> };
    }),
    ...pools.map((position) => {
      const { pool, inRange } = position;
      const { base, quote } = orientationOf(pool);
      const worth = worthOf(liquidityOf(position), known);
      const icon = (
        <IconSlot paired>
          <PairIcons pool={pool} size="md" />
        </IconSlot>
      );
      const title = (
        <>
          <TokenName token={base} /> / <TokenName token={quote} />
        </>
      );
      const range = inRange ? "In range" : <span className="text-warn">Out of range</span>;
      return {
        key: positionKey(position),
        href: `/pools/${pool.id}`,
        worth,
        body: <RowBody icon={icon} title={title} under={`Uniswap ${versionLabel(pool)} · ${feeLabel(pool.fee)} fee`} value={valueText(worth)} note={pool.version === "v2" ? undefined : range} />,
      };
    }),
  ];
  const rows = entries.sort(byValue).map(({ key, href, body }) => (
    <li key={key}>
      <Link href={href} className={`${rowFrame} -mx-2 rounded-lg px-2 transition-colors hover:bg-inset`}>
        {body}
      </Link>
    </li>
  ));
  return <ListCard title="Positions" heading={VALUE} rows={rows} loading={loading || !prices} empty={incomplete ? "Could not be read." : "Nothing in pools, locked or staked."} />;
}

/** Where some rows have a pair's two icons, the others leave as much room, so that all text starts on one line. */
const IconSlot = ({ paired, children }: { paired: boolean; children: ReactNode }) => <span className={`flex shrink-0 items-center ${paired ? "w-11" : ""}`}>{children}</span>;

// ------------------------------------------------------------------ claims

function Claimable({
  prices,
  loading,
  incomplete,
  rewards,
  lpRewards,
  dividends,
  positions,
}: {
  prices: UsdcPrices | null;
  loading: boolean;
  incomplete: boolean;
  /** AETHER earned by the aUSD that is staked, and by the pool tokens. */
  rewards: bigint;
  lpRewards: bigint;
  dividends: bigint;
  positions: Position[];
}) {
  const staking = useStakingTransaction(AUSD_STAKING);
  const lpStaking = useStakingTransaction(LP_STAKING);
  const lock = useDividendsTransaction();
  const [collecting, setCollecting] = useState<Position | null>(null);
  const busy = staking.busy || lpStaking.busy || lock.busy;
  const label = (wrongNetwork: boolean) => (wrongNetwork ? "Switch to Sepolia" : "Claim");
  const known = prices ?? NO_PRICES;

  // Anyone can send a wallet a position full of a token they made up: only what pays a listed token is
  // offered here. The rest is on the pools page, like every position.
  const paying = positions.filter((position) => feesOf(position).some(({ token, amount }) => amount > 0n && isListed(token)));
  const entries = [
    // A claim on its way keeps its row until it has landed.
    ...[
      { key: "rewards", from: "Staking rewards", amount: rewards, transaction: staking },
      { key: "lp-rewards", from: "LP staking rewards", amount: lpRewards, transaction: lpStaking },
    ]
      .filter(({ amount, transaction }) => amount > 0n || transaction.busy)
      .map(({ key, from, amount, transaction }) => ({
        key,
        icon: <TokenIcon token={AETHER} size="md" />,
        title: rewardText(amount),
        from,
        worth: worthOf([{ token: AETHER, amount }], known),
        button: label(transaction.wrongNetwork),
        onClick: () => void transaction.claim(amount),
      })),
    ...(dividends > 0n || lock.busy
      ? [
          {
            key: "dividends",
            icon: <TokenIcon token={AUSD} size="md" />,
            title: paidText(dividends),
            from: "Dividends",
            worth: worthOf([{ token: AUSD, amount: dividends }], known),
            button: label(lock.wrongNetwork),
            onClick: () => void lock.claim(dividends),
          },
        ]
      : []),
    ...paying.map((position) => {
      const { base, quote } = orientationOf(position.pool);
      const fees = feesOf(position).filter(({ amount }) => amount > 0n);
      return {
        key: positionKey(position),
        icon: <PairIcons pool={position.pool} size="md" />,
        title: fees.map(tokenAmount).join(" + "),
        from: `${base.symbol} / ${quote.symbol} ${versionLabel(position.pool)} fees`,
        worth: worthOf(fees, known),
        button: "Collect",
        onClick: () => setCollecting(position),
      };
    }),
  ];
  const rows = entries.sort(byValue).map(({ key, icon, title, from, worth, button, onClick }) => (
    <li key={key} className={rowFrame}>
      <IconSlot paired={paying.length > 0}>{icon}</IconSlot>
      <span className="min-w-0 flex-1">
        <span className="nums block truncate text-[14px] font-medium text-ink" title={title}>
          {title}
        </span>
        <span className="nums block truncate text-[13px] text-ink-2">
          {worth.value === null ? "" : `${formatUsdc(worth.value)} USDC · `}
          {from}
        </span>
      </span>
      <button
        type="button"
        disabled={busy}
        aria-label={`${button}: ${from}`}
        onClick={onClick}
        className={`${accentButton} shrink-0 disabled:cursor-not-allowed disabled:bg-inset-2 disabled:text-ink-3`}
      >
        {button}
      </button>
    </li>
  ));

  return (
    <ListCard title="Claimable" rows={rows} loading={loading || !prices} empty={incomplete ? "Could not be read." : "Nothing to claim right now."}>
      {[staking.tx, lpStaking.tx, lock.tx].map((tx, index) =>
        tx.kind === "idle" ? null : (
          <div key={index} className="pb-2 pt-1">
            <TxNotice state={tx} />
          </div>
        ),
      )}
      {collecting ? <RemoveLiquidityModal position={collecting} feesOnly onClose={() => setCollecting(null)} /> : null}
    </ListCard>
  );
}

// ------------------------------------------------------------------ states

function LoadingState() {
  return (
    <div className="space-y-4 sm:space-y-5" aria-busy="true" aria-label="Loading portfolio">
      <div className={`${card} h-[178px] px-4 py-4 sm:px-5 rail:h-[146px]`}>
        <span className="skeleton block h-3.5 w-20 rounded" />
        <span className="skeleton mt-2.5 block h-7 w-48 rounded" />
      </div>
      <div className="grid grid-cols-1 items-start gap-4 sm:gap-5 lg:grid-cols-2">
        {Array.from({ length: 2 }, (_, index) => (
          <div key={index} className={`${card} px-4 pb-2 pt-3.5 sm:px-5`}>
            <span className="skeleton block h-4 w-20 rounded" />
            <SkeletonRows />
          </div>
        ))}
      </div>
    </div>
  );
}
