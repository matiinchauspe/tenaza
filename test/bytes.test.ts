import { expect, test } from "bun:test";
import { formatBytes } from "../src/bytes";

test("formats bytes, kilobytes and megabytes", () => {
  expect(formatBytes(512)).toBe("512 B");
  expect(formatBytes(1536)).toBe("1.5 KB");
  expect(formatBytes(2 * 1024 * 1024)).toBe("2.0 MB");
});
