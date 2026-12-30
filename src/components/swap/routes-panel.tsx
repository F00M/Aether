"use client";

import { formatUnits } from "viem";
import { AetherMark } from "@/components/brand";
import { RouteDisplay, pathRows } from "@/components/swap/route-display";
import { formatAmount, formatFee } from "@/lib/format";
import { venueExtraTxs, type VenueExtraTxs } from "@/lib/venue";
import { isAusdStep } from "@/swap/aetherUsd";
import type { LifiQuote, Quote, Token, Venue } from "@/swap/types";

type Card = {
  venue: Venue;
  name: string;
  detail: string;
  amountOut: bigint;
  fee: string;
  steps: string;
};

// The count never ends a line with its word on the next one.
const ONE_TX = "1\u00a0transaction";

const LIFI_STEP_NAMES = (lifi: Extract<LifiQuote, { amountOut: string }>) => {
  const steps = [
    lifi.wrapInput ? "Wrap" : null,
    lifi.fromToken.toLowerCase() !== "0x0000000000000000000000000000000000000000" ? "Approve" : null,
    "Swap",
    lifi.unwrapOutput ? "Unwrap" : null,
  ].filter(Boolean);
  return steps.length === 1 ? ONE_TX : `${steps.length}\u00a0transactions: ${steps.join(", ").toLowerCase()}`;
};

// Aether and the Uniswap API swap in one transaction, after any approval still missing.
const APPROVE_THEN_SWAP = (approvals: number) =>
  approvals === 0 ? ONE_TX : `${approvals + 1}\u00a0transactions: ${"approve, ".repeat(approvals)}swap`;

function buildCards(quote: Quote, approvalTxs: VenueExtraTxs): Card[] {
  const cards: Card[] = [];
  const paths = pathRows(quote.routes).length;
  const shares = new Set(
    quote.routes.flatMap((route) => {
      if (route.type?.startsWith("mixed") || route.type === "path") return route.legs?.map((leg) => leg.protocol?.toUpperCase()) ?? [];
      if (route.type?.startsWith("v2")) return ["V2"];
      if (route.type?.startsWith("v4")) return ["V4"];
      return ["V3"];
    }),
  );
  const protocols = ["V2", "V3", "V4"].filter((p) => shares.has(p)).join(", ");
  const atPar = quote.routes.some((route) => route.legs?.every((leg) => leg.protocol === "ausd"));
  const exchanges = [protocols && `Uniswap ${protocols}`, atPar && "aUSD contract"].filter(Boolean);
  const pools = exchanges.length ? exchanges.join(", ") : "Uniswap";

  if (!quote.incomplete) {
    cards.push({
      venue: "aether",
      name: "Aether",
      detail: `${paths === 1 ? "1 path" : `${paths} paths`} · ${pools}`,
      amountOut: BigInt(quote.totalAmountOut),
      fee: quote.aetherFeeBps ? `Fee ${formatFee(quote.aetherFeeBps)}` : "No fee",
      steps: APPROVE_THEN_SWAP(approvalTxs.aether ?? 0),
    });
  }

  if (quote.apiQuote?.amountOut) {
    cards.push({
      venue: "api",
      name: "Uniswap",
      detail: "Uniswap routing",
      amountOut: BigInt(quote.apiQuote.amountOut),
      fee: "No fee",
      steps: APPROVE_THEN_SWAP(approvalTxs.api ?? 0),
    });
  }

  const lifi = quote.lifiQuote;
  if (lifi && !lifi.unavailable) {
    cards.push({
      venue: "lifi",
      name: "LI.FI",
      detail: `via ${lifi.tool}`,
      amountOut: BigInt(lifi.amountOut),
      fee: `Fee ${(lifi.feePct * 100).toFixed(2)}%`,
      steps: LIFI_STEP_NAMES(lifi),
    });
  }

  return cards.sort((a, b) => (b.amountOut > a.amountOut ? 1 : b.amountOut < a.amountOut ? -1 : 0));
}

function pctAhead(best: bigint, amount: bigint): string {
  if (amount <= 0n) return "";
  return `${(Number(((best - amount) * 10000n) / amount) / 100).toFixed(2)}%`;
}

