import type { Metadata } from "next";

import { Page, PageTitle } from "@/components/page";
import { PortfolioView } from "@/components/portfolio/portfolio-view";

export const metadata: Metadata = {
  title: "Portfolio",
  description: "What a wallet holds on Aether.",
};

export default function PortfolioPage() {
  return (
    <Page>
      <PageTitle title="Portfolio" />
      <PortfolioView />
    </Page>
  );
}
