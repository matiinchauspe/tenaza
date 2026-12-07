/**
 * Limits `value` to the inclusive range `min`..`max`.
 * Expects `min <= max`; when `min > max` the bounds are not checked and `max` wins.
 * A `NaN` value or bound is not checked either: the result is `NaN`.
 */
export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}
