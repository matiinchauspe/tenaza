import { describe, expect, test } from "bun:test";
import { commentableLines, partitionByDiff } from "./diff-lines";
import type { Finding } from "./findings";

const DIFF = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,4 +1,5 @@
 one
-two
+TWO
+++plus
 three
 four
@@ -20,2 +21,3 @@ function f() {
 twenty
+added
 twenty-one
\\ No newline at end of file
diff --git a/old.ts b/old.ts
deleted file mode 100644
index 3333333..0000000
--- a/old.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-gone
-gone too
diff --git a/new file.ts b/new file.ts
new file mode 100644
--- /dev/null
+++ b/new file.ts
@@ -0,0 +1 @@
+hello
diff --git "a/odd\\"name.ts" "b/odd\\"name.ts"
--- "a/odd\\"name.ts"
+++ "b/odd\\"name.ts"
@@ -3 +3 @@
-x
+y
`;

describe("commentableLines", () => {
  const lines = commentableLines(DIFF);

  test("a hunk's context and added lines are commentable on the new side, removed lines are not", () => {
    expect([...lines.get("src/a.ts")!].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 21, 22, 23]);
  });

  test("an added line whose text starts with ++ is content, not a file header", () => {
    expect(lines.has("plus")).toBe(false);
    expect(lines.get("src/a.ts")!.has(3)).toBe(true);
  });

  test("a deleted file has no commentable line", () => {
    expect(lines.has("old.ts")).toBe(false);
  });

  test("a path with a space or a quoted path is read as git wrote it", () => {
    expect([...lines.get("new file.ts")!]).toEqual([1]);
    expect([...lines.get('odd"name.ts')!]).toEqual([3]);
  });

  test("an empty diff has nothing to comment on", () => {
    expect(commentableLines("").size).toBe(0);
  });
});

describe("partitionByDiff", () => {
  const finding = (path: string, line: number): Finding => ({
    path,
    line,
    body: "b",
    severity: "SUGGESTION",
    standing: "confirmed",
  });

  test("keeps findings on a diff line inline and drops the rest", () => {
    const lines = commentableLines(DIFF);
    const onDiff = finding("src/a.ts", 22);
    const offLine = finding("src/a.ts", 10);
    const offFile = finding("README.md", 1);
    expect(partitionByDiff([onDiff, offLine, offFile], lines)).toEqual({
      inline: [onDiff],
      dropped: [offLine, offFile],
    });
  });
});
