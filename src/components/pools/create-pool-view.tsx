"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { AddLiquidityForm } from "@/components/pools/add-liquidity-form";
import { ETH, currentPrice, feeLabel, formatPriceValue, hasPrice, isListed, orientationOf } from "@/components/pools/pool-format";
import { MissingNote, PairIcons, PairTitle, TokenName, card, solidButton } from "@/components/pools/pool-parts";
import { tvlOf, unitOf } from "@/components/pools/pool-stats";
import { useUsdcPrices } from "@/components/pools/use-usdc-prices";
import { TokenSelector } from "@/components/swap/token-selector";
import { Segmented } from "@/components/ui/segmented";
import { TokenIcon } from "@/components/ui/token-icon";
import { sanitizeAmount } from "@/lib/amount-input";
import { formatFigure, formatUsdc } from "@/lib/format";
import { pairPoolsQuery, poolQuery } from "@/lib/queries";
import { V3_FEE_TIERS, isNative, type Pool, type PoolVersion } from "@/swap/liquidity";
import { V2_FEE } from "@/swap/liquidityV2";
import { emptyPool, pairFor, sqrtPriceOf, type FoundPool } from "@/swap/newPool";
import { usdcPriceOf } from "@/swap/poolPrices";
import type { Token } from "@/swap/types";

const VERSIONS = [
  { value: "v2", label: "V2" },
  { value: "v3", label: "V3" },
  { value: "v4", label: "V4" },
] as const;
const FEES = V3_FEE_TIERS.map(({ fee }) => fee);
const DEFAULT_FEE = 3000;
// The market price is an estimate from Sepolia's own pools: closer than this to it is as good as at it.
const FAR_OFF = 0.05;

/** A number the way it would be typed: no thousands separators, no exponent. */
const typed = (value: number) => value.toLocaleString("en-US", { useGrouping: false, maximumSignificantDigits: 6 });

/** How far a price is from the market's, given the share it is off by. */
const fromMarket = (away: number) => (away >= 1 ? `${formatFigure(1 + away)}x` : away > 0 ? `${Math.round(away * 100)}% above` : `${Math.min(99, Math.round(-away * 100))}% below`);

/**
 * Opens a pool: the two tokens, the version and fee it is to have, the price it starts at, and its
 * first deposit, all in one transaction. A pool that is already there is shown instead of made again.
 */
