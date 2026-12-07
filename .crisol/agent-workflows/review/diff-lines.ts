import type { Finding } from "./findings";

export type CommentableLines = Map<string, Set<number>>;

const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Git quotes a path holding a quote, a backslash or a control byte, C-style. */
function unquote(path: string): string {
  if (!path.startsWith('"')) return path;
  return path.slice(1, -1).replace(/\\(.)/g, (_, c: string) => ({ n: "\n", t: "\t" })[c] ?? c);
}

function newSidePath(header: string): string | undefined {
  const raw = unquote(header.slice("+++ ".length));
  if (raw === "/dev/null") return undefined;
  return raw.startsWith("b/") ? raw.slice(2) : raw;
}

/**
 * Reads `git diff` output. Hunk line counts decide where a hunk ends, so an added line that
 * happens to start with `++` is never taken for the next file's header.
 */
export function commentableLines(diff: string): CommentableLines {
  const result: CommentableLines = new Map();
  let lines: Set<number> | undefined;
  let oldLeft = 0;
  let newLeft = 0;
  let next = 0;

  for (const line of diff.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      const mark = line[0];
      if (mark === " " || mark === "+") {
        lines?.add(next);
        next++;
        newLeft--;
      }
      if (mark === " " || mark === "-") oldLeft--;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const path = newSidePath(line);
      lines = undefined;
      if (path !== undefined) {
        lines = result.get(path) ?? new Set();
        result.set(path, lines);
      }
      continue;
    }
    const hunk = HUNK_HEADER.exec(line);
    if (hunk) {
      oldLeft = Number(hunk[1] ?? 1);
      next = Number(hunk[2]);
      newLeft = Number(hunk[3] ?? 1);
    }
  }
  return result;
}

/** GitHub rejects a whole review over one comment off the diff, so such a finding moves to the body. */
export function partitionByDiff(findings: Finding[], lines: CommentableLines): { inline: Finding[]; dropped: Finding[] } {
  const inline: Finding[] = [];
  const dropped: Finding[] = [];
  for (const finding of findings) {
    (lines.get(finding.path)?.has(finding.line) ? inline : dropped).push(finding);
  }
  return { inline, dropped };
}
