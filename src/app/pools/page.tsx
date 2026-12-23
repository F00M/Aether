import type { Metadata } from "next";

import { Page, PageTitle } from "@/components/page";
import { PoolsView } from "@/components/pools/pools-view";

export const metadata: Metadata = {
  title: "Pools",
  description: "Liquidity pools on Sepolia.",
};

export default function PoolsPage() {
  return (
    <Page>
      <PageTitle title="Pools" />
      <PoolsView />
    </Page>
  );
}
