import type { Metadata } from "next";
import Link from "next/link";

import { Page, PageTitle } from "@/components/page";
import { PoolsView } from "@/components/pools/pools-view";

export const metadata: Metadata = {
  title: "Pools",
  description: "Liquidity pools on Sepolia.",
};

export default function PoolsPage() {
  return (
    <Page>
      <PageTitle title="Pools">
        <Link href="/pools/new" className="pressable ml-auto flex h-9 items-center rounded-xl bg-ink px-3.5 text-[13px] font-medium text-on-fill hover:bg-ink/88">
          Create pool
        </Link>
      </PageTitle>
      <PoolsView />
    </Page>
  );
}
