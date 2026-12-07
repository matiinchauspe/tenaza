import { describe, expect, test } from "bun:test";
import { formatDuration } from "../src/duration";

describe("formatDuration", () => {
  test("zero is 0s", () => {
    expect(formatDuration(0)).toBe("0s");
  });

  test("partial seconds round down", () => {
    expect(formatDuration(999)).toBe("0s");
    expect(formatDuration(1999)).toBe("1s");
  });

  test("under a minute shows seconds only", () => {
    expect(formatDuration(5000)).toBe("5s");
    expect(formatDuration(59_999)).toBe("59s");
  });

  test("a minute or more shows minutes and seconds", () => {
    expect(formatDuration(60_000)).toBe("1m 0s");
    expect(formatDuration(65_000)).toBe("1m 5s");
    expect(formatDuration(65_999)).toBe("1m 5s");
    expect(formatDuration(119_999)).toBe("1m 59s");
    expect(formatDuration(3_600_000)).toBe("60m 0s");
  });

  test("a negative duration clamps to 0s", () => {
    expect(formatDuration(-500)).toBe("0s");
    expect(formatDuration(-65_000)).toBe("0s");
  });

  test("a non-finite duration prints the no-value marker", () => {
    expect(formatDuration(Number.NaN)).toBe("—");
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe("—");
    expect(formatDuration(Number.NEGATIVE_INFINITY)).toBe("—");
  });
});
