import { describe, expect, test } from "bun:test";
import { slugify } from "../src/slug";

describe("slugify", () => {
  test("lowercases and joins words with dashes", () => {
    expect(slugify("Hello World")).toBe("hello-world");
  });

  test("replaces punctuation and URL-reserved characters", () => {
    expect(slugify("Hello, World!")).toBe("hello-world");
    expect(slugify("a/b?c#d")).toBe("a-b-c-d");
    expect(slugify("../etc")).toBe("etc");
    expect(slugify("Tab\tSep\nLine")).toBe("tab-sep-line");
  });

  test("collapses repeated separators and trims both ends", () => {
    expect(slugify("  Hello   World ")).toBe("hello-world");
    expect(slugify("foo-- bar")).toBe("foo-bar");
  });

  test("folds accented letters to ASCII", () => {
    expect(slugify("Crème Brûlée")).toBe("creme-brulee");
    expect(slugify("İstanbul")).toBe("istanbul");
  });
});
