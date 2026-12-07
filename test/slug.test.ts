import { expect, test } from "bun:test";
import { slugify } from "../src/slug";

test("lowercases and joins words with dashes", () => {
  expect(slugify("Hello World")).toBe("hello-world");
});
