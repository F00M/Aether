"use client";

import { useState } from "react";

/**
 * Coloured and turning while `busy`, and takes no press then. The icon looks the same every half
 * turn, so it stops at the end of one: a refresh that answers at once is still seen, and none ends
 * in a jump. With motion reduced (Windows' "Animation effects" off) it fades instead of turning.
 * It stays focusable while it works (aria-disabled, not disabled), or a keyboard press lost focus.
 */
export function RefreshButton({
  busy,
  disabled,
  label,
  onClick,
}: {
  busy: boolean;
  disabled: boolean;
  label: string;
  onClick: () => void;
}) {
  const [turning, setTurning] = useState(busy);
  if (busy && !turning) setTurning(true);
  const blocked = busy || disabled;

  return (
    <button
      type="button"
      onClick={blocked ? undefined : onClick}
      title={label}
      aria-label={label}
      aria-disabled={blocked}
      aria-busy={busy}
      className={`flex size-9 items-center justify-center rounded-lg border transition-colors sm:size-8 ${
        turning
          ? "cursor-default border-accent/40 text-accent"
          : blocked
            ? "cursor-default border-line text-ink-3"
            : "border-line text-ink-2 hover:border-line-2 hover:text-ink"
      }`}
    >
      <svg
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
        className={turning ? "animate-half-turn" : undefined}
        onAnimationIteration={() => {
          if (!busy) setTurning(false);
        }}
      >
        <path
          d="M1 4s1-3 7-3a7 7 0 0 1 7 7M15 12s-1 3-7 3a7 7 0 0 1-7-7"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
        <polyline
          points="1,1 1,4 4,4"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <polyline
          points="15,15 15,12 12,12"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </button>
  );
}
