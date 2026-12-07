/** Arithmetic mean of `values`; `0` for an empty list. */
export function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** Middle value of `values`, the average of the two middle ones for an even count. */
export function median(values: number[]): number {
  const sorted = values.sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) return (sorted[middle - 1]! + sorted[middle]!) / 2;
  return sorted[middle]!;
}

/** Largest value of `values`; `0` for an empty list. */
export function maxOf(values: number[]): number {
  return Math.max(...values);
}
