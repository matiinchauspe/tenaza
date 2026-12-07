import { describe, expect, test } from "bun:test";
import { ARCHIVE_RETENTION_MS, isExpired } from "../src/retention";

const DAY = 24 * 60 * 60 * 1000;
const archivedAt = "2026-01-01T00:00:00.000Z";
const at = (ms: number) => new Date(Date.parse(archivedAt) + ms);

describe("isExpired", () => {
  test("a Session never archived never expires", () => {
    expect(isExpired(undefined, undefined, at(100 * DAY))).toBe(false);
  });

  test("an archive older than the window expires", () => {
    expect(isExpired(archivedAt, archivedAt, at(ARCHIVE_RETENTION_MS + 1))).toBe(true);
  });

  test("an archive exactly at the window does not expire yet", () => {
    expect(isExpired(archivedAt, archivedAt, at(ARCHIVE_RETENTION_MS))).toBe(false);
  });

  test("an old archive with no event after it expires", () => {
    expect(isExpired(archivedAt, undefined, at(ARCHIVE_RETENTION_MS + 1))).toBe(true);
  });

  test("an event 1ms after the archive is a resume and keeps the record", () => {
    expect(isExpired(archivedAt, at(1).toISOString(), at(30 * DAY))).toBe(false);
  });

  test("an event 1ms before the archive does not stop it expiring", () => {
    expect(isExpired(archivedAt, at(-1).toISOString(), at(30 * DAY))).toBe(true);
  });

  test("an event in the same millisecond as the archive is not a resume", () => {
    expect(isExpired(archivedAt, archivedAt, at(30 * DAY))).toBe(true);
  });

  test("a Session resumed after its archive never expires", () => {
    const resumed = at(3 * DAY).toISOString();
    expect(isExpired(archivedAt, resumed, at(8 * DAY))).toBe(false);
  });

  test("an archive time that does not parse keeps the record", () => {
    expect(isExpired("not-a-date", undefined, at(100 * DAY))).toBe(false);
  });
});

describe("isExpired keeps the record whenever a time is not canonical", () => {
  const now = at(30 * DAY);

  test("an archive time without milliseconds keeps the record", () => {
    expect(isExpired("2026-01-01T00:00:00Z", "2026-01-01T00:00:00.500Z", now)).toBe(false);
  });

  test("an archive time with an offset keeps the record", () => {
    expect(isExpired("2026-01-01T02:00:00+02:00", "2026-01-01T01:00:00.000Z", now)).toBe(false);
  });

  test("an archive time with no zone keeps the record", () => {
    expect(isExpired("2026-01-01T00:00:00", undefined, now)).toBe(false);
  });

  test("a last event time that does not parse keeps the record", () => {
    expect(isExpired(archivedAt, "", now)).toBe(false);
    expect(isExpired(archivedAt, "0", now)).toBe(false);
  });

  test("an unparseable archive time next to a real last event keeps the record", () => {
    expect(isExpired("not-a-date", archivedAt, now)).toBe(false);
  });

  test("an invalid now keeps the record", () => {
    expect(isExpired(archivedAt, archivedAt, new Date(Number.NaN))).toBe(false);
  });

  test("an archive time after now keeps the record", () => {
    expect(isExpired(at(DAY).toISOString(), undefined, at(0))).toBe(false);
  });
});
