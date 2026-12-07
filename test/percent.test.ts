import { expect, test } from "bun:test";
import { percent } from "../src/percent";

test("formats a share as a percentage", () => {
  expect(percent(1, 4)).toBe("25%");
  expect(percent(1, 3)).toBe("33%");
});

test("a zero total gives 0% instead of NaN% or Infinity%", () => {
  expect(percent(0, 0)).toBe("0%");
  expect(percent(3, 0)).toBe("0%");
});

test("an exact half rounds up despite floating-point division", () => {
  expect(percent(23, 40)).toBe("58%");
  expect(percent(29, 200)).toBe("15%");
});

test("a non-finite input or result gives 0% instead of NaN% or Infinity%", () => {
  expect(percent(1, NaN)).toBe("0%");
  expect(percent(NaN, 4)).toBe("0%");
  expect(percent(Infinity, 4)).toBe("0%");
  expect(percent(1e307, 1)).toBe("0%");
});

test("a negative total gives 0%", () => {
  expect(percent(1, -4)).toBe("0%");
});

test("the result is plainly rounded and not clamped", () => {
  expect(percent(0, 5)).toBe("0%");
  expect(percent(5, 5)).toBe("100%");
  expect(percent(999, 1000)).toBe("100%");
  expect(percent(1, 1000)).toBe("0%");
  expect(percent(5, 4)).toBe("125%");
  expect(percent(-1, 2)).toBe("-50%");
});
