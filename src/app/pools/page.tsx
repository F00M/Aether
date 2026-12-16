import type { Metadata } from "next";

import { PageIntro } from "@/components/page-intro";
import { PoolsView } from "@/components/pools/pools-view";

export const metadata: Metadata = {
  title: "Pools",
  description: "Liquidity pools on Sepolia.",
};

export default function PoolsPage() {
  return (
    <div className="mx-auto max-w-[1240px] px-4 py-6 sm:px-5 lg:px-8 lg:py-12">
      <PageIntro title="Pools" />

      <PoolsView />
    </div>
  );
}
