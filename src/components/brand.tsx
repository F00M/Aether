import type { CSSProperties } from "react";

/*
 * Aether's mark and the connected-account icon, redrawn as geometry from the brand artwork.
 * Both draw in currentColor, so they take the colour of the text around them and follow the theme.
 */

type IconProps = { size?: number; className?: string; style?: CSSProperties };

/** The A in a 21.66 × 24 box: the stroke, its width, and the level-cut foot (filled). */
export const AETHER_MARK = {
  stroke:
    "M1.9 23.4 3.24 19.87C4.36 16.9 8.51 15.32 11.63 17.56L18.04 22.15A1.28 1.28 0 0 0 19.98 20.64L12.82 2.67A1.67 1.67 0 0 0 9.74 2.64L5.83 11.95",
  strokeWidth: 3.2,
  foot: "M3.41 23.94 0.41 22.8 0 23.94Z",
} as const;

/**
 * The A: one stroke that rises from a flat foot, rounds a hump, runs down to the right foot and
 * back up to the apex, then stops short on the left leg. `size` is the height.
 */
export function AetherMark({ size = 24, className, style }: IconProps) {
  return (
    <svg
      width={(size * 21.66) / 24}
      height={size}
      viewBox="0 0 21.66 24"
      fill="none"
      aria-hidden="true"
      className={className}
      style={style}
    >
      <path d={AETHER_MARK.stroke} stroke="currentColor" strokeWidth={AETHER_MARK.strokeWidth} strokeLinejoin="round" />
      {/* The foot is cut level with the baseline rather than square to the stroke. */}
      <path d={AETHER_MARK.foot} fill="currentColor" />
    </svg>
  );
}

/** Head over shoulders, with a dot for the live connection. `size` is the square box. */
export function AccountIcon({ size = 24, className, style }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className}
      style={style}
    >
      <circle cx="12" cy="7.56" r="4.15" stroke="currentColor" strokeWidth="2.33" />
      <rect x="4.98" y="14.98" width="14.04" height="7.85" rx="3.93" stroke="currentColor" strokeWidth="2.33" />
      <circle cx="18.05" cy="1.45" r="1.45" fill="currentColor" />
    </svg>
  );
}
