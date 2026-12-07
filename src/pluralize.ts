/** Returns `1 file`, `2 files`: the noun with an `s` unless the count is exactly one. */
export function pluralize(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}
