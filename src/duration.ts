/**
 * Formats a duration in milliseconds as `1m 5s`, or `5s` under a minute.
 * Partial seconds round down. A negative duration (from clock skew in a
 * `now - ts` subtraction) clamps to `0s`, like `formatAge` in `board.ts`.
 * A non-finite one (`NaN` from an unparseable date, or `Infinity`) has no
 * duration to show, so it prints `—`, `formatAge`'s marker for no value.
 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms)) return "—";
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return minutes > 0 ? `${minutes}m ${rest}s` : `${rest}s`;
}
