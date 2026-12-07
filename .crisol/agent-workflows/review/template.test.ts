import { describe, expect, test } from "bun:test";
import { fillTemplate } from "./template";

describe("fillTemplate", () => {
  test("replaces every {{task}} with the task", () => {
    expect(fillTemplate("A {{task}} B {{task}}", "X")).toBe("A X B X");
  });

  test("a Template without {{task}} is refused", () => {
    expect(() => fillTemplate("no variable here", "X")).toThrow("has no {{task}}");
  });

  test("any other {{…}} is refused, even beside {{task}}", () => {
    expect(() => fillTemplate("{{task}} and {{model}}", "X")).toThrow("uses {{model}}");
    expect(() => fillTemplate("{{ task }}", "X")).toThrow("uses {{ task }}");
  });

  test("a task that itself holds braces is inserted verbatim", () => {
    expect(fillTemplate("[{{task}}]", "{{x}}")).toBe("[{{x}}]");
  });
});
