/** How long an archived Session's record stays in TENAZA_HOME before tenaza deletes it. */
export const ARCHIVE_RETENTION_DAYS = 7;

export function isExpired(archivedAt: number, now: number): boolean {
  return now - archivedAt > ARCHIVE_RETENTION_DAYS * 24 * 60 * 60 * 1000;
}
