/** Formats part/total as a percentage string like `42%`. A `total` of 0 or less gives `0%` — it never divides by zero. */
export function percent(part: number, total: number): string {
  if (total <= 0) return "0%";
  return `${Math.round((part * 100) / total)}%`;
}
