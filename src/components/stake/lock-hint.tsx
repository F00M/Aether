import Link from "next/link";
import { formatUnits } from "viem";

import { boostText } from "@/components/stake/stake-transaction";
import { formatAmount } from "@/lib/format";
import { AETHER } from "@/swap/aetherLock";
import { FULL_BOOST, lockForFullBoost, type StakingProgram } from "@/swap/aetherStaking";

/** How much more AETHER to lock for a stake to get the full boost, leading to where that is done. Nothing once it has it, or while there is no stake to go by. */
export function LockHint({ program, staked, locked }: { program: StakingProgram; staked: bigint; locked: bigint }) {
  const missing = lockForFullBoost(program, staked, locked);
  // In whole AETHER, and up: what is shown has to be enough when it is locked.
  const amount = formatAmount(Math.ceil(Number(formatUnits(missing, AETHER.decimals))));
  if (missing === 0n && (staked > 0n || locked > 0n)) return null;
  return (
    <p className="text-[13px] leading-relaxed text-ink-2">
      <Link href="/lock" className="nums underline decoration-line-2 underline-offset-2 transition-colors hover:text-accent">
        {staked > 0n ? `Lock ${amount}${locked > 0n ? " more" : ""} ${AETHER.symbol}` : `Lock ${AETHER.symbol}`}
      </Link>{" "}
      {staked > 0n ? `for the full ${boostText(FULL_BOOST)} boost.` : `to raise your share of the rewards, up to ${boostText(FULL_BOOST)}.`}
    </p>
  );
}
