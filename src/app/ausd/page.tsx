import type { Metadata } from "next";

import { AusdView } from "@/components/ausd/ausd-view";
import { Page, PageTitle } from "@/components/page";

export const metadata: Metadata = {
  title: "aUSD",
  description: "Mint aUSD with USDC, or redeem it for USDC, one for one.",
};

export default function AusdPage() {
  return (
    <Page>
      <PageTitle title="Aether USD" />
      <AusdView />
    </Page>
  );
}
