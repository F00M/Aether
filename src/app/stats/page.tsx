import type { Metadata } from "next";

import { Page, PageTitle } from "@/components/page";
import { StatsView } from "@/components/stats/stats-view";

export const metadata: Metadata = {
  title: "Stats",
  description: "Swaps, volume, fees and dividends.",
};

export default function StatsPage() {
  return (
    <Page>
      <PageTitle title="Stats" />
      <StatsView />
    </Page>
  );
}
