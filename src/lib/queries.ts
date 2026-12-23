import type { QueryClient } from "@tanstack/react-query";

import { loadSwaps } from "@/swap/activity";
import { forgetAetherFee } from "@/swap/aetherFee";
import { loadLockPosition, loadLockTerms } from "@/swap/aetherLock";
import { loadPool, loadPools, loadPositions, type Pool } from "@/swap/liquidity";
import { loadV2Pool, loadV2Pools, loadV2Positions } from "@/swap/liquidityV2";
import { loadV4Pool, loadV4Pools, loadV4Positions } from "@/swap/liquidityV4";
import { loadPoolsDay } from "@/swap/poolData";

/**
 * The data each page reads, in one place: the page uses these, and the header warms the same
 * entries when a link is about to be followed — which only works if both name them identically.
 */
export const poolsQuery = () => ({ queryKey: ["aether-pools"] as const, queryFn: loadPools });
/** The versions are read apart, so that one failing leaves the others on screen. */
export const v2PoolsQuery = () => ({ queryKey: ["aether-pools", "v2"] as const, queryFn: loadV2Pools });
export const v4PoolsQuery = () => ({ queryKey: ["aether-pools", "v4"] as const, queryFn: loadV4Pools });

/** The last day of trades of the listed pools, for the list's volume and APR. */
export const poolsDayQuery = (pools: Pool[] | undefined) => ({
  queryKey: ["aether-pools-day", pools?.length ?? 0] as const,
  queryFn: () => loadPoolsDay(pools ?? []),
});

/** The pool at an address: a V3 one, or a V2 one when V3's factory does not know it. */
const loadPoolAt = (address: `0x${string}`): Promise<Pool> =>
  loadPool(address).catch((error: Error) => {
    if (error.message !== "Not a Uniswap V3 pool") throw error;
    return loadV2Pool(address);
  });

/** One pool: a V2 or V3 pool by its address, a V4 one by its 32-byte id. */
export const poolQuery = (id: `0x${string}`) => ({
  queryKey: ["aether-pool", id.toLowerCase()] as const,
  queryFn: () => (id.length === 66 ? loadV4Pool(id) : loadPoolAt(id)),
});

/** Disabled by the caller while no wallet is connected; the key still has to be well-formed then. */
export const positionsQuery = (account: `0x${string}` | undefined) => ({
  queryKey: ["aether-positions", account?.toLowerCase() ?? null] as const,
  queryFn: () => (account ? loadPositions(account) : Promise.resolve([])),
});
export const v2PositionsQuery = (account: `0x${string}` | undefined) => ({
  queryKey: ["aether-positions", account?.toLowerCase() ?? null, "v2"] as const,
  queryFn: () => (account ? loadV2Positions(account) : Promise.resolve([])),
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

// The endpoints learn of a block up to a few seconds apart, and the one that served the receipt is
// not always the one that is read next: what it answers can still be from before the transaction.
const REREADS_MS = [1_200, 4_000, 10_000];

/** Reads everything under these keys again now, and a few times more while the endpoints catch up. */
function readAgain(queryClient: QueryClient, changed: Set<string>, first?: () => void) {
  const read = () => {
    first?.();
    void queryClient.invalidateQueries({ predicate: ({ queryKey }) => changed.has(String(queryKey[0])) });
  };
  read();
  for (const wait of REREADS_MS) setTimeout(read, wait);
}

const CHANGED_BY_LOCK = new Set(["aether-lock-position", "balance", "readContract", "readContracts"]);

/** After a lock, an unlock or a withdrawal: the position, the wallet's balances, and the fee its next swap pays. */
export function refreshAfterLock(queryClient: QueryClient) {
  readAgain(queryClient, CHANGED_BY_LOCK, forgetAetherFee);
}

// What a deposit or a withdrawal changes: the pool, the positions, and the wallet's balances and
// allowances (the last three are the keys wagmi reads them under).
const CHANGED_BY_LIQUIDITY = new Set(["aether-pools", "aether-pool", "aether-pool-liquidity", "aether-positions", "balance", "readContract", "readContracts"]);

/** After a deposit, a withdrawal or a collect. */
export function refreshAfterLiquidity(queryClient: QueryClient) {
  readAgain(queryClient, CHANGED_BY_LIQUIDITY);
}
