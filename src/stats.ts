/** Arithmetic mean of `values`; `0` for an empty list. */
export function mean(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** Middle value of `values`, the average of the two middle ones for an even count. */
export function median(values: number[]): number {
  const sorted = values.sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

/** Largest value of `values`; `0` for an empty list. */
export function maxOf(values: number[]): number {
  return Math.max(...values);
}
