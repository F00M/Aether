import { useQuery } from "@tanstack/react-query";

import { positionsQuery, v4PositionsQuery } from "@/lib/queries";
import type { Position } from "@/swap/liquidity";

const REFRESH_MS = 60_000;

/** The wallet's V3 and V4 positions, read apart so that one failing leaves the other on screen. */
export function usePositions(account: `0x${string}` | undefined) {
  const options = { enabled: Boolean(account), refetchInterval: REFRESH_MS };
  const v3 = useQuery({ ...positionsQuery(account), ...options });
  const v4 = useQuery({ ...v4PositionsQuery(account), ...options });
  const positions: Position[] = account ? [...(v3.data ?? []), ...(v4.data ?? [])] : [];
  return {
    positions,
    // The list waits for both: positions arriving in two steps would move the first ones down.
    loading: Boolean(account) && (v3.isPending || v4.isPending),
    /** What could not be read and has no earlier answer to show. */
    missing: [v3.isError && !v3.data ? "V3" : null, v4.isError && !v4.data ? "V4" : null].filter((name) => name !== null),
    retry: () => {
      if (v3.isError) void v3.refetch();
      if (v4.isError) void v4.refetch();
    },
  };
}
