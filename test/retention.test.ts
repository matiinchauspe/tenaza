import { describe, expect, test } from "bun:test";
import { ARCHIVE_RETENTION_DAYS, isExpired } from "../src/retention";

const DAY = 24 * 60 * 60 * 1000;
const archivedAt = "2026-01-01T00:00:00.000Z";
const at = (ms: number) => new Date(Date.parse(archivedAt) + ms);

describe("isExpired", () => {
  test("a Session never archived never expires", () => {
    expect(isExpired(undefined, undefined, at(100 * DAY))).toBe(false);
  });

  test("an archive older than the window expires", () => {
    expect(isExpired(archivedAt, archivedAt, at(ARCHIVE_RETENTION_DAYS * DAY + 1))).toBe(true);
  });

  test("an archive exactly at the window does not expire yet", () => {
    expect(isExpired(archivedAt, archivedAt, at(ARCHIVE_RETENTION_DAYS * DAY))).toBe(false);
  });

  test("an old archive with no event after it expires", () => {
    expect(isExpired(archivedAt, undefined, at(ARCHIVE_RETENTION_DAYS * DAY + 1))).toBe(true);
  });

  test("a Session resumed after its archive never expires", () => {
    const resumed = at(3 * DAY).toISOString();
    expect(isExpired(archivedAt, resumed, at(8 * DAY))).toBe(false);
  });

  test("an archive time that does not parse keeps the record", () => {
    expect(isExpired("not-a-date", undefined, at(100 * DAY))).toBe(false);
  });
});
