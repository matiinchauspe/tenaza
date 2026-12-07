import { expect, test } from "bun:test";
import { maxOf, mean, median } from "../src/stats";

test("mean, median and max of a plain list", () => {
  expect(mean([1, 2, 3])).toBe(2);
  expect(median([3, 1, 2])).toBe(2);
  expect(maxOf([1, 5, 3])).toBe(5);
});