function pctBehind(amount: bigint, best: bigint): string {
  if (best <= 0n) return "";
  const bps = Number(((best - amount) * 10000n) / best);
  return `−${(bps / 100).toFixed(2)}%`;
}

/**
 * Right-hand route list, LI.FI-widget style: every venue that can execute this trade as its own
 * card, best return first. Clicking a card selects where the swap executes; by default the best
 * one is selected and the selection follows it as quotes refresh. A venue with no quote gets one
 * line saying so, so the list always names the same three.
 */
export function RoutesPanel({
  quote,
  tokenIn,
  tokenOut,
  quoteLoading,
  amountIn,
  activeVenue,
  autoVenue,
  pinnedVenue,
  executableVenues,
  approvalTxs,
  onSelectVenue,
  failed = false,
}: {
  quote: Quote | null;
  tokenIn: Token;
  tokenOut: Token;
  quoteLoading: boolean;
  amountIn: string;
  activeVenue: Venue;
  /** The venue picked automatically, which is not always the best return (extra transactions). */
  autoVenue: Venue;
  /** The user's explicit pick, or null while the selection follows the best route. */
  pinnedVenue: Venue | null;
  /** Venues that can execute right now (e.g. a venue whose execution just failed is left out). */
  executableVenues: Venue[];
  /** Approvals Aether and the Uniswap API still need before their swap. */
  approvalTxs: VenueExtraTxs;
  onSelectVenue: (venue: Venue | null) => void;
  /** The quote for this amount failed (the reason is shown in the swap card). */
  failed?: boolean;
}) {
  const ready = Boolean(quote && !quote.provisional);
  // How many more transactions one venue needs than another: why the best price may not be picked.
  const moreTxs = (than: Card, card: Card) =>
    venueExtraTxs(than.venue, quote, approvalTxs) - venueExtraTxs(card.venue, quote, approvalTxs);
  const cards = ready && quote ? buildCards(quote, approvalTxs) : [];
  const best = cards.find((card) => executableVenues.includes(card.venue)) ?? cards[0];
  const lifiMissing = ready && quote?.lifiQuote?.unavailable ? quote.lifiQuote : null;
  // aUSD and USDC change into each other one for one at Aether's own contract: no other venue is asked.
  const others = !isAusdStep(tokenIn.address, tokenOut.address);
  const lifiPending = ready && quote && others && quote.lifiQuote == null;
  const apiMissing = ready && quote && !quote.apiQuote?.amountOut && quote.apiUnavailable;
  const apiPending = ready && quote && others && !quote.apiQuote?.amountOut && !quote.apiUnavailable;

  return (
    <section className="min-w-0 rounded-card border border-line bg-surface p-4 shadow-card">
      <header className={`flex items-center justify-between gap-3 ${amountIn ? "mb-3.5" : ""}`}>
        <h2 className="text-[15px] font-semibold tracking-tight">Routes</h2>
        {amountIn && quoteLoading ? (
          <span className="flex items-center gap-1.5 text-[13px] text-ink-2">
            <span className="size-3 animate-spin rounded-full border-2 border-accent/25 border-t-accent motion-reduce:animate-none" />
            Searching
          </span>
        ) : null}
      </header>

      {!amountIn ? <p className="mt-1 text-[13px] text-ink-2">Enter an amount to see routes.</p> : null}

      {amountIn && !ready && failed ? <p className="mt-1 text-[13px] text-ink-2">No routes to show.</p> : null}

      {amountIn && !ready && !failed ? (
        <div className="flex flex-col gap-2.5">
          {[112, 76, 76].map((h, i) => (
            <div key={i} className="skeleton rounded-field" style={{ height: h }} />
          ))}
        </div>
      ) : null}

      {amountIn && ready && quote ? (
        <div role="radiogroup" aria-label="Choose execution route" className="flex flex-col gap-2.5">
          {cards.map((card) => {
            const selected = card.venue === activeVenue;
            const isBest = card === best;
            const executable = executableVenues.includes(card.venue);
            return (
              <div
                key={card.venue}
                className={`rounded-field border transition-colors ${
                  selected
                    ? "border-accent/45 bg-accent-wash"
                    : executable
                      ? "border-line hover:border-line-2"
                      : "border-line opacity-60"
                }`}
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  aria-label={`${card.name}: ${formatAmount(Number(formatUnits(card.amountOut, tokenOut.decimals)))} ${tokenOut.symbol}${isBest ? ", best return" : ""}`}
                  disabled={!executable}
                  onClick={() => onSelectVenue(card.venue === autoVenue ? null : card.venue)}
                  className="block w-full p-3 text-left disabled:cursor-not-allowed"
                >
                  <div className="mb-1.5 flex items-center gap-2">
                    <span
                      aria-hidden="true"
                      className={`flex size-4 shrink-0 items-center justify-center rounded-full border-2 ${selected ? "border-accent" : "border-line-2"}`}
                    >
                      {selected ? <span className="size-1.5 rounded-full bg-accent" /> : null}
                    </span>
                    <span className="flex items-center gap-1.5 text-[14px] font-semibold">
                      <VenueMark venue={card.venue} />
                      {card.name}
                    </span>
                    {!executable ? (
                      <span className="ml-auto text-[12px] font-medium text-ink-2">Unavailable</span>
                    ) : isBest ? (
                      <span className="ml-auto rounded-full bg-accent px-2 py-0.5 text-[12px] font-semibold text-on-fill">Best</span>
                    ) : (
                      <span className="nums ml-auto text-[13px] font-medium text-ink-2">{pctBehind(card.amountOut, best.amountOut)}</span>
                    )}
                  </div>

                  <p className="nums text-[22px] leading-tight tracking-[-0.02em]">
                    {formatAmount(Number(formatUnits(card.amountOut, tokenOut.decimals)))}{" "}
                    <span className="text-[13px] text-ink-2">{tokenOut.symbol}</span>
                  </p>
                  <p className="mt-1 text-[13px] text-ink-2">
                    {card.detail} · {card.fee} · {card.steps}
                  </p>
                  {selected && !isBest && !pinnedVenue && quote.final && best && moreTxs(best, card) > 0 ? (
                    <p className="mt-1.5 text-[13px] leading-relaxed text-ink-2">
                      {best.name} pays {pctAhead(best.amountOut, card.amountOut)} more but needs {moreTxs(best, card)} more{" "}
                      {moreTxs(best, card) === 1 ? "transaction" : "transactions"}.
                    </p>
                  ) : null}
                </button>

                {card.venue === "aether" ? (
                  <div className="px-3 pb-3">
                    <RouteDisplay quote={quote} tokenIn={tokenIn} tokenOut={tokenOut} defaultOpen={selected} />
                  </div>
                ) : null}
              </div>
            );
          })}

          {quote.incomplete ? <MissingVenue venue="aether" name="Aether" text="Waiting for pools…" /> : null}
          {apiMissing ? <MissingVenue venue="api" name="Uniswap" text="No quote" /> : null}
          {apiPending ? <MissingVenue venue="api" name="Uniswap" text="Waiting for a quote…" /> : null}
          {lifiMissing ? <MissingVenue venue="lifi" name="LI.FI" text="No quote" title={lifiMissing.reason} /> : null}
          {lifiPending ? <MissingVenue venue="lifi" name="LI.FI" text="Waiting for a quote…" /> : null}

        </div>
      ) : null}
    </section>
  );
}

/** A venue that has nothing to offer for this trade, in one line. */
function MissingVenue({ venue, name, text, title }: { venue: Venue; name: string; text: string; title?: string }) {
  return (
    <div title={title} className="flex items-center gap-2 rounded-field border border-dashed border-line px-3 py-2.5 text-[13px] text-ink-2">
      <VenueMark venue={venue} muted />
      <span className="font-medium">{name}</span>
      <span className="ml-auto">{text}</span>
    </div>
  );
}

function VenueMark({ venue, muted = false }: { venue: Venue; muted?: boolean }) {
  const color = muted ? "var(--color-ink-3)" : venue === "lifi" ? "var(--color-venue-lifi)" : venue === "api" ? "var(--color-venue-api)" : "var(--color-accent)";
  if (venue === "lifi") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M3 3v10h10" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        <circle cx="11" cy="5" r="2" fill={color} />
      </svg>
    );
  }
  if (venue === "api") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6" stroke={color} strokeWidth="1.8" />
        <path d="M5.5 8h5" stroke={color} strokeWidth="1.8" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <span className="flex size-3.5 items-center justify-center">
      <AetherMark size={13} style={{ color }} />
    </span>
  );
}
