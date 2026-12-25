import type { QueryClient } from "@tanstack/react-query";

import { loadSwaps } from "@/swap/activity";
import { forgetAetherFee } from "@/swap/aetherFee";
import { loadDividends, loadDividendTotals } from "@/swap/aetherDividends";
import { loadLockPosition, loadLockTerms } from "@/swap/aetherLock";
import { loadOwner } from "@/swap/aetherOwner";
import { loadStaking, type Stakeable } from "@/swap/aetherStaking";
import { loadAusdHoldings, loadAusdReserve, loadAusdSwappable } from "@/swap/aetherUsd";
import { loadHoldings } from "@/swap/holdings";
import { loadPool, loadPools, loadPositions, type Pool, type PoolVersion } from "@/swap/liquidity";
import { loadV2Pool, loadV2Pools, loadV2Positions } from "@/swap/liquidityV2";
import { loadV4Pool, loadV4Pools, loadV4Positions } from "@/swap/liquidityV4";
import { findPools } from "@/swap/newPool";
import { loadPoolHistory, loadPoolsDay, type PoolHistory } from "@/swap/poolData";
import type { Token } from "@/swap/types";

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

/** One pool's trades. Reading it again only reads the blocks since. */
export const poolHistoryQuery = (pool: Pool) => {
  const queryKey = ["aether-pool-history", pool.id.toLowerCase()] as const;
  return {
    queryKey,
    queryFn: ({ client }: { client: QueryClient }) => loadPoolHistory(pool, client.getQueryData<PoolHistory>(queryKey)),
    // A failed read has already been to every endpoint.
    retry: 1,
  };
};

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

/** Which pools two tokens have in one version of Uniswap. Asked before a new one is made. */
export const pairPoolsQuery = (version: PoolVersion, pair: [Token, Token] | null) => ({
  queryKey: ["aether-pools-of", version, ...(pair ?? []).map((token) => token.address.toLowerCase())] as const,
  queryFn: () => (pair ? findPools(version, pair) : Promise.resolve([])),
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

/** What the wallet holds of every listed token. */
export const holdingsQuery = (account: `0x${string}` | undefined) => ({
  queryKey: ["aether-holdings", account?.toLowerCase() ?? null] as const,
  queryFn: () => (account ? loadHoldings(account) : Promise.resolve([])),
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

export const dividendsQuery = (account: `0x${string}` | undefined) => ({
  queryKey: ["aether-dividends", account?.toLowerCase() ?? null] as const,
  queryFn: () => loadDividends(account),
});

/** What all dividends come to: under the same first key, so that whatever changes one reads the other again. */
export const dividendTotalsQuery = () => ({ queryKey: ["aether-dividends", "totals"] as const, queryFn: loadDividendTotals });

export const ausdReserveQuery = () => ({ queryKey: ["aether-usd"] as const, queryFn: loadAusdReserve });
/** Whether swaps can go through aUSD, which is listed as a token only then. */
export const ausdSwappableQuery = () => ({ queryKey: ["aether-usd", "swappable"] as const, queryFn: loadAusdSwappable });
export const ausdHoldingsQuery = (account: `0x${string}` | undefined) => ({
  queryKey: ["aether-usd-holdings", account?.toLowerCase() ?? null] as const,
  queryFn: () => (account ? loadAusdHoldings(account) : Promise.resolve(null)),
});

export const stakingQuery = (what: Stakeable, account: `0x${string}` | undefined) => ({
  queryKey: ["aether-staking", what.id, account?.toLowerCase() ?? null] as const,
  queryFn: () => loadStaking(what, account),
});

/** Who owns Aether: read once, as it hardly ever changes. */
export const ownerQuery = () => ({ queryKey: ["aether-owner"] as const, queryFn: loadOwner, staleTime: Infinity });

// The endpoints learn of a block up to a few seconds apart, and the one that served the receipt is
// not always the one that is read next: what it answers can still be from before the transaction.
const REREADS_MS = [1_200, 4_000, 10_000];

/** Reads everything under these keys again now, and a few times more while the endpoints catch up. */
function readAgain(queryClient: QueryClient, changed: Set<string>, first?: () => void) {
  const read = () => {
    first?.();
    // Dropped where no page shows them: beside positions that are already current, the balances from
    // before the transaction would count the same tokens twice.
    queryClient.removeQueries({ queryKey: ["aether-holdings"], type: "inactive" });
    void queryClient.invalidateQueries({ predicate: ({ queryKey }) => changed.has(String(queryKey[0])) });
  };
  read();
  for (const wait of REREADS_MS) setTimeout(read, wait);
}

const CHANGED_BY_LOCK = new Set(["aether-lock-position", "aether-dividends", "aether-staking", "aether-holdings", "balance", "readContract", "readContracts"]);

/** After a lock, an unlock or a withdrawal: the position, the boost it gives a stake, the wallet's balances, and the fee its next swap pays. */
export function refreshAfterLock(queryClient: QueryClient) {
  readAgain(queryClient, CHANGED_BY_LOCK, forgetAetherFee);
}

const CHANGED_BY_AUSD = new Set(["aether-usd", "aether-usd-holdings", "aether-staking", "aether-holdings", "balance", "readContract", "readContracts"]);

/** After aUSD is minted or redeemed: what is in circulation, and the wallet's balances. */
export function refreshAfterAusd(queryClient: QueryClient) {
  readAgain(queryClient, CHANGED_BY_AUSD);
}

const CHANGED_BY_STAKING = new Set(["aether-staking", "aether-usd-holdings", "aether-holdings", "balance", "readContract", "readContracts"]);

// A pool's token that is staked is no longer a position in the wallet.
const CHANGED_BY_LP_STAKING = new Set([...CHANGED_BY_STAKING, "aether-positions"]);

/** After something is staked or taken out, or rewards are claimed. */
export const refreshAfterStaking = (what: Stakeable) => (queryClient: QueryClient) => readAgain(queryClient, what.id === "lp" ? CHANGED_BY_LP_STAKING : CHANGED_BY_STAKING);

const CHANGED_BY_DIVIDENDS = new Set(["aether-dividends", "aether-staking", "aether-usd-holdings", "aether-holdings", "balance", "readContract", "readContracts"]);

/** After dividends are claimed: what is left to claim, and the aUSD in the wallet. */
export function refreshAfterDividends(queryClient: QueryClient) {
  readAgain(queryClient, CHANGED_BY_DIVIDENDS);
}

// What a deposit or a withdrawal changes: the pool, the positions, and the wallet's balances and
// allowances (the last three are the keys wagmi reads them under).
const CHANGED_BY_LIQUIDITY = new Set(["aether-pools", "aether-pool", "aether-pools-of", "aether-pool-liquidity", "aether-positions", "aether-staking", "aether-holdings", "balance", "readContract", "readContracts"]);

/** After a deposit, a withdrawal or a collect. */
export function refreshAfterLiquidity(queryClient: QueryClient) {
  readAgain(queryClient, CHANGED_BY_LIQUIDITY);
}
