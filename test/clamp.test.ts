import { describe, expect, test } from "bun:test";
import { clamp } from "../src/clamp";

describe("clamp", () => {
  test("a value above max returns max", () => {
    expect(clamp(15, 0, 10)).toBe(10);
  });

  test("a value below min returns min", () => {
    expect(clamp(-5, 0, 10)).toBe(0);
  });

  test("a value inside the range is returned unchanged", () => {
    expect(clamp(7, 0, 10)).toBe(7);
  });

  test("the bounds are inclusive", () => {
    expect(clamp(0, 0, 10)).toBe(0);
    expect(clamp(10, 0, 10)).toBe(10);
  });

  test("min === max returns that value", () => {
    expect(clamp(3, 5, 5)).toBe(5);
    expect(clamp(9, 5, 5)).toBe(5);
  });

  test("when min > max, max wins", () => {
    expect(clamp(5, 10, 0)).toBe(0);
    expect(clamp(-100, 10, 0)).toBe(0);
  });

  test("NaN passes through", () => {
    expect(clamp(Number.NaN, 0, 10)).toBeNaN();
    expect(clamp(5, Number.NaN, 10)).toBeNaN();
    expect(clamp(5, 0, Number.NaN)).toBeNaN();
  });

  test("negative and fractional ranges", () => {
    expect(clamp(-20, -10, -5)).toBe(-10);
    expect(clamp(-2.5, -2, -1)).toBe(-2);
    expect(clamp(0.5, 0, 1)).toBe(0.5);
  });

  test("infinite values and bounds", () => {
    expect(clamp(Number.POSITIVE_INFINITY, 0, 10)).toBe(10);
    expect(clamp(Number.NEGATIVE_INFINITY, 0, 10)).toBe(0);
    expect(clamp(5, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY)).toBe(5);
  });
});
