import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";

import { poolsQuery, v2PoolsQuery, v4PoolsQuery } from "@/lib/queries";
import { usdcPrices, type UsdcPrices } from "@/swap/poolPrices";

const STALE_MS = 60_000;

/**
 * Token prices in USDC, from the same pools the list reads; null until they are in. Arriving from the
 * list costs nothing: its reads are still in the cache. `refresh` keeps them current on a page that
 * is about what things are worth.
 */
export function useUsdcPriceReads({ refresh = false }: { refresh?: boolean } = {}) {
  const options = { staleTime: STALE_MS, refetchInterval: refresh ? STALE_MS : (false as const) };
  const v2 = useQuery({ ...v2PoolsQuery(), ...options });
  const v3 = useQuery({ ...poolsQuery(), ...options });
  const v4 = useQuery({ ...v4PoolsQuery(), ...options });
  const reads = [v2, v3, v4];
  const loading = reads.some((read) => read.isPending);
  const prices = useMemo<UsdcPrices | null>(
    () => (loading ? null : usdcPrices([...(v2.data ?? []), ...(v3.data ?? []), ...(v4.data ?? [])])),
    [loading, v2.data, v3.data, v4.data],
  );
  return {
    prices,
    /** Some pools could not be read: a token may be missing its price, or have it from a lesser pool. */
    incomplete: reads.some((read) => read.isError && !read.data),
    retry: () => reads.forEach((read) => void (read.isError && read.refetch())),
  };
}

export const useUsdcPrices = (): UsdcPrices | null => useUsdcPriceReads().prices;
