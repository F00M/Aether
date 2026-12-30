"use client";

import type { ReactNode } from "react";
import { formatUnits } from "viem";

import type { TokenLike } from "@/components/ui/token-icon";
import { sanitizeAmount } from "@/lib/amount-input";
import { formatAmount } from "@/lib/format";

/** An amount of one token to type in, with what there is to spend beside it: pressing that fills it all in. */
export function AmountField({
  label,
  token,
  icon,
  value,
  onChange,
  available,
  disabled = false,
}: {
  label: string;
  token: Pick<TokenLike, "symbol" | "decimals">;
  icon: ReactNode;
  value: string;
  onChange: (value: string) => void;
  /** null until it is known. */
  available: { label: string; amount: bigint } | null;
  disabled?: boolean;
}) {
  return (
    <div className="rounded-field border border-line bg-inset px-3.5 py-2.5 focus-within:border-accent/60">
      <div className="flex items-center justify-between gap-2 text-[13px] text-ink-2">
        <span>{label}</span>
        {available ? (
          <button
            type="button"
            disabled={disabled || available.amount === 0n}
            onClick={() => onChange(formatUnits(available.amount, token.decimals))}
            // The padding is tap area only; the negative margin keeps the row's height.
            className="nums -my-2.5 min-w-0 truncate py-2.5 pl-3 transition-colors hover:text-accent disabled:hover:text-ink-2"
          >
            {available.label}: {formatAmount(Number(formatUnits(available.amount, token.decimals)), { roundDown: true })}
          </button>
        ) : null}
      </div>
      <div className="mt-1 flex items-center gap-3">
        <input
          aria-label={`${token.symbol} amount`}
          value={value}
          onChange={(event) => {
            const next = sanitizeAmount(event.target.value);
            // Decimals the token does not have cannot be sent, so they are not shown either.
            if (next !== null) onChange(next.includes(".") ? next.slice(0, next.indexOf(".") + 1 + token.decimals) : next);
          }}
          disabled={disabled}
          placeholder="0.0"
          inputMode="decimal"
          autoComplete="off"
          className="amount-input min-w-0 flex-1 bg-transparent text-[22px] outline-none placeholder:text-ink-3 disabled:cursor-not-allowed"
        />
        <span className="flex shrink-0 items-center gap-1.5 text-[14px] font-medium">
          {icon}
          {token.symbol}
        </span>
      </div>
    </div>
  );
}
