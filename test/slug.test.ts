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

  test("folds letters that have no accent to strip", () => {
    expect(slugify("Straße")).toBe("strasse");
    expect(slugify("Æsir Øresund Œuvre")).toBe("aesir-oresund-oeuvre");
    expect(slugify("Łódź Đorđe þorn")).toBe("lodz-dorde-thorn");
  });

  test("drops apostrophes and invisible characters inside a word", () => {
    expect(slugify("Don't stop")).toBe("dont-stop");
    expect(slugify("it\u2019s")).toBe("its");
    expect(slugify("a\u00adb\u200bc")).toBe("abc");
  });

  test("returns an empty slug when nothing Latin is left", () => {
    expect(slugify("")).toBe("");
    expect(slugify("  --- ")).toBe("");
    expect(slugify("東京")).toBe("");
  });

  test("NFKD spells out compatibility symbols and fullwidth text", () => {
    expect(slugify("x² + y³")).toBe("x2-y3");
    expect(slugify("½ cup")).toBe("1-2-cup");
    expect(slugify("Ｆｕｌｌ１ ﬁle")).toBe("full1-file");
  });
});
