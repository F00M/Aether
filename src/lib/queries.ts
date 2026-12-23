import type { QueryClient } from "@tanstack/react-query";

import { loadSwaps } from "@/swap/activity";
import { forgetAetherFee } from "@/swap/aetherFee";
import { loadLockPosition, loadLockTerms } from "@/swap/aetherLock";
import { loadPool, loadPools, loadPositions, type Pool } from "@/swap/liquidity";
import { loadV4Pool, loadV4Pools, loadV4Positions } from "@/swap/liquidityV4";
import { loadPoolsDay } from "@/swap/poolData";

/**
 * The data each page reads, in one place: the page uses these, and the header warms the same
 * entries when a link is about to be followed — which only works if both name them identically.
 */
export const poolsQuery = () => ({ queryKey: ["aether-pools"] as const, queryFn: loadPools });
/** V3 and V4 are read apart, so that one failing leaves the other on screen. */
export const v4PoolsQuery = () => ({ queryKey: ["aether-pools", "v4"] as const, queryFn: loadV4Pools });

/** The last day of trades of the listed pools, for the list's volume and APR. */
export const poolsDayQuery = (pools: Pool[] | undefined) => ({
  queryKey: ["aether-pools-day", pools?.length ?? 0] as const,
  queryFn: () => loadPoolsDay(pools ?? []),
});

/** One pool: a V3 pool by its address, a V4 one by its 32-byte id. */
export const poolQuery = (id: `0x${string}`) => ({
  queryKey: ["aether-pool", id.toLowerCase()] as const,
  queryFn: () => (id.length === 66 ? loadV4Pool(id) : loadPool(id)),
});

/** Disabled by the caller while no wallet is connected; the key still has to be well-formed then. */
export const positionsQuery = (account: `0x${string}` | undefined) => ({
  queryKey: ["aether-positions", account?.toLowerCase() ?? null] as const,
  queryFn: () => (account ? loadPositions(account) : Promise.resolve([])),
});
export const v4PositionsQuery = (account: `0x${string}` | undefined) => ({
  queryKey: ["aether-positions", account?.toLowerCase() ?? null, "v4"] as const,
  queryFn: () => (account ? loadV4Positions(account) : Promise.resolve([])),
});

export const statsQuery = () => ({
  queryKey: ["aether-stats"] as const,
  queryFn: () => loadSwaps(undefined, "all-time"),
});

export const lockTermsQuery = () => ({ queryKey: ["aether-lock"] as const, queryFn: loadLockTerms });
export const lockPositionQuery = (lock: `0x${string}` | null | undefined, account: `0x${string}` | undefined) => ({
  queryKey: ["aether-lock-position", lock ?? null, account?.toLowerCase() ?? null] as const,
  queryFn: () => (lock && account ? loadLockPosition(lock, account) : Promise.resolve(null)),
});

/** After a lock, an unlock or a withdrawal: the position, the wallet's balances, and the fee its next swap pays. */
export function refreshAfterLock(queryClient: QueryClient) {
  const changed = new Set(["aether-lock-position", "balance", "readContract", "readContracts"]);
  const read = () => {
    forgetAetherFee();
    void queryClient.invalidateQueries({ predicate: ({ queryKey }) => changed.has(String(queryKey[0])) });
  };
  read();
  setTimeout(read, 1_200);
}

// What a deposit or a withdrawal changes: the pool, the positions, and the wallet's balances and
// allowances (the last three are the keys wagmi reads them under).
const CHANGED_BY_LIQUIDITY = new Set(["aether-pools", "aether-pool", "aether-pool-liquidity", "aether-positions", "balance", "readContract", "readContracts"]);

/** Reads all of that again, and once more shortly after: an endpoint can trail the receipt by a block. */
export function refreshAfterLiquidity(queryClient: QueryClient) {
  const read = () => void queryClient.invalidateQueries({ predicate: ({ queryKey }) => CHANGED_BY_LIQUIDITY.has(String(queryKey[0])) });
  read();
  setTimeout(read, 1_200);
}
