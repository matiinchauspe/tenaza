/**
 * Returns `1 file`, `2 files`: the noun with an `s` unless the count is exactly one.
 * Pass `plural` for a noun whose plural is not a plain `s` (`pluralize(2, "entry", "entries")`).
 */
export function pluralize(count: number, noun: string, plural = `${noun}s`): string {
  return `${count} ${count === 1 ? noun : plural}`;
}
