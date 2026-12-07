import { expect, test } from "bun:test";
import { clamp } from "../src/clamp";

test("limits a value to the range", () => {
  expect(clamp(15, 0, 10)).toBe(10);
});
