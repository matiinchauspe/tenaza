/** Minutes of inactivity after which the Daemon closes a Live session on its own. */
export const IDLE_TIMEOUT_MINUTES = 30;

export function isIdle(lastActivityMs: number, nowMs: number): boolean {
  return nowMs - lastActivityMs >= IDLE_TIMEOUT_MINUTES * 60_000;
}
