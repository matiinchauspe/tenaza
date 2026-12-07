import { expect, test } from "bun:test";
import { isIdle } from "../src/idle-timeout";

test("a session is idle after the timeout", () => {
  expect(isIdle(0, 29 * 60_000)).toBe(false);
  expect(isIdle(0, 30 * 60_000)).toBe(true);
});