export function CreatePoolView() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [tokens, setTokens] = useState<[Token, Token | null]>([ETH, null]);
  const [version, setVersion] = useState<PoolVersion>("v3");
  const [tier, setTier] = useState(DEFAULT_FEE);
  // null while the price is still the market's.
  const [ownPrice, setOwnPrice] = useState<string | null>(null);
  const [picking, setPicking] = useState<0 | 1 | null>(null);
  // From the first signature on, the choices stay as they were signed for; once made, until the pool's own page is up.
  const [working, setWorking] = useState(false);
  const [made, setMade] = useState(false);
  const locked = working || made;
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);

  const [first, second] = tokens;
  const pair = second && pairFor(version, first, second);
  const fee = version === "v2" ? V2_FEE : tier;
  const found = useQuery({ ...pairPoolsQuery(version, pair), enabled: Boolean(pair), staleTime: 15_000 });
  const existing = found.data?.find((pool) => pool.fee === fee);
  // The pool being made here turns up in the reads before its own transaction is reported.
  const exists = Boolean(existing?.open) && !locked;

  const prices = useUsdcPrices();
  const orientation = pair && orientationOf({ token0: pair[0], token1: pair[1] });
  const worth = (token: Token) => (prices ? usdcPriceOf(prices, token) : undefined);
  const [baseWorth, quoteWorth] = orientation ? [worth(orientation.base), worth(orientation.quote)] : [];
  const market = baseWorth && quoteWorth ? baseWorth / quoteWorth : null;
  const price = ownPrice ?? (market ? typed(market) : "");
  const sqrtPriceX96 = pair && orientation ? sqrtPriceOf(price, pair, orientation.inverted) : null;
  const newPool = pair && sqrtPriceX96 ? emptyPool(version, pair, fee, sqrtPriceX96, existing?.id) : null;
  const away = market && sqrtPriceX96 ? Number(price) / market - 1 : 0;

  const pick = (side: 0 | 1, token: Token) => {
    setTokens(([a, b]) => {
      const other = side === 0 ? b : a;
      // The token on the other side trades places with this one.
      if (other && other.address.toLowerCase() === token.address.toLowerCase()) return b ? [b, a] : [a, b];
      return side === 0 ? [token, b] : [a, token];
    });
    setOwnPrice(null);
  };

  const onCreated = (pool: Pool) => {
    // The page it leads to reads the chain, and an endpoint that is a block behind does not know the
    // pool yet: this is what it goes by until one does.
    queryClient.setQueryData(poolQuery(pool.id).queryKey, pool);
    setMade(true);
    if (shown.current) router.push(`/pools/${pool.id}`);
  };

  return (
    <div className="grid grid-cols-1 items-start gap-4 sm:gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,440px)]">
      <fieldset disabled={locked} className={`${card} min-w-0 space-y-5 p-4 transition-opacity sm:p-5 ${locked ? "opacity-60" : ""}`}>
        <Choice label="Tokens">
          <div className="grid grid-cols-2 gap-2 sm:gap-3">
            {([0, 1] as const).map((side) => (
              <TokenPick key={side} token={tokens[side]} onClick={() => setPicking(side)} />
            ))}
          </div>
          {second && !pair ? <Warning>{isNative(first) || isNative(second) ? `A ${version.toUpperCase()} pool holds ETH as WETH, so these two are the same token there.` : "Pick two different tokens."}</Warning> : null}
        </Choice>

        <Choice label="Uniswap version">
          <Segmented label="Uniswap version" value={version} onChange={setVersion} options={VERSIONS} />
        </Choice>

        <Choice label="Fee">
          {version === "v2" ? (
            <p className="nums rounded-field border border-line px-3.5 py-2.5 text-[14px] font-medium text-ink">{feeLabel(V2_FEE)}</p>
          ) : (
            <div role="group" aria-label="Fee" className="grid grid-cols-2 gap-2 wide:grid-cols-4">
              {FEES.map((entry) => (
                <FeePick key={entry} fee={entry} chosen={entry === fee} pool={found.data?.find((pool) => pool.fee === entry)} known={Boolean(found.data)} onClick={() => setTier(entry)} />
              ))}
            </div>
          )}
        </Choice>

        {pair && orientation && !exists ? (
          <Choice
            label="Starting price"
            action={
              ownPrice !== null && market ? (
                <button type="button" onClick={() => setOwnPrice(null)} className="-my-2 py-2 text-[13px] font-medium text-accent transition-colors hover:text-accent-hover">
                  Use market price
                </button>
              ) : null
            }
          >
            <label className="flex items-center gap-3 rounded-field border border-line bg-inset px-3.5 py-3 focus-within:border-accent/60">
              <span className="shrink-0 text-[14px] text-ink-2">1 {orientation.base.symbol} =</span>
              <input
                aria-label={`Price of 1 ${orientation.base.symbol} in ${orientation.quote.symbol}`}
                value={price}
                onChange={(event) => {
                  const next = sanitizeAmount(event.target.value);
                  if (next !== null) setOwnPrice(next);
                }}
                placeholder="0.0"
                inputMode="decimal"
                autoComplete="off"
                className="amount-input min-w-0 flex-1 bg-transparent text-right text-[22px] outline-none placeholder:text-ink-3"
              />
              <span className="flex shrink-0 items-center gap-1.5 text-[14px] font-medium">
                <TokenIcon token={orientation.quote} size="sm" />
                {orientation.quote.symbol}
              </span>
            </label>
            {Number(price) > 0 && !sqrtPriceX96 ? (
              <Warning>This price is too far out for a pool. Check the number.</Warning>
            ) : market && Math.abs(away) > FAR_OFF ? (
              <Warning>
                This is {fromMarket(away)} the market price of about {formatPriceValue(market)} {orientation.quote.symbol}. Traders can take the difference out of your deposit.
              </Warning>
            ) : prices && !market ? (
              <p className="mt-2 text-[13px] leading-relaxed text-ink-2">No pool says what this pair is worth, so the price is yours to set.</p>
            ) : null}
          </Choice>
        ) : null}
      </fieldset>

      {pair ? (
        found.isError && !found.data ? (
          <MissingNote what="The pools this pair already has" onRetry={() => void found.refetch()} />
        ) : !found.data ? (
          <span className="skeleton h-[420px] rounded-card" aria-busy="true" aria-label="Looking for this pool" />
        ) : existing && exists ? (
          <ExistingPool pool={existing} />
        ) : newPool ? (
          <section className={`${card} min-w-0 p-4 sm:p-5`}>
            <h2 className="mb-5 flex items-center gap-3">
              <PairIcons pool={newPool} />
              <PairTitle pool={newPool} />
            </h2>
            <AddLiquidityForm
              key={`${version}-${fee}-${pair[0].address}-${pair[1].address}`}
              pool={newPool}
              profile={undefined}
              owned={0n}
              startInEth={isNative(first) || Boolean(second && isNative(second))}
              onWorking={setWorking}
              onCreated={onCreated}
            />
          </section>
        ) : null
      ) : null}

      {picking !== null ? <TokenSelector selected={tokens[picking]} onSelect={(token) => pick(picking, token)} onClose={() => setPicking(null)} /> : null}
    </div>
  );
}

