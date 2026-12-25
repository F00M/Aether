"use client";

import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { useAccount } from "wagmi";

import { AetherMark } from "@/components/brand";
import { ThemeToggle } from "@/components/theme-toggle";

const PAGES: { label: string; href: string; icon: ReactNode }[] = [
  { label: "Swap", href: "/", icon: <path d="M4 7.5h11.5M12.5 4l3.5 3.5L12.5 11M16 12.5H4.5M7.5 9 4 12.5 7.5 16" /> },
  { label: "Pools", href: "/pools", icon: <path d="M10 2.8c2.7 3 4.9 5.6 4.9 8.6a4.9 4.9 0 0 1-9.8 0c0-3 2.2-5.6 4.9-8.6ZM10 13.8a2.4 2.4 0 0 0 2.4-2.4" /> },
  { label: "Lock", href: "/lock", icon: <path d="M6.6 8.8V6.4a3.4 3.4 0 0 1 6.8 0v2.4M5.6 8.8h8.8a1.4 1.4 0 0 1 1.4 1.4v5a1.4 1.4 0 0 1-1.4 1.4H5.6a1.4 1.4 0 0 1-1.4-1.4v-5a1.4 1.4 0 0 1 1.4-1.4ZM10 11.8v1.8" /> },
  { label: "aUSD", href: "/ausd", icon: <path d="M10 3.3a6.7 6.7 0 1 1 0 13.4 6.7 6.7 0 0 1 0-13.4ZM12.1 8.1c-.4-.7-1.2-1.1-2.1-1.1-1.2 0-2.1.6-2.1 1.5 0 2.1 4.3 1 4.3 3.1 0 .9-1 1.5-2.2 1.5-1 0-1.8-.4-2.2-1.1M10 5.9V7M10 13.1v1.1" /> },
  { label: "Stake", href: "/stake", icon: <path d="M10 3.4 16.4 6.7 10 10 3.6 6.7ZM3.6 10 10 13.3 16.4 10M3.6 13.3 10 16.6 16.4 13.3" /> },
  { label: "Portfolio", href: "/portfolio", icon: <path d="M15 6.6V5.2a1.4 1.4 0 0 0-1.4-1.4H5a1.4 1.4 0 0 0 0 2.8h9.9a1.4 1.4 0 0 1 1.4 1.4v6.8a1.4 1.4 0 0 1-1.4 1.4H5a1.4 1.4 0 0 1-1.4-1.4V5.2M13.2 11.4h.01" /> },
  { label: "Stats", href: "/stats", icon: <path d="M4 16.2v-5M10 16.2V3.8M16 16.2V8" /> },
];

/** The menu beside every page wider than a phone: an icon with its name under it. */
export function SiteRail() {
  return (
    <aside className="fixed inset-y-0 left-0 z-40 hidden w-[76px] flex-col items-center border-r border-line bg-canvas rail:flex">
      <Link href="/" aria-label="Aether home" className="pressable flex h-16 w-full items-center justify-center">
        <AetherMark size={24} />
      </Link>
      <PageLinks layout="rail" />
    </aside>
  );
}

// How long the panel takes to leave; matches .drawer-closing in globals.css.
const CLOSE_MS = 180;

/** On a phone the same menu waits behind a button and slides in from the side. */
export function SiteMenu() {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => {
    setOpen(false);
    button.current?.focus({ preventScroll: true });
  }, []);

  return (
    <>
      <button
        ref={button}
        type="button"
        aria-label="Open menu"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
        className="pressable -ml-2.5 flex size-11 items-center justify-center rounded-xl text-ink-2 hover:text-ink rail:hidden"
      >
        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <path d="M3.5 6.5h13M3.5 13.5h13" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      </button>
      {open ? <Drawer onClose={close} /> : null}
    </>
  );
}

function Drawer({ onClose }: { onClose: () => void }) {
  const panel = useRef<HTMLDivElement>(null);
  const [closing, setClosing] = useState(false);
  const leaving = useRef(false);

  const dismiss = useCallback(() => {
    if (leaving.current) return;
    leaving.current = true;
    setClosing(true);
    window.setTimeout(onClose, CLOSE_MS);
  }, [onClose]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") dismiss();
    };
    // Turned to landscape, a phone is wide enough for the rail: the panel has no place then.
    const wide = window.matchMedia("(min-width: 600px)");
    document.addEventListener("keydown", onKey);
    wide.addEventListener("change", onClose);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    panel.current?.focus();
    return () => {
      document.removeEventListener("keydown", onKey);
      wide.removeEventListener("change", onClose);
      document.body.style.overflow = previousOverflow;
    };
  }, [dismiss, onClose]);

  return createPortal(
    <div className="fixed inset-0 z-50">
      <div className={`absolute inset-0 bg-scrim ${closing ? "overlay-closing" : "animate-fade"}`} onClick={dismiss} aria-hidden="true" />
      <div
        ref={panel}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="Menu"
        className={`relative flex h-full w-[min(272px,80vw)] flex-col border-r border-line bg-canvas shadow-pop outline-none ${closing ? "drawer-closing" : "animate-drawer"}`}
      >
        <div className="flex h-14 shrink-0 items-center justify-between pl-5 pr-2">
          <span className="flex items-center gap-2">
            <AetherMark size={22} />
            <span className="text-[18px] font-semibold tracking-[-0.02em]">Aether</span>
          </span>
          <button type="button" aria-label="Close menu" onClick={dismiss} className="pressable flex size-11 items-center justify-center rounded-xl text-ink-3 hover:text-ink">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </button>
        </div>
        <PageLinks layout="drawer" onNavigate={dismiss} />
        <div className="mt-auto flex items-center justify-between border-t border-line py-3 pl-5 pr-4 text-[14px] text-ink-2">
          Theme
          <ThemeToggle />
        </div>
      </div>
    </div>,
    document.body,
  );
}

