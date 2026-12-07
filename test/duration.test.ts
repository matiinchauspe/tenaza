import { expect, test } from "bun:test";
import { formatDuration } from "../src/duration";

test("formats seconds and minutes", () => {
  expect(formatDuration(5000)).toBe("5s");
  expect(formatDuration(65_000)).toBe("1m 5s");
});
