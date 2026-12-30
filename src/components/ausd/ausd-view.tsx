"use client";

import { useQuery } from "@tanstack/react-query";
import { formatUnits } from "viem";
import { useAccount } from "wagmi";

import { AusdForm } from "@/components/ausd/ausd-form";
import { card, outlineButton } from "@/components/pools/pool-parts";
import { ContractLink, FactRow } from "@/components/ui/detail-row";
import { TokenIcon } from "@/components/ui/token-icon";
import { formatAmount, shortenAddress } from "@/lib/format";
import { ausdHoldingsQuery, ausdReserveQuery } from "@/lib/queries";
import { AUSD, USDC, type AusdHoldings, type AusdReserve } from "@/swap/aetherUsd";

const REFRESH_MS = 30_000;

/** Both are dollars with the same decimals, so one reading serves either. */
const dollars = (amount: bigint) => formatAmount(Number(formatUnits(amount, AUSD.decimals)), { roundDown: true });

export function AusdView() {
  const { address } = useAccount();
  const reserve = useQuery({ ...ausdReserveQuery(), refetchInterval: REFRESH_MS });
  const holdings = useQuery({ ...ausdHoldingsQuery(address), enabled: Boolean(address && reserve.data), refetchInterval: REFRESH_MS });

  if (reserve.isPending) return <LoadingState />;
  if (reserve.data === undefined) {
    return (
      <section className={`${card} px-5 py-12 text-center`}>
        <p className="text-[14px] text-ink-2">aUSD could not be read from the RPC.</p>
        <button type="button" onClick={() => reserve.refetch()} className={`${outlineButton} mt-4`}>
          Try again
        </button>
      </section>
    );
  }
  if (!reserve.data) {
    return (
      <section className={`${card} px-5 py-12 text-center`}>
        <p className="text-[14px] text-ink-2">aUSD is not available right now.</p>
      </section>
    );
  }

  const held = holdings.data ?? null;
  return (
    <div className="animate-rise grid grid-cols-1 items-start gap-4 sm:gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,440px)] lg:grid-rows-[auto_1fr]">
      <section className={`${card} min-w-0 p-4 sm:p-5 lg:col-start-2 lg:row-span-2 lg:row-start-1`}>
        <AusdForm key={address ?? "none"} holdings={held} paused={reserve.data.paused} />
      </section>
      <BalanceSection holdings={held} loading={Boolean(address) && holdings.isPending} failed={holdings.isError && !held} onRetry={() => holdings.refetch()} />
      <ReserveSection supply={reserve.data.supply} reserve={reserve.data.reserve} />
    </div>
  );
}

function BalanceSection({ holdings, loading, failed, onRetry }: { holdings: AusdHoldings | null; loading: boolean; failed: boolean; onRetry: () => void }) {
  const figure = (amount: bigint | undefined) => {
    if (loading) return <span className="skeleton inline-block h-6 w-24 rounded align-middle" aria-label="Loading" />;
    return amount === undefined ? "—" : dollars(amount);
  };
  return (
    <section className={`${card} min-w-0 p-4 sm:p-5 lg:col-start-1 lg:row-start-1`}>
      <h2 className="text-[15px] font-semibold tracking-tight">Your balance</h2>
      {failed ? (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
          <p className="text-[13px] text-ink-2">Your balance could not be read from the RPC.</p>
          <button type="button" onClick={onRetry} className={outlineButton}>
            Try again
          </button>
        </div>
      ) : (
        <dl className="mt-3 grid grid-cols-2 gap-4">
          {[
            { token: AUSD, amount: holdings?.ausd },
            { token: USDC, amount: holdings?.usdc },
          ].map(({ token, amount }) => (
            <div key={token.symbol} className="min-w-0">
              <dt className="flex items-center gap-1.5 text-[13px] text-ink-2">
                <TokenIcon token={token} size="sm" />
                {token.symbol}
              </dt>
              <dd className="nums mt-0.5 truncate text-[22px] font-semibold tracking-[-0.02em] text-ink sm:text-[26px]">{figure(amount)}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

function ReserveSection({ supply, reserve }: Pick<AusdReserve, "supply" | "reserve">) {
  return (
    <section className={`${card} min-w-0 px-4 pb-2 pt-3.5 sm:px-5 lg:col-start-1 lg:row-start-2`}>
      <h2 className="text-[15px] font-semibold tracking-tight">Reserve</h2>
      <dl className="mt-2 divide-y divide-line text-[13px]">
        <FactRow label="In circulation">
          {dollars(supply)} {AUSD.symbol}
        </FactRow>
        <FactRow label="Held for it">
          {dollars(reserve)} {USDC.symbol}
        </FactRow>
        <FactRow label="Contract">
          <ContractLink address={AUSD.address}>{shortenAddress(AUSD.address)}</ContractLink>
        </FactRow>
      </dl>
    </section>
  );
}

function LoadingState() {
  return (
    <div className="grid grid-cols-1 gap-4 sm:gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,440px)]" aria-label="Loading">
      <div className="space-y-4 sm:space-y-5">
        <div className={`${card} skeleton h-[118px]`} />
        <div className={`${card} skeleton h-[170px]`} />
      </div>
      <div className={`${card} skeleton h-[270px]`} />
    </div>
  );
}
