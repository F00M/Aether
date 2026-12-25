"use client";

import { useQuery } from "@tanstack/react-query";
import { formatUnits } from "viem";
import { useAccount } from "wagmi";

import { accentButton, card, outlineButton } from "@/components/pools/pool-parts";
import { TxNotice } from "@/components/pools/tx-state";
import { useNow } from "@/hooks/useNow";
import { useUsdcPrices } from "@/components/pools/use-usdc-prices";
import { FundSection } from "@/components/stake/fund-form";
import { LockHint } from "@/components/stake/lock-hint";
import { StakeForm } from "@/components/stake/stake-form";
import { StakePrograms } from "@/components/stake/stake-programs";
import { amountText, boostText, rewardText, useStakingTransaction } from "@/components/stake/stake-transaction";
import { valueOf } from "@/components/stake/stake-value";
import { ContractLink, DetailRow, FactRow, Figure } from "@/components/ui/detail-row";
import { formatPercent, formatUsdc, formatWhen, shortenAddress } from "@/lib/format";
import { stakingQuery } from "@/lib/queries";
import { AETHER } from "@/swap/aetherLock";
import { boostOf, DAY_SECONDS, FULL_BOOST, madeOf, STAKEABLES, stakingApr, type Stakeable, type Staking, type StakingPosition, type StakingProgram } from "@/swap/aetherStaking";
import { usdcPriceOf } from "@/swap/poolPrices";

const REFRESH_MS = 15_000;

export function StakeView({ id }: { id: Stakeable["id"] }) {
  const what = STAKEABLES.find((entry) => entry.id === id)!;
  return (
    <>
      <StakePrograms current={what} />
      <StakeProgram what={what} />
    </>
  );
}

