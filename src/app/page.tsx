import { SwapCard } from "@/components/swap/swap-card";

export default function SwapPage() {
  return (
    <div className="mx-auto max-w-[1080px] px-4 py-6 sm:px-5 lg:px-8 lg:py-14">
      {/* The card carries its own visible title. */}
      <h1 className="sr-only">Swap</h1>
      <SwapCard />
    </div>
  );
}
