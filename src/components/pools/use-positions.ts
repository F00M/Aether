import { useQuery } from "@tanstack/react-query";

import { positionsQuery, v2PositionsQuery, v4PositionsQuery } from "@/lib/queries";
import type { Position } from "@/swap/liquidity";

const REFRESH_MS = 60_000;

/** The wallet's positions, each version's read apart so that one failing leaves the others on screen. */
export function usePositions(account: `0x${string}` | undefined) {
  const options = { enabled: Boolean(account), refetchInterval: REFRESH_MS };
  const v3 = useQuery({ ...positionsQuery(account), ...options });
  const v4 = useQuery({ ...v4PositionsQuery(account), ...options });
  const v2 = useQuery({ ...v2PositionsQuery(account), ...options });
  const reads = [
    { version: "V3", query: v3 },
    { version: "V4", query: v4 },
    { version: "V2", query: v2 },
  ];
  const positions: Position[] = account ? reads.flatMap(({ query }) => query.data ?? []) : [];
  return {
    positions,
    // The list waits for all of them: positions arriving in steps would move the first ones down.
    loading: Boolean(account) && reads.some(({ query }) => query.isPending),
    /** The versions that could not be read and have no earlier answer to show. */
    missing: reads.filter(({ query }) => query.isError && !query.data).map(({ version }) => version),
    /** True when that is all of them. */
    failed: reads.every(({ query }) => query.isError && !query.data),
    retry: () => reads.forEach(({ query }) => void (query.isError && query.refetch())),
  };
}
