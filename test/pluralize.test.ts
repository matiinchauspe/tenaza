import { expect, test } from "bun:test";
import { pluralize } from "../src/pluralize";

test("adds an s unless the count is one", () => {
  expect(pluralize(1, "file")).toBe("1 file");
  expect(pluralize(0, "file")).toBe("0 files");
  expect(pluralize(2, "file")).toBe("2 files");
});

test("uses the given plural for a noun that does not take an s", () => {
  expect(pluralize(1, "entry", "entries")).toBe("1 entry");
  expect(pluralize(2, "entry", "entries")).toBe("2 entries");
});

test("prints a count that is not a whole number of zero or more as is, with the plural", () => {
  expect(pluralize(-1, "file")).toBe("-1 files");
  expect(pluralize(1.5, "file")).toBe("1.5 files");
});

test("pluralizes the last word of a multi-word noun", () => {
  expect(pluralize(1, "log line")).toBe("1 log line");
  expect(pluralize(3, "log line")).toBe("3 log lines");
});
