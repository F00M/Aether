"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { erc20Abi, formatUnits, parseUnits } from "viem";
import { useAccount, useReadContract } from "wagmi";

import { card } from "@/components/pools/pool-parts";
import { TxNotice } from "@/components/pools/tx-state";
import { rewardText, useStakingTransaction } from "@/components/stake/stake-transaction";
import { AmountField } from "@/components/ui/amount-field";
import { DetailRow } from "@/components/ui/detail-row";
import { TokenIcon } from "@/components/ui/token-icon";
import { useNow } from "@/hooks/useNow";
import { formatWhen } from "@/lib/format";
import { ownerQuery } from "@/lib/queries";
import { AETHER } from "@/swap/aetherLock";
import { DAY_SECONDS, fundedWith, leastFunding, type Stakeable, type Staking } from "@/swap/aetherStaking";

/**
 * Adds to the rewards. Shown to Aether's owner alone, who pays for them: the contract itself takes them
 * from anyone and gives them back to nobody, so this keeps a form out of the way rather than guard it.
 */
export function FundSection({ what, staking }: { what: Stakeable; staking: Staking }) {
  const { address } = useAccount();
  const owner = useQuery({ ...ownerQuery(), enabled: Boolean(address) });
  if (!address || owner.data?.toLowerCase() !== address.toLowerCase()) return null;
  return (
    <section className={`${card} animate-rise min-w-0 p-4 sm:p-5 lg:col-start-1 lg:row-start-3`}>
      <FundForm key={address} account={address} what={what} staking={staking} />
    </section>
  );
}

function FundForm({ account, what, staking: latest }: { account: `0x${string}`; what: Stakeable; staking: Staking }) {
  const { tx, busy, wrongNetwork, fund, reset } = useStakingTransaction(what);
  const now = useNow();
  const [text, setText] = useState("");
  // What the form went by when it was sent: once it is mined, the latest already has the amount in it.
  const [sent, setSent] = useState<Staking["program"] | null>(null);
  const program = sent ?? latest.program;
  const { data: balance } = useReadContract({ address: AETHER.address as `0x${string}`, abi: erc20Abi, functionName: "balanceOf", args: [account] });

  const amount = parseUnits(text || "0", AETHER.decimals);
  const short = balance !== undefined && amount > balance;
  // In whole AETHER, and up: what is shown has to be enough when it is typed in.
  const unit = 10n ** BigInt(AETHER.decimals);
  const least = ((leastFunding(what, program) + unit - 1n) / unit) * unit;
  const low = amount < least;
  const { perSecond, seconds } = fundedWith(program, amount);
  const inDays = (length: number) => Math.round(length / Number(DAY_SECONDS));
  const days = inDays(program.period);

  const type = (value: string) => {
    setText(value);
    reset();
  };
  const submit = async () => {
    setSent(latest.program);
    if (await fund(amount)) setText("");
    setSent(null);
  };

  const label = () => {
    if (wrongNetwork) return "Switch to Sepolia";
    if (amount === 0n) return "Enter an amount";
    if (short) return `Insufficient ${AETHER.symbol}`;
    if (low) return "Not enough while rewards are running";
    return "Add rewards";
  };
  const disabled = busy || (!wrongNetwork && (amount === 0n || short || low || balance === undefined));

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-[15px] font-semibold tracking-tight">Add rewards</h2>
        <p className="mt-0.5 text-[13px] text-ink-2">Only the owner&apos;s wallet sees this.</p>
      </div>

      <AmountField
        label="You add"
        token={AETHER}
        icon={<TokenIcon token={AETHER} size="sm" />}
        value={text}
        onChange={type}
        available={balance === undefined ? null : { label: "Balance", amount: balance }}
        disabled={busy}
      />

      <dl className="space-y-2 text-[13px]">
        <DetailRow label="Paid a day">{amount === 0n ? "—" : rewardText(perSecond * DAY_SECONDS)}</DetailRow>
        <DetailRow label="Ends">
          {amount === 0n ? "—" : program.totalStaked === 0n ? `${inDays(seconds)} days after the first stake` : formatWhen(now + seconds * 1000)}
        </DetailRow>
      </dl>

      <div className="space-y-2 text-[13px] leading-relaxed text-ink-2">
        <p>
          {program.left === 0n
            ? `What you add is paid out over ${days} days.`
            : what.boosts
              ? `The daily amount never goes down: a small amount makes the rewards last longer, up to ${days} days from now, and a larger one raises it.`
              : `What is left and what you add are paid out over a new ${days} days.`}{" "}
          Rewards cannot be taken back.
        </p>
        {least > 0n ? (
          <p>
            The daily amount cannot go down while rewards are running, so it takes at least{" "}
            <button
              type="button"
              disabled={busy}
              onClick={() => type(formatUnits(least, AETHER.decimals))}
              className="nums underline decoration-line-2 underline-offset-2 transition-colors hover:text-accent"
            >
              {rewardText(least)}
            </button>{" "}
            right now, and more each day. {program.totalStaked === 0n ? "Once they have ended" : `After ${formatWhen(program.ends * 1000)}`}, any amount will do.
          </p>
        ) : null}
      </div>

      <div className="space-y-2.5">
        <TxNotice state={tx} />
        <button
          type="button"
          onClick={submit}
          disabled={disabled}
          className={`pressable h-[50px] w-full rounded-field text-[15px] font-medium ${disabled ? "cursor-not-allowed bg-inset-2 text-ink-3" : "bg-ink text-on-fill hover:bg-ink/88"}`}
        >
          {label()}
        </button>
      </div>
    </div>
  );
}
