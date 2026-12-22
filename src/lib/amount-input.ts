/**
 * What the amount field holds after an edit, or null when `raw` is not a plain amount and the field
 * keeps what it had. Dropping the odd characters instead turned a pasted "1e5" into 15, "-1" into 1
 * and "1.000.000" into 1.
 */
export function sanitizeAmount(raw: string): string | null {
  const text = raw.replace(/\s/g, "");
  // A phone's decimal keypad follows the device locale; an Indonesian one types "," for the
  // decimal point, so a lone comma is read as one. Commas that group thousands are dropped.
  const plain = /^\d{1,3}(,\d{3})+(\.\d*)?$/.test(text) && !/^\d+,\d+$/.test(text)
    ? text.replaceAll(",", "")
    : text.replace(",", ".");
  if (!/^\d*\.?\d*$/.test(plain)) return null;
  return plain.startsWith(".") ? `0${plain}` : plain;
}

/** A decimal string cut to at most `places` decimals, without trailing zeros. */
export function trimDecimals(value: string, places: number): string {
  const [whole, fraction = ""] = value.split(".");
  const kept = fraction.slice(0, places).replace(/0+$/, "");
  return kept ? `${whole}.${kept}` : whole;
}