function Choice({ label, action, children }: { label: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-2 flex items-center justify-between gap-3">
        <h2 className="text-[13px] font-medium text-ink-2">{label}</h2>
        {action}
      </div>
      {children}
    </div>
  );
}

function Warning({ children }: { children: React.ReactNode }) {
  return <p className="mt-2 rounded-field border border-warn/25 bg-warn/8 px-3 py-2 text-[13px] leading-relaxed text-warn">{children}</p>;
}

function TokenPick({ token, onClick }: { token: Token | null; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`pressable flex h-14 min-w-0 items-center gap-2.5 rounded-field border px-3 text-left text-[15px] font-medium ${
        token ? "border-line bg-inset text-ink hover:border-line-2" : "border-transparent bg-ink text-on-fill hover:bg-ink/88"
      }`}
    >
      {token ? <TokenIcon token={token} size="lg" /> : null}
      <span className="min-w-0 flex-1 truncate">{token ? isListed(token) ? token.symbol : <TokenName token={token} /> : "Select token"}</span>
      <svg width="12" height="12" viewBox="0 0 10 10" fill="none" aria-hidden="true" className="shrink-0">
        <path d="M2.5 4 5 6.5 7.5 4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  );
}

/** A fee tier, and once the pair is known, whether it has a pool at that fee. */
function FeePick({ fee, chosen, pool, known, onClick }: { fee: number; chosen: boolean; pool: FoundPool | undefined; known: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={chosen}
      onClick={onClick}
      className={`pressable rounded-field border px-3.5 py-2.5 text-left ${chosen ? "border-accent bg-accent-wash" : "border-line hover:border-line-2"}`}
    >
      <span className="nums block text-[14px] font-medium text-ink">{feeLabel(fee)}</span>
      <span className="block text-[12px] text-ink-2">{known ? (pool?.open ? "Exists" : "Not created") : "\u00a0"}</span>
    </button>
  );
}

/** The pool that is already there, and the way to it. */
function ExistingPool({ pool: { id } }: { pool: FoundPool }) {
  const { data: pool } = useQuery(poolQuery(id));
  const prices = useUsdcPrices();
  const orientation = pool && orientationOf(pool);
  const unit = pool && orientation && prices ? unitOf(pool, orientation, prices) : null;
  const tvl = pool && unit ? tvlOf(pool, unit) : null;

  return (
    <section className={`${card} min-w-0 p-4 sm:p-5`}>
      <h2 className="text-[15px] font-semibold tracking-tight">This pool already exists</h2>
      {pool && orientation ? (
        <>
          <div className="mt-4 flex items-center gap-3">
            <PairIcons pool={pool} />
            <PairTitle pool={pool} />
          </div>
          <dl className="mt-4 space-y-2 rounded-field border border-line px-3.5 py-2.5 text-[13px]">
            <div className="flex items-center justify-between gap-3">
              <dt className="text-ink-2">Current price</dt>
              <dd className="nums text-ink">{hasPrice(pool, orientation) ? `1 ${orientation.base.symbol} = ${formatPriceValue(currentPrice(pool, orientation))} ${orientation.quote.symbol}` : "—"}</dd>
            </div>
            <div className="flex items-center justify-between gap-3">
              <dt className="text-ink-2">TVL</dt>
              <dd className="nums text-ink">{tvl === null || !unit ? "—" : `≈ ${unit.symbol === "USDC" ? formatUsdc(tvl) : formatFigure(tvl)} ${unit.symbol}`}</dd>
            </div>
          </dl>
        </>
      ) : null}
      <Link href={`/pools/${id}`} className={`${solidButton} mt-4 flex w-full items-center justify-center`}>
        Open pool
      </Link>
    </section>
  );
}
