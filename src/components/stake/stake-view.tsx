"use client";

import { useQuery } from "@tanstack/react-query";
import { formatUnits } from "viem";
import { useAccount } from "wagmi";

import { accentButton, card, outlineButton } from "@/components/pools/pool-parts";
import { TxNotice } from "@/components/pools/tx-state";
import { useUsdcPrices } from "@/components/pools/use-usdc-prices";
import { StakeForm } from "@/components/stake/stake-form";
import { rewardText, stakedText, useStakingTransaction } from "@/components/stake/stake-transaction";
import { ContractLink, FactRow, Figure } from "@/components/ui/detail-row";
import { formatPercent, formatWhen, shortenAddress } from "@/lib/format";
import { stakingQuery } from "@/lib/queries";
import { AETHER } from "@/swap/aetherLock";
import { DAY_SECONDS, STAKING_ADDRESS, stakingApr, type StakingPosition, type StakingProgram } from "@/swap/aetherStaking";
import { usdcPriceOf } from "@/swap/poolPrices";

const REFRESH_MS = 15_000;

export function StakeView() {
  const { address } = useAccount();
  const staking = useQuery({
    ...stakingQuery(address),
    refetchInterval: REFRESH_MS,
    // Another wallet changes only the position: the rest stays on screen while that is read.
    placeholderData: (previous) => previous && { ...previous, position: null },
  });

  if (staking.isPending) return <LoadingState />;
  if (staking.data === undefined) {
    return (
      <section className={`${card} px-5 py-12 text-center`}>
        <p className="text-[14px] text-ink-2">Staking could not be read from the RPC.</p>
        <button type="button" onClick={() => staking.refetch()} className={`${outlineButton} mt-4`}>
          Try again
        </button>
      </section>
    );
  }
  if (!staking.data) {
    return (
      <section className={`${card} px-5 py-12 text-center`}>
        <p className="text-[14px] text-ink-2">Staking is not available right now.</p>
      </section>
    );
  }

  const { program, position } = staking.data;
  return (
    <div className="animate-rise grid grid-cols-1 items-start gap-4 sm:gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,440px)] lg:grid-rows-[auto_1fr]">
      <section className={`${card} min-w-0 p-4 sm:p-5 lg:col-start-2 lg:row-span-2 lg:row-start-1`}>
        <StakeForm key={address ?? "none"} staking={staking.data} />
      </section>
      <PositionSection key={`position-${address ?? "none"}`} position={position} loading={Boolean(address) && !position} />
      <RewardsSection program={program} />
    </div>
  );
}

function PositionSection({ position, loading }: { position: StakingPosition | null; loading: boolean }) {
  const { tx, busy, wrongNetwork, claim } = useStakingTransaction();
  const figure = (value: string | undefined) => {
    if (loading) return <span className="skeleton inline-block h-6 w-24 rounded align-middle" aria-label="Loading" />;
    return value ?? "—";
  };
  return (
    <section className={`${card} min-w-0 p-4 sm:p-5 lg:col-start-1 lg:row-start-1`}>
      <h2 className="text-[15px] font-semibold tracking-tight">Your stake</h2>
      <dl className="mt-3 grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Figure label="Staked">{figure(position ? stakedText(position.staked) : undefined)}</Figure>
        <Figure label="Earned">{figure(position ? rewardText(position.earned) : undefined)}</Figure>
      </dl>
      {position && (position.earned > 0n || busy) ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => claim(position.earned)}
          className={`${accentButton} mt-4 disabled:cursor-not-allowed disabled:bg-inset-2 disabled:text-ink-3`}
        >
          {wrongNetwork ? "Switch to Sepolia" : `Claim ${AETHER.symbol}`}
        </button>
      ) : null}
      {tx.kind === "idle" ? null : (
        <div className="mt-3">
          <TxNotice state={tx} />
        </div>
      )}
    </section>
  );
}

function RewardsSection({ program }: { program: StakingProgram }) {
  const prices = useUsdcPrices();
  const apr = stakingApr(program, prices ? usdcPriceOf(prices, AETHER) : undefined);
  const running = program.left > 0n;
  const days = running ? Number(formatUnits(program.left / program.perSecond, 0)) / Number(DAY_SECONDS) : 0;

  return (
    <section className={`${card} min-w-0 px-4 pb-2 pt-3.5 sm:px-5 lg:col-start-1 lg:row-start-2`}>
      <h2 className="text-[15px] font-semibold tracking-tight">Rewards</h2>
      <dl className="mt-2 divide-y divide-line text-[13px]">
        <FactRow label="APR">
          {!prices && running ? <span className="skeleton inline-block h-4 w-14 rounded align-middle" aria-label="Loading" /> : apr === null ? "—" : formatPercent(apr)}
        </FactRow>
        <FactRow label="Paid a day">{rewardText(program.perSecond * DAY_SECONDS)}</FactRow>
        <FactRow label="Total staked">{stakedText(program.totalStaked)}</FactRow>
        <FactRow label="Left to pay">{rewardText(program.left)}</FactRow>
        {program.ends > 0 ? (
          <FactRow label={running ? "Ends" : "Ended"}>
            {running && program.totalStaked === 0n ? `${Math.round(days)} days after the first stake` : formatWhen(program.ends * 1000)}
          </FactRow>
        ) : null}
        <FactRow label="Contract">
          <ContractLink address={STAKING_ADDRESS}>{shortenAddress(STAKING_ADDRESS)}</ContractLink>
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
        <div className={`${card} skeleton h-[290px]`} />
      </div>
      <div className={`${card} skeleton h-[270px]`} />
    </div>
  );
}
