import { expect, test } from "bun:test";
import { IDLE_TIMEOUT_MINUTES, isIdle } from "../src/idle-timeout";

const TIMEOUT_MS = IDLE_TIMEOUT_MINUTES * 60_000;

test("a session is idle after the timeout", () => {
  expect(isIdle(0, 29 * 60_000)).toBe(false);
  expect(isIdle(0, 30 * 60_000)).toBe(true);
});

test("a session is idle from the exact millisecond the timeout is reached", () => {
  const last = Date.UTC(2026, 0, 1);
  expect(isIdle(last, last + TIMEOUT_MS - 1)).toBe(false);
  expect(isIdle(last, last + TIMEOUT_MS)).toBe(true);
});

test("a last activity in the future never makes a session idle", () => {
  expect(isIdle(TIMEOUT_MS * 2, 0)).toBe(false);
});

test("a missing or unparseable timestamp never makes a session idle", () => {
  expect(isIdle(new Date("not a date").getTime(), Date.now())).toBe(false);
  expect(isIdle(Number.NaN, Date.now())).toBe(false);
  expect(isIdle(0, Number.NaN)).toBe(false);
  expect(isIdle(Number.NEGATIVE_INFINITY, Date.now())).toBe(false);
});
