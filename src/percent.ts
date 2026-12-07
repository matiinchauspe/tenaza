/** Formats part/total as a percentage string like `42%`. A `total` of 0 or less, or any non-finite input or result, gives `0%` — it never prints `NaN%` or `Infinity%`. */
export function percent(part: number, total: number): string {
  if (!(total > 0)) return "0%";
  const value = Math.round((part * 100) / total);
  return Number.isFinite(value) ? `${value}%` : "0%";
}
