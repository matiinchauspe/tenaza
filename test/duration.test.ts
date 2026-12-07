import { expect, test } from "bun:test";
import { formatDuration } from "../src/duration";

test("formatDuration: zero is 0s", () => {
  expect(formatDuration(0)).toBe("0s");
});
