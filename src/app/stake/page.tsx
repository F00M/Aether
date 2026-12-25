import type { Metadata } from "next";

import { Page, PageTitle } from "@/components/page";
import { StakeView } from "@/components/stake/stake-view";

export const metadata: Metadata = {
  title: "Stake",
  description: "Stake aUSD and earn AETHER.",
};

export default function StakePage() {
  return (
    <Page>
      <PageTitle title="Stake" />
      <StakeView id="ausd" />
    </Page>
  );
}
