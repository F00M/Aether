import { useSyncExternalStore } from "react";

let restored = false;
const listeners = new Set<() => void>();

/** Said once the last session has been looked for, whether or not there was one. */
export function markWalletRestored() {
  if (restored) return;
  restored = true;
  listeners.forEach((listener) => listener());
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/**
 * False on a fresh load until it is known whether a wallet is coming back. Until then no address does
 * not mean no wallet, and a page about the wallet should not ask for one yet.
 */
export const useWalletRestored = (): boolean =>
  useSyncExternalStore(
    subscribe,
    () => restored,
    () => false,
  );
