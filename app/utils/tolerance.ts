/**
 * Formats a tolerance input value to include the ± prefix when the value
 * is numeric. If the user types plain text (e.g., "+/-0.005"), the symbol
 * is left off. If the field is cleared, only "±" remains as a seed.
 *
 * Used identically across all tolerance inputs in the app.
 */
export function formatToleranceValue(value: string): string {
  const cleanValue = value.replace(/±/g, "");
  const hasText = /[^0-9.\-\s]/.test(cleanValue);

  if (hasText) {
    return cleanValue;
  }

  if (cleanValue.trim() === "") {
    return "±";
  }

  return "±" + cleanValue;
}

/**
 * Returns the initial value to show when a tolerance input first receives
 * focus and is currently empty.
 */
export function initToleranceOnFocus(currentValue: string): string {
  return currentValue ? currentValue : "±";
}

/** What to store: the "±" that focusing the field puts there is not a tolerance. */
export function toleranceToSave(value: string): string {
  return value.trim() === "±" ? "" : value;
}

const SIGN = /^(?:±|\+\s*\/?\s*-|-\s*\/\s*\+)\s*/;
const AMOUNT = /^(\d+(?:[.,]\d+)?|[.,]\d+)\s*(.*)$/;
const INCH = /^(?:"|″|”|''|in\.?|inch|inches)$/;

/**
 * Reads a plain symmetric tolerance ("±0.010", "+/- 0.005\"", ".01", "0.25mm")
 * as inches. Returns null when it is anything else, such as "ISO 2768-m",
 * "+0.005/-0.002" or a bare number too large to be meant in inches.
 */
export function toleranceInInches(value: string): number | null {
  const match = AMOUNT.exec(value.trim().toLowerCase().replace(SIGN, ""));
  if (!match) return null;
  const amount = parseFloat(match[1].replace(",", "."));
  const unit = match[2].trim();
  if (!(amount > 0)) return null;

  // 0.25 mm is the metric way to write 0.010", so round to thousandths.
  if (unit === "mm") return Math.round((amount / 25.4) * 1000) / 1000;
  if (INCH.test(unit)) return amount;
  return unit === "" && amount <= 0.1 ? amount : null;
}
