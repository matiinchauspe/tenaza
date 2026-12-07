import { expect, test } from "bun:test";
import { maxOf, mean, median } from "../src/stats";

test("mean, median and max of a plain list", () => {
  expect(mean([1, 2, 3])).toBe(2);
  expect(median([3, 1, 2])).toBe(2);
  expect(maxOf([1, 5, 3])).toBe(5);
});

test("median of an even count averages the two middle values", () => {
  expect(median([4, 1, 3, 2])).toBe(2.5);
});

test("mean of an empty list is 0", () => {
  expect(mean([])).toBe(0);
});
