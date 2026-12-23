import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";

import { poolsQuery, v4PoolsQuery } from "@/lib/queries";
import { usdcPrices, type UsdcPrices } from "@/swap/poolPrices";

/**
 * Token prices in USDC for a page about one pool, from the same pools the list reads; null until
 * they are in. Arriving from the list costs nothing: its reads are still in the cache.
 */
export function useUsdcPrices(): UsdcPrices | null {
  const v3 = useQuery({ ...poolsQuery(), staleTime: 60_000 });
  const v4 = useQuery({ ...v4PoolsQuery(), staleTime: 60_000 });
  const loading = v3.isPending || v4.isPending;
  return useMemo(() => (loading ? null : usdcPrices([...(v3.data ?? []), ...(v4.data ?? [])])), [loading, v3.data, v4.data]);
}
