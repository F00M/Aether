import { TokenIcon } from "@/components/ui/token-icon";
import type { Stakeable } from "@/swap/aetherStaking";

/** The icon of what is staked: for a pool's token, those of its two. */
export function StakeIcon({ what, size = "md" }: { what: Stakeable; size?: "sm" | "md" }) {
  return (
    <span className="flex shrink-0 items-center">
      {what.made.map((token, index) => (
        <TokenIcon key={token.address} token={token} size={size} className={index ? "-ml-2 rounded-full ring-2 ring-surface" : ""} />
      ))}
    </span>
  );
}
