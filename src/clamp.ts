/**
 * Limits `value` to the inclusive range `min`..`max`.
 * Expects `min <= max`; when `min > max` the bounds are not checked and `max` wins.
 */
export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}
