import type { Finding, Standing, Verdict } from "./findings";

export interface Stamp {
  agent: string;
  model: string;
  yunqueSha: string;
}

export interface ReviewRequest {
  commit_id: string;
  /** Never APPROVE: a bot approval must not count toward a merge rule. */
  event: "COMMENT";
  body: string;
  comments: { path: string; line: number; side: "RIGHT"; body: string }[];
}

const LOCK_PIN = /^yunque@([0-9a-f]{7,40})$/m;

export function readYunqueSha(lock: string): string {
  const pin = LOCK_PIN.exec(lock);
  if (!pin) throw new Error(".fragua/lock has no yunque@<sha> line");
  return pin[1]!;
}

function standingLabel(standing: Standing): string {
  return standing === "decision" ? "needs a person's decision" : standing;
}

export function reviewBody(input: {
  verdict: Verdict;
  summary: string;
  mismatch?: string;
  dropped: Finding[];
  stamp: Stamp;
}): string {
  const { agent, model, yunqueSha } = input.stamp;
  const sections = [`**${input.verdict}** · \`${agent} / ${model} / yunque@${yunqueSha}\``];
  if (input.summary.trim() !== "") sections.push(input.summary.trim());
  if (input.mismatch !== undefined) sections.push(`> ${input.mismatch}`);
  if (input.dropped.length > 0) {
    const items = input.dropped.map(
      (f) => `- \`${f.path}:${f.line}\` · ${f.severity} · ${standingLabel(f.standing)} — ${f.body}`,
    );
    sections.push(["### Findings off the diff", "", ...items].join("\n"));
  }
  return sections.join("\n\n");
}

export function buildReviewRequest(input: { commitId: string; body: string; inline: Finding[] }): ReviewRequest {
  return {
    commit_id: input.commitId,
    event: "COMMENT",
    body: input.body,
    comments: input.inline.map((f) => ({
      path: f.path,
      line: f.line,
      side: "RIGHT",
      body: `**${f.severity}** · ${standingLabel(f.standing)}\n\n${f.body}`,
    })),
  };
}
