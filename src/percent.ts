/** Formats part/total as a percentage string like `42%`. */
export function percent(part: number, total: number): string {
  return `${Math.round((part / total) * 100)}%`;
}
