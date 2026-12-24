import type { Metadata } from "next";

import { LockView } from "@/components/lock/lock-view";
import { Page, PageTitle } from "@/components/page";

export const metadata: Metadata = {
  title: "Lock",
  description: "Lock AETHER for a lower swap fee and aUSD dividends.",
};

export default function LockPage() {
  return (
    <Page>
      <PageTitle title="Lock AETHER" />
      <LockView />
    </Page>
  );
}
