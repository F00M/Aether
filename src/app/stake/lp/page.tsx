import type { Metadata } from "next";

import { Page, PageTitle } from "@/components/page";
import { StakeView } from "@/components/stake/stake-view";

export const metadata: Metadata = {
  title: "Stake LP",
  description: "Stake aUSD/AETHER pool tokens and earn AETHER.",
};

export default function StakeLpPage() {
  return (
    <Page>
      <PageTitle title="Stake" />
      <StakeView id="lp" />
    </Page>
  );
}
