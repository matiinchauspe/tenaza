import { isArchived } from "./sessions";

/** How long an archived Session's record stays in TENAZA_HOME before tenaza deletes it. */
export const ARCHIVE_RETENTION_DAYS = 7;

/**
 * Takes the same ISO-8601 inputs as `isArchived`: this id's latest archive ts
 * (`latestArchiveTimestamps`) and its last event ts. A Session resumed after
 * its archive is no longer archived, so it never expires. An archive time that
 * does not parse keeps the record: deleting is the one outcome that cannot be
 * undone.
 */
export function isExpired(archivedAt: string | undefined, lastEventTs: string | undefined, now: Date): boolean {
  if (archivedAt === undefined || !isArchived(archivedAt, lastEventTs)) return false;
  const archivedMs = Date.parse(archivedAt);
  if (Number.isNaN(archivedMs)) return false;
  return now.getTime() - archivedMs > ARCHIVE_RETENTION_DAYS * 24 * 60 * 60 * 1000;
}
