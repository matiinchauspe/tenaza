import { describe, expect, test } from "bun:test";
import type { Finding } from "./findings";
import { buildReviewRequest, readYunqueSha, reviewBody } from "./review-request";

const SHA = "b609606a2373e5ff2b2334ba45a64a7405370c78";
const stamp = { agent: "claude-code", model: "opus", yunqueSha: SHA };

const finding = (over: Partial<Finding> = {}): Finding => ({
  path: "src/a.ts",
  line: 7,
  body: "Off by one.",
  severity: "WARNING real",
  standing: "confirmed",
  ...over,
});

describe("readYunqueSha", () => {
  test("reads the pinned sha from .fragua/lock", () => {
    expect(readYunqueSha(`yunque@${SHA}\nyun-review-work\n`)).toBe(SHA);
  });

  test("a lock without a yunque@<sha> line is an error", () => {
    expect(() => readYunqueSha("yun-review-work\n")).toThrow(".fragua/lock");
  });
});

describe("reviewBody", () => {
  test("opens with the verdict and the stamp, then the summary", () => {
    const body = reviewBody({ verdict: "APPROVED", summary: "Looks right.", dropped: [], stamp });
    expect(body).toBe(`**APPROVED** · \`claude-code / opus / yunque@${SHA}\`\n\nLooks right.`);
  });

  test("names a verdict mismatch", () => {
    const body = reviewBody({ verdict: "ESCALATED", summary: "s", mismatch: "The agent said APPROVED but…", dropped: [], stamp });
    expect(body).toContain("\n\n> The agent said APPROVED but…");
  });

  test("lists every dropped finding with where it pointed", () => {
    const body = reviewBody({
      verdict: "ESCALATED",
      summary: "s",
      dropped: [finding(), finding({ path: "README.md", line: 1, severity: "CRITICAL", standing: "decision", body: "Pick A or B." })],
      stamp,
    });
    expect(body).toContain("Findings off the diff");
    expect(body).toContain("- `src/a.ts:7` · WARNING real · confirmed — Off by one.");
    expect(body).toContain("- `README.md:1` · CRITICAL · needs a person's decision — Pick A or B.");
  });
});

describe("buildReviewRequest", () => {
  test("is a COMMENT review on the commit, with one right-side comment per inline finding", () => {
    const request = buildReviewRequest({ commitId: "abc", body: "B", inline: [finding()] });
    expect(request).toEqual({
      commit_id: "abc",
      event: "COMMENT",
      body: "B",
      comments: [{ path: "src/a.ts", line: 7, side: "RIGHT", body: "**WARNING real** · confirmed\n\nOff by one." }],
    });
  });
});
