"use client";

import "@rainbow-me/rainbowkit/styles.css";

import { useEffect, useState, type ReactNode } from "react";
import { WagmiProvider, useConfig, type Connector } from "wagmi";
import { getConnectors, reconnect, watchConnectors } from "wagmi/actions";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  RainbowKitProvider,
  cssStringFromTheme,
  darkTheme,
  lightTheme,
  type AvatarComponent,
} from "@rainbow-me/rainbowkit";

import { AccountIcon } from "@/components/brand";
import { markWalletRestored } from "@/hooks/useWalletRestored";
import { config } from "@/lib/wagmi";

// The wallet dialogs use the app's own typeface instead of the system one.
const fonts = { body: "var(--font-geist-sans), ui-sans-serif, system-ui, sans-serif" };
// No blur behind the wallet dialog: a backdrop filter repaints the whole page every frame.
const lightWallet = {
  ...lightTheme({ accentColor: "#14805e", accentColorForeground: "#ffffff", borderRadius: "large", overlayBlur: "none" }),
  fonts,
};
const darkBase = darkTheme({ accentColor: "#3fbd8c", accentColorForeground: "#121211", borderRadius: "large", overlayBlur: "none" });
// RainbowKit's own dark greys lean blue; these are the page's surface and inset.
const darkWallet = {
  ...darkBase,
  colors: { ...darkBase.colors, modalBackground: "#1b1b19", profileForeground: "#1b1b19", actionButtonSecondaryBackground: "#232321" },
  fonts,
};
// RainbowKit's colours follow the page's data-theme (see lib/theme) instead of its own
// system-only switch, so the wallet dialogs always match the page behind them.
const walletThemeCss = `:root{${cssStringFromTheme(lightWallet)}}[data-theme="dark"]{${cssStringFromTheme(darkWallet, { extends: lightWallet })}}`;

// The account dialog shows the same icon as the header's account button, unless the address has
// an ENS avatar of its own.
const AccountAvatar: AvatarComponent = ({ ensImage, size }) => (
  <span
    style={{
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      width: size,
      height: size,
      borderRadius: "50%",
      overflow: "hidden",
      background: ensImage ? `center / cover url(${JSON.stringify(ensImage)})` : "var(--color-inset-2)",
      color: "var(--color-ink)",
    }}
  >
    {ensImage ? null : <AccountIcon size={Math.round(size * 0.5)} />}
  </span>
);

// Connectors whose provider is an SDK that has to be downloaded and started before it can even
// say whether a session exists.
const SDK_TYPES = new Set(["walletConnect", "baseAccount", "coinbaseWallet"]);

/** Whether asking this connector for a session on page load is worth what it costs. */
function worthAsking(connector: Connector, recent: string | null | undefined): boolean {
  // Whatever was used last is always asked: that is how a WalletConnect or Base session comes back.
  if (connector.id === recent) return true;
  if (SDK_TYPES.has(connector.type)) return false;
  // RainbowKit reaches MetaMask through MetaMask's SDK. With MetaMask in the page — the extension,
  // or its in-app browser — that is the wallet itself and it is asked like any other; without it,
  // the SDK would only be loaded to find that nothing is there.
  if (connector.type === "metaMask") return Boolean((window as { ethereum?: { isMetaMask?: boolean } }).ethereum?.isMetaMask);
  // Wallets already in the page (extensions, a wallet's own browser, Safe): asking costs nothing.
  return true;
}

const RESTORE_LIMIT_MS = 4_000;

/**
 * Brings the wallet session back on page load.
 *
 * wagmi's own reconnect asks every configured connector for its provider, and for the SDK-backed
 * ones that means downloading the SDK: on every page load, connected or not, the browser fetched
 * and ran WalletConnect/AppKit, the MetaMask SDK and the Base Account SDK — 1.7 MB of script and
 * two calls to WalletConnect's servers before the visitor had touched anything.
 *
 * This asks the same question of every wallet that is actually present in the page, exactly as
 * wagmi would, and of the connector used last — and leaves the SDKs nobody used alone. A wallet in
 * the page therefore reconnects as it always did; only the downloads are gone.
 */
function RestoreWallet() {
  const config = useConfig();

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    let stopWatching = () => {};

    const restore = async () => {
      const recent = await config.storage?.getItem("recentConnectorId");
      if (cancelled) return;
      const present = getConnectors(config).filter((connector) => worthAsking(connector, recent));
      if (present.length) await reconnect(config, { connectors: present });
      if (!cancelled) markWalletRestored();
      if (cancelled || !recent || getConnectors(config).some((connector) => connector.id === recent)) return;

      // The wallet used last is a browser extension that hasn't announced itself yet (EIP-6963):
      // it gets its turn when it does.
      stopWatching = watchConnectors(config, {
        onChange: (connectors) => {
          const late = connectors.find((connector) => connector.id === recent);
          if (!late || cancelled) return;
          stopWatching();
          void reconnect(config, { connectors: [late] });
        },
      });
    };

    // WagmiProvider's own mount work comes first: it rehydrates its store, adds the announced
    // extensions and — with reconnectOnMount off — clears the stored connections. A session
    // restored before that would be wiped by it, so this waits for the store to be hydrated and
    // then one more turn of the event loop.
    const begin = () => {
      if (cancelled) return;
      // wagmi types this store loosely; all that is read is zustand's own "has it loaded" flag.
      const store = config._internal.store as unknown as { persist?: { hasHydrated?: () => boolean } };
      const hydrated = store.persist?.hasHydrated?.() ?? true;
      timer = window.setTimeout(hydrated ? () => void restore() : begin, hydrated ? 0 : 20);
    };
    begin();
    // A wallet that never answers must not keep a page waiting for it.
    const giveUp = window.setTimeout(markWalletRestored, RESTORE_LIMIT_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      window.clearTimeout(giveUp);
      stopWatching();
    };
  }, [config]);

  return null;
}

export function Providers({ children }: { children: ReactNode }) {
  // One client per browser session, created lazily so it is never shared
  // across requests during SSR.
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          // Kept for half an hour after a page is left, so coming back to it shows what was
          // there at once and refreshes underneath instead of starting from a skeleton.
          queries: { staleTime: 30_000, gcTime: 30 * 60_000, refetchOnWindowFocus: false },
        },
      }),
  );

  return (
    <WagmiProvider config={config} reconnectOnMount={false}>
      <RestoreWallet />
      <QueryClientProvider client={queryClient}>
        {/* The app is in English; without a locale RainbowKit follows the browser's language. */}
        <RainbowKitProvider theme={null} modalSize="compact" locale="en-US" avatar={AccountAvatar}>
          <style dangerouslySetInnerHTML={{ __html: walletThemeCss }} />
          {children}
        </RainbowKitProvider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}
