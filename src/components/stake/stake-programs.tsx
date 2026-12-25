"use client";

import Link from "next/link";
import { useQueries } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useAccount } from "wagmi";

import { card } from "@/components/pools/pool-parts";
import { useUsdcPrices } from "@/components/pools/use-usdc-prices";
import { valueOf } from "@/components/stake/stake-value";
import { StakeIcon } from "@/components/stake/stake-icon";
import { formatPercent, formatUsdc } from "@/lib/format";
import { stakingQuery } from "@/lib/queries";
import { AETHER } from "@/swap/aetherLock";
import { STAKEABLES, stakingApr, type Stakeable } from "@/swap/aetherStaking";
import { usdcPriceOf } from "@/swap/poolPrices";

const REFRESH_MS = 15_000;

/** What can be staked, one row each, leading to its page. With only one of them open there is nothing to choose. */
export function StakePrograms({ current }: { current: Stakeable }) {
  const { address } = useAccount();
  const prices = useUsdcPrices();
  const reads = useQueries({ queries: STAKEABLES.map((what) => ({ ...stakingQuery(what, address), refetchInterval: REFRESH_MS })) });
  const open = STAKEABLES.flatMap((what, index) => (reads[index].data ? [{ what, staking: reads[index].data }] : []));
  if (open.length < 2) return null;

  return (
    <nav aria-label="What to stake" className={`${card} animate-rise mb-4 p-1.5 sm:mb-5`}>
      <ul className="space-y-0.5">
        {open.map(({ what, staking }) => {
          const total = prices ? valueOf(what, staking, staking.program.totalStaked, prices) : null;
          const apr = prices ? stakingApr(staking.program, valueOf(what, staking, staking.program.totalWeight, prices), usdcPriceOf(prices, AETHER)) : null;
          const loading = <span className="skeleton inline-block h-4 w-14 rounded align-middle" aria-label="Loading" />;
          // In USDC, as a number of pool tokens says nothing about what they are worth.
          const own = prices && staking.position?.staked ? valueOf(what, staking, staking.position.staked, prices) : null;
          return (
            <li key={what.id}>
              <Link
                href={what.href}
                aria-current={what.id === current.id ? "page" : undefined}
                className="grid min-h-[56px] grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 rounded-field px-3 py-2 transition-colors hover:bg-inset aria-[current=page]:bg-inset rail:grid-cols-[minmax(0,1.4fr)_repeat(3,minmax(0,1fr))] sm:px-3.5"
              >
                <span className="flex min-w-0 items-center gap-3">
                  <span className="flex w-11 shrink-0">
                    <StakeIcon what={what} />
                  </span>
                  <span className="min-w-0">
                    <span className="block truncate text-[14px] font-medium text-ink">{what.name}</span>
                    <span className="block truncate text-[13px] text-ink-2">Earn {AETHER.symbol}</span>
                  </span>
                </span>
                <Cell label="APR">{!prices ? loading : apr === null ? "—" : formatPercent(apr)}</Cell>
                <Cell label="Total staked" wide>
                  {!prices ? loading : total === null ? "—" : `${formatUsdc(total)} USDC`}
                </Cell>
                <Cell label="Your stake" wide>
                  {!prices ? loading : own === null ? "—" : `${formatUsdc(own)} USDC`}
                </Cell>
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

/** `wide` ones are left out on a phone, where the page below has them. */
function Cell({ label, wide = false, children }: { label: string; wide?: boolean; children: ReactNode }) {
  return (
    <span className={`min-w-0 text-right ${wide ? "hidden rail:block" : ""}`}>
      <span className="block text-[12px] text-ink-2">{label}</span>
      <span className="nums block truncate text-[14px] text-ink">{children}</span>
    </span>
  );
}
