/**
 * Formats part/total as a percentage string like `42%`.
 *
 * `part` and `total` are whole-number counts: exact halves round up only for whole numbers.
 * The result is plainly rounded and not clamped — 999 of 1000 gives `100%`, 1 of 1000 gives `0%`,
 * and a `part` above `total` or below 0 gives a value outside 0–100%.
 * A `total` of 0 or less, or any non-finite input or result, gives `0%` — it never prints `NaN%` or `Infinity%`.
 */
export function percent(part: number, total: number): string {
  if (!(total > 0)) return "0%";
  const value = Math.round((part * 100) / total);
  return Number.isFinite(value) ? `${value}%` : "0%";
}
