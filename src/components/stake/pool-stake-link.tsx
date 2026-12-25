"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";

import { amountText } from "@/components/stake/stake-transaction";
import { stakingQuery } from "@/lib/queries";
import { AETHER } from "@/swap/aetherLock";
import { LP_STAKING, madeOf } from "@/swap/aetherStaking";

/** On the page of the pool whose tokens can be staked: the way there. A stake is no position in the wallet, so it is named here. */
export function PoolStakeLink({ poolId, account }: { poolId: string; account: `0x${string}` | undefined }) {
  const stakeable = poolId.toLowerCase() === LP_STAKING.token.address.toLowerCase();
  const { data } = useQuery({ ...stakingQuery(LP_STAKING, account), enabled: stakeable, staleTime: 30_000 });
  if (!stakeable || !data) return null;
  const staked = data.position?.staked ?? 0n;
  return (
    <p className="nums mt-3.5 text-center text-[13px] text-ink-2">
      {staked > 0n
        ? `${madeOf(LP_STAKING, data, staked)
            .map(({ token, amount }) => amountText(token, amount))
            .join(" + ")} staked · `
        : null}
      <Link href={LP_STAKING.href} className="underline decoration-line-2 underline-offset-2 transition-colors hover:text-accent">
        Stake LP tokens for {AETHER.symbol}
      </Link>
    </p>
  );
}
