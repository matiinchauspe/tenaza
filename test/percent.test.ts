import { expect, test } from "bun:test";
import { percent } from "../src/percent";

test("formats a share as a percentage", () => {
  expect(percent(1, 4)).toBe("25%");
  expect(percent(1, 3)).toBe("33%");
});
