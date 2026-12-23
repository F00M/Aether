"use client";

import Link from "next/link";
import { useAccount } from "wagmi";

import { AetherMark } from "@/components/brand";
import { ConnectWallet } from "@/components/connect-wallet";
import { SiteMenu } from "@/components/site-nav";
import { ThemeToggle } from "@/components/theme-toggle";

/** The bar over every page: the wallet, and on a phone the way into the menu. */
export function SiteHeader() {
  return (
    // Solid, not frosted: a backdrop blur on a sticky bar re-blurs the page under it on every
    // scrolled frame.
    <header className="sticky top-0 z-30 border-b border-line bg-canvas">
      <div className="flex h-14 items-center gap-1 px-4 rail:h-16 rail:px-5">
        <SiteMenu />
        <Link href="/" className="pressable flex h-11 items-center gap-2 rail:hidden">
          <AetherMark size={22} />
          <span className="text-[18px] font-semibold tracking-[-0.02em]">Aether</span>
        </Link>

        <div className="ml-auto flex items-center gap-2">
          <NetworkPill />
          <span className="hidden rail:block">
            <ThemeToggle />
          </span>
          <ConnectWallet />
        </div>
      </div>
    </header>
  );
}

/** Which network the app is on — until a wallet is connected, when its own chain button says so. */
function NetworkPill() {
  const { isConnected } = useAccount();
  if (isConnected) return null;
  return (
    <span className="hidden items-center gap-2 rounded-full border border-line bg-surface px-3 py-1.5 text-[13px] text-ink-2 sm:flex">
      <span className="size-[7px] rounded-full bg-accent" />
      Sepolia
    </span>
  );
}
