/** Minutes of inactivity after which the Daemon closes a Live session on its own. */
export const IDLE_TIMEOUT_MINUTES = 30;

/**
 * Whether a session last active at `lastActivityMs` counts as idle at `nowMs`.
 * A timestamp that is not a finite number (a missing or unparseable time) or
 * that lies in the future (clock skew) never makes a session idle: closing on
 * bad input would end a session nobody let go quiet.
 */
export function isIdle(lastActivityMs: number, nowMs: number): boolean {
  if (!Number.isFinite(lastActivityMs) || !Number.isFinite(nowMs)) return false;
  if (lastActivityMs > nowMs) return false;
  return nowMs - lastActivityMs >= IDLE_TIMEOUT_MINUTES * 60_000;
}