function PageLinks({ layout, onNavigate }: { layout: "rail" | "drawer"; onNavigate?: () => void }) {
  const pathname = usePathname();
  const queryClient = useQueryClient();
  const { address } = useAccount();
  const active = PAGES.findIndex((page) => (page.href === "/" ? pathname === "/" : pathname.startsWith(page.href)));
  const rail = layout === "rail";

  // The pointer (or a finger, or keyboard focus) reaching a link is the cue to start reading that
  // page's data, so it is usually there by the time the page is. The query module is loaded on
  // demand: the menu ships on every page and shouldn't carry the pool and history readers.
  const warm = (href: string) => {
    if (href === "/") return;
    void Promise.all([import("@/lib/queries"), import("@/swap/aetherStaking")]).then(([{ ausdReserveQuery, dividendsQuery, dividendTotalsQuery, holdingsQuery, stakingQuery, lockTermsQuery, poolsQuery, positionsQuery, statsQuery, v2PoolsQuery, v2PositionsQuery, v4PoolsQuery, v4PositionsQuery }, { STAKEABLES }]) => {
      if (href === "/portfolio" && !address) return;
      // The stats and the portfolio value tokens at the prices of the pools.
      if (href === "/pools" || href === "/stats" || href === "/portfolio") {
        void queryClient.prefetchQuery(v2PoolsQuery());
        void queryClient.prefetchQuery(poolsQuery());
        void queryClient.prefetchQuery(v4PoolsQuery());
        if (href !== "/stats" && address) {
          void queryClient.prefetchQuery(v2PositionsQuery(address));
          void queryClient.prefetchQuery(positionsQuery(address));
          void queryClient.prefetchQuery(v4PositionsQuery(address));
        }
      }
      if (href === "/lock") {
        void queryClient.prefetchQuery(lockTermsQuery());
        void queryClient.prefetchQuery(dividendsQuery(address));
      }
      if (href === "/portfolio") {
        void queryClient.prefetchQuery(holdingsQuery(address));
        void queryClient.prefetchQuery(lockTermsQuery());
        for (const what of STAKEABLES) void queryClient.prefetchQuery(stakingQuery(what, address));
        void queryClient.prefetchQuery(dividendsQuery(address));
      }
      if (href === "/ausd") void queryClient.prefetchQuery(ausdReserveQuery());
      if (href === "/stake") for (const what of STAKEABLES) void queryClient.prefetchQuery(stakingQuery(what, address));
      if (href === "/stats") {
        void queryClient.prefetchQuery(statsQuery());
        void queryClient.prefetchQuery(dividendsQuery(undefined));
        void queryClient.prefetchQuery(dividendTotalsQuery());
        for (const what of STAKEABLES) void queryClient.prefetchQuery(stakingQuery(what, undefined));
      }
    });
  };

  return (
    <nav aria-label="Primary" className={`relative ${rail ? "w-[60px]" : "mx-2"}`} style={{ "--active": Math.max(active, 0) } as CSSProperties}>
      {/* Every row has the same height, so the mark behind the current one only has to move. */}
      <span aria-hidden="true" className={`nav-mark rounded-xl bg-inset ${rail ? "h-[58px]" : "h-12"} ${active < 0 ? "opacity-0" : ""}`} />
      {PAGES.map((page, index) => (
        <Link
          key={page.href}
          href={page.href}
          aria-current={index === active ? "page" : undefined}
          onPointerEnter={() => warm(page.href)}
          onFocus={() => warm(page.href)}
          onClick={onNavigate}
          className={`pressable relative z-10 flex items-center rounded-xl font-medium ${
            rail ? "h-[58px] flex-col justify-center gap-1 text-[12px]" : "h-12 gap-3 px-3 text-[15px]"
          } ${index === active ? "text-ink" : "text-ink-2 hover:text-ink"}`}
        >
          <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            {page.icon}
          </svg>
          {page.label}
        </Link>
      ))}
    </nav>
  );
}
