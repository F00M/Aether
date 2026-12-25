/**
 * Display formatting. Everything here is presentation-only — never feed the
 * output back into math, always keep the raw number around.
 */

/** A price: the same rules as any other amount. */
export function formatPrice(value: number): string {
  if (!Number.isFinite(value)) return "—";
  return formatAmount(value);
}

export function formatUsd(value: number, opts: { compact?: boolean } = {}): string {
  if (!Number.isFinite(value)) return "—";

  if (opts.compact) {
    return `$${compact(value)}`;
  }

  const abs = Math.abs(value);
  const digits = abs > 0 && abs < 0.01 ? 4 : 2;
  return `$${value.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: digits,
  })}`;
}

/** 1.24M / 892.4K / 12.06B — used in stat tiles and table cells. */
export function compact(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  const sign = value < 0 ? "-" : "";

  if (abs >= 1e12) return `${sign}${(abs / 1e12).toFixed(2)}T`;
  if (abs >= 1e9) return `${sign}${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${sign}${(abs / 1e3).toFixed(1)}K`;
  return `${sign}${abs.toFixed(2)}`;
}

const SUBSCRIPT_DIGITS = "₀₁₂₃₄₅₆₇₈₉";

/**
 * Any token amount or price on screen. Thousands are grouped, and the digits shown follow the size
 * of the number: 155,590.94 · 21.0722 · 0.4221 · 0.0₇1764. The last form counts the zeros after
 * the point instead of writing them out, so a tiny price neither rounds to 0 nor runs off the row.
 */
/**
 * `roundDown` cuts the digits that don't fit instead of rounding them: a minimum that is guaranteed
 * must not read as more than it is.
 */
export function formatAmount(value: number, { roundDown = false }: { roundDown?: boolean } = {}): string {
  if (!Number.isFinite(value) || value === 0) return "0";
  const abs = Math.abs(value);
  if (abs >= 1e15) return value.toExponential(2);
  const rounding: Intl.NumberFormatOptions = roundDown ? { roundingMode: "trunc" } : {};
  if (abs >= 1000) return value.toLocaleString("en-US", { maximumFractionDigits: 2, ...rounding });
  if (abs >= 1) return value.toLocaleString("en-US", { maximumFractionDigits: 4, ...rounding });
  if (abs >= 0.0001) return value.toLocaleString("en-US", { maximumSignificantDigits: 4, ...rounding });

  const [wide, exponent] = abs.toExponential(roundDown ? 8 : 3).split("e");
  const mantissa = roundDown ? wide.slice(0, 5) : wide;
  const zeros = -Number(exponent) - 1;
  const digits = mantissa.replace(".", "").replace(/0+$/, "");
  const count = [...String(zeros)].map((digit) => SUBSCRIPT_DIGITS[Number(digit)]).join("");
  return `${value < 0 ? "-" : ""}0.0${count}${digits}`;
}

/** A headline figure in a tile: no more digits than the size of the number can use. */
export function formatFigure(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (Math.abs(value) >= 1e6) return compact(value);
  if (Math.abs(value) >= 100) return value.toLocaleString("en-US", { maximumFractionDigits: 0 });
  if (Math.abs(value) >= 1) return value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return formatAmount(value);
}

/** A value in USDC, where anything under a cent says no more than that. */
export function formatUsdc(value: number): string {
  if (value > 0 && value < 0.01) return "<0.01";
  if (value > 0 && value < 1) return value.toFixed(2);
  return formatFigure(value);
}

export function formatPercent(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return "—";
  if (Math.abs(value) >= 1000) return `${value.toLocaleString("en-US", { maximumFractionDigits: 0 })}%`;
  return `${value.toFixed(digits)}%`;
}

/** A fee given in bps, with the third decimal only when it has one: 0.30%, 0.225%. */
export function formatFee(bps: number): string {
  return `${(bps / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 3 })}%`;
}

export function formatSignedPercent(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return "—";
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(digits)}%`;
}

const HALF_A_YEAR = 182 * 86_400_000;
/** A day and an hour, in the reader's own time zone: "Dec 30, 04:14". Far off, the year says more than the hour: "Dec 25, 2027". */
export const formatWhen = (ms: number) =>
  new Date(ms).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    ...(Math.abs(ms - Date.now()) > HALF_A_YEAR ? { year: "numeric" } : { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
  });

export function shortenAddress(address: string, chars = 4): string {
  if (address.length <= chars * 2 + 2) return address;
  return `${address.slice(0, chars + 2)}…${address.slice(-chars)}`;
}

/** Parses user keystrokes into a number without throwing on partial input. */
export function parseAmount(input: string): number {
  if (!input) return 0;
  const parsed = Number(input.replace(/,/g, ""));
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}
