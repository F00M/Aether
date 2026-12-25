import type { ReactNode } from "react";

/** One line of a form's summary: what it is, and its value at the other end. */
export function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <dt className="shrink-0 text-ink-2">{label}</dt>
      <dd className="nums min-w-0 text-right text-ink">{children}</dd>
    </div>
  );
}

/** One line of a card's list of facts; the list draws the rules between them. */
export function FactRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 py-2.5">
      <dt className="shrink-0 text-ink-2">{label}</dt>
      <dd className="nums min-w-0 truncate text-right text-[14px] text-ink">{children}</dd>
    </div>
  );
}

/** A card's headline value under its name, and what else there is to say of it; the list lays out several side by side. */
export function Figure({ label, note, children }: { label: string; note?: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[13px] text-ink-2">{label}</dt>
      <dd className="nums mt-0.5 truncate text-[22px] font-semibold tracking-[-0.02em] text-ink">{children}</dd>
      {note ? <dd className="nums mt-1 text-[13px] text-ink-2">{note}</dd> : null}
    </div>
  );
}

/** A contract's address, leading to it on the explorer. */
export function ContractLink({ address, children }: { address: string; children: ReactNode }) {
  return (
    <a
      href={`https://sepolia.etherscan.io/address/${address}`}
      target="_blank"
      rel="noreferrer"
      // The padding is tap area only; the negative margin keeps the row's height.
      className="-my-2.5 inline-block py-2.5 underline decoration-line-2 underline-offset-2 transition-colors hover:text-accent"
    >
      {children} ↗
    </a>
  );
}
