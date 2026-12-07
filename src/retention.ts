/**
 * How long an archived Session's record would stay in TENAZA_HOME before
 * deletion. Nothing deletes yet: whether to, and after how long, is an open
 * product decision that would amend ADR 0002's append-only log.
 */
export const ARCHIVE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** Milliseconds for a ts exactly as `toISOString()` writes it, else undefined. */
function canonicalMs(ts: string): number | undefined {
  const ms = Date.parse(ts);
  if (Number.isNaN(ms) || new Date(ms).toISOString() !== ts) return undefined;
  return ms;
}

/**
 * Takes the same inputs as `isArchived`: this id's latest archive ts
 * (`latestArchiveTimestamps`) and its `lastEventTs` from
 * `closedOutSessionIndex(..., readTouchedTimestamps(home))` — the one that
 * already folds in the `.touched` time, as the board does. A raw event ts
 * misses tool calls, which write no Event, and would expire a resumed
 * Session. A Session with any activity after its archive is no longer
 * archived, so it never expires.
 *
 * Times are compared as parsed instants, never as strings, and only in the
 * exact `toISOString()` form every writer uses. Any other form, on either
 * side, keeps the record: deleting is the one outcome that cannot be undone.
 * Exactly at the window still keeps it, like `TERMINO_WINDOW_MS`'s edge.
 *
 * A judgement on one snapshot: a deleter must re-read both times right
 * before it deletes, or a resume in between loses its log.
 *
 * Import-free on purpose, like `board.ts`, so any caller can use it.
 */
export function isExpired(archivedAt: string | undefined, lastEventTs: string | undefined, now: Date): boolean {
  if (archivedAt === undefined) return false;
  const archivedMs = canonicalMs(archivedAt);
  if (archivedMs === undefined) return false;
  if (lastEventTs !== undefined) {
    const lastMs = canonicalMs(lastEventTs);
    if (lastMs === undefined || lastMs > archivedMs) return false;
  }
  return now.getTime() - archivedMs > ARCHIVE_RETENTION_MS;
}
