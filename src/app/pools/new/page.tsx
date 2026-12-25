import type { Metadata } from "next";

import { Page, pageTitle } from "@/components/page";
import { CreatePoolView } from "@/components/pools/create-pool-view";
import { BackToPools } from "@/components/pools/pool-parts";

export const metadata: Metadata = {
  title: "Create pool",
  description: "Open a new liquidity pool on Sepolia.",
};

export default function CreatePoolPage() {
  return (
    <Page>
      <header className="mb-5 flex items-center gap-3">
        <BackToPools />
        <h1 className={pageTitle}>Create pool</h1>
      </header>
      <CreatePoolView />
    </Page>
  );
}