function StakeProgram({ what }: { what: Stakeable }) {
  const { address } = useAccount();
  const staking = useQuery({
    ...stakingQuery(what, address),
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

  const { position, upgrade } = staking.data;
  return (
    <>
      {upgrade ? <UpgradeNotice {...upgrade} /> : null}
      <div className="animate-rise grid grid-cols-1 items-start gap-4 sm:gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,440px)] lg:grid-rows-[auto_auto_1fr]">
        <section className={`${card} min-w-0 p-4 sm:p-5 lg:col-start-2 lg:row-span-3 lg:row-start-1`}>
          <StakeForm key={address ?? "none"} what={what} staking={staking.data} />
        </section>
        <PositionSection key={`position-${address ?? "none"}`} what={what} staking={staking.data} loading={Boolean(address) && !position} />
        <RewardsSection what={what} staking={staking.data} />
        <FundSection what={what} staking={staking.data} />
      </div>
    </>
  );
}

/** New code is waiting to take over the contract that holds the stakes: from when, and what it is. */
function UpgradeNotice({ code, readyAt }: { code: `0x${string}`; readyAt: number }) {
  const ready = useNow() >= readyAt * 1000;
  return (
    <section role="status" className={`${card} animate-rise mb-4 px-4 py-3.5 text-[13px] leading-relaxed text-ink-2 sm:mb-5 sm:px-5`}>
      <span className="font-medium text-ink">Contract update:</span> <ContractLink address={code}>new code</ContractLink>{" "}
      {ready ? "can take over this contract at any time now." : `can take over this contract from ${formatWhen(readyAt * 1000)}.`} Your stake and rewards stay in place, and you can unstake
      at any time before.
    </section>
  );
}

function PositionSection({ what, staking, loading }: { what: Stakeable; staking: Staking; loading: boolean }) {
  const { tx, busy, wrongNetwork, claim, updateBoost } = useStakingTransaction(what);
  const { position } = staking;
  const worth =
    what.made.length > 1 && position && position.staked > 0n
      ? `Worth ${madeOf(what, staking, position.staked)
          .map(({ token, amount }) => amountText(token, amount))
          .join(" + ")}`
      : undefined;
  const figure = (value: string | undefined) => {
    if (loading) return <span className="skeleton inline-block h-6 w-24 rounded align-middle" aria-label="Loading" />;
    return value ?? "—";
  };
  return (
    <section className={`${card} min-w-0 p-4 sm:p-5 lg:col-start-1 lg:row-start-1`}>
      <h2 className="text-[15px] font-semibold tracking-tight">Your stake</h2>
      <dl className="mt-3 grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Figure label="Staked" note={worth}>
          {figure(position ? amountText(what.token, position.staked) : undefined)}
        </Figure>
        <Figure label="Earned">{figure(position ? rewardText(position.earned) : undefined)}</Figure>
      </dl>
      {what.boosts && position && position.staked > 0n ? (
        <Boost position={position} program={staking.program} busy={busy} onUpdate={wrongNetwork ? undefined : updateBoost} />
      ) : null}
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

/** What the stake counts for. Locked AETHER is only counted when the stake is touched, so the two can differ. */
function Boost({
  position,
  program,
  busy,
  onUpdate,
}: {
  position: StakingPosition;
  program: StakingProgram;
  busy: boolean;
  /** Not there on another network, where the section's own button switches first. */
  onUpdate?: (boost: string) => void;
}) {
  const { staked, locked, weight } = position;
  const counted = boostText(boostOf(staked, weight.counted));
  const current = boostText(boostOf(staked, weight.current));
  return (
    <div className="mt-4 space-y-2 border-t border-line pt-3.5 text-[13px]">
      <dl>
        <DetailRow label="Boost">{counted}</DetailRow>
      </dl>
      {counted === current ? (
        <LockHint program={program} staked={staked} locked={locked} />
      ) : (
        <p className="nums leading-relaxed text-ink-2">
          Your locked {AETHER.symbol} now gives {current}.{" "}
          {weight.current < weight.counted ? (
            "The boost follows within the hour."
          ) : onUpdate ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => onUpdate(current)}
              className="underline decoration-line-2 underline-offset-2 transition-colors hover:text-accent disabled:cursor-not-allowed disabled:text-ink-3"
            >
              Update boost
            </button>
          ) : null}
        </p>
      )}
    </div>
  );
}

function RewardsSection({ what, staking }: { what: Stakeable; staking: Staking }) {
  const { program } = staking;
  const prices = useUsdcPrices();
  const total = prices ? valueOf(what, staking, program.totalStaked, prices) : null;
  const apr = stakingApr(program, prices ? valueOf(what, staking, program.totalWeight, prices) : null, prices ? usdcPriceOf(prices, AETHER) : undefined);
  const aprText = (value: number | null) =>
    !prices && running ? <span className="skeleton inline-block h-4 w-14 rounded align-middle" aria-label="Loading" /> : value === null ? "—" : formatPercent(value);
  const running = program.left > 0n;
  const days = running ? Number(formatUnits(program.left / program.perSecond, 0)) / Number(DAY_SECONDS) : 0;

  return (
    <section className={`${card} min-w-0 px-4 pb-2 pt-3.5 sm:px-5 lg:col-start-1 lg:row-start-2`}>
      <h2 className="text-[15px] font-semibold tracking-tight">Rewards</h2>
      <dl className="mt-2 divide-y divide-line text-[13px]">
        <FactRow label="APR">{aprText(apr)}</FactRow>
        {what.boosts ? <FactRow label={`APR with a ${boostText(FULL_BOOST)} boost`}>{aprText(apr === null ? null : apr * FULL_BOOST)}</FactRow> : null}
        <FactRow label="Paid a day">{rewardText(program.perSecond * DAY_SECONDS)}</FactRow>
        <FactRow label="Total staked">
          {amountText(what.token, program.totalStaked)}
          {what.made.length > 1 && total !== null ? <span className="text-ink-2"> ≈ {formatUsdc(total)} USDC</span> : null}
        </FactRow>
        <FactRow label="Left to pay">{rewardText(program.left)}</FactRow>
        {program.ends > 0 ? (
          <FactRow label={running ? "Ends" : "Ended"}>
            {running && program.totalStaked === 0n ? `${Math.round(days)} days after the first stake` : formatWhen(program.ends * 1000)}
          </FactRow>
        ) : null}
        <FactRow label="Contract">
          <ContractLink address={what.contract}>{shortenAddress(what.contract)}</ContractLink>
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
