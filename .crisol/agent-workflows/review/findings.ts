export const SEVERITIES = ["CRITICAL", "WARNING real", "WARNING theoretical", "SUGGESTION"] as const;
export const STANDINGS = ["confirmed", "suspect", "decision"] as const;
export const VERDICTS = ["APPROVED", "ESCALATED"] as const;

export type Severity = (typeof SEVERITIES)[number];
export type Standing = (typeof STANDINGS)[number];
export type Verdict = (typeof VERDICTS)[number];

export interface Finding {
  path: string;
  line: number;
  body: string;
  severity: Severity;
  standing: Standing;
}

export interface Extraction {
  verdict: Verdict;
  summary: string;
  findings: Finding[];
}

export type ParsedExtraction = { ok: true; extraction: Extraction } | { ok: false; reason: string };

export const EXTRACTION_REQUEST = `Your review is finished. Change no file and make no commit. End this message with one <output> block, the last thing in it, holding only JSON of this shape:

<output>
{"verdict": "APPROVED or ESCALATED", "summary": "one paragraph for the PR's author", "findings": [{"path": "src/file.ts", "line": 12, "body": "what is wrong and why", "severity": "CRITICAL, WARNING real, WARNING theoretical or SUGGESTION", "standing": "confirmed, suspect or decision"}]}
</output>

- \`findings\` lists every finding you left open, never one you fixed. An empty list is fine.
- \`path\` is relative to the repo root, and \`line\` is that file's line at your last commit.
- \`standing\` is \`decision\` for a finding only a person can decide; its body names the decision needed.
- \`verdict\` is the one your review method gave.`;

const OUTPUT_BLOCK = /<output>([\s\S]*?)<\/output>/g;
const JSON_FENCE = /^```(?:json)?[ \t]*\n([\s\S]*?)\n?```$/;

class ShapeError extends Error {}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new ShapeError(`${field} must be one of ${allowed.map((a) => JSON.stringify(a)).join(", ")}`);
  }
  return value as T;
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new ShapeError(`${field} must be a non-empty string`);
  return value;
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ShapeError(`${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

function toFinding(value: unknown, field: string): Finding {
  const raw = record(value, field);
  if (typeof raw.line !== "number" || !Number.isInteger(raw.line) || raw.line < 1) {
    throw new ShapeError(`${field}.line must be a positive integer`);
  }
  return {
    path: text(raw.path, `${field}.path`),
    line: raw.line,
    body: text(raw.body, `${field}.body`),
    severity: oneOf(raw.severity, SEVERITIES, `${field}.severity`),
    standing: oneOf(raw.standing, STANDINGS, `${field}.standing`),
  };
}

function toExtraction(value: unknown): Extraction {
  const raw = record(value, "the extraction");
  if (typeof raw.summary !== "string") throw new ShapeError("summary must be a string");
  if (!Array.isArray(raw.findings)) throw new ShapeError("findings must be an array");
  return {
    verdict: oneOf(raw.verdict, VERDICTS, "verdict"),
    summary: raw.summary,
    findings: raw.findings.map((f, i) => toFinding(f, `findings[${i}]`)),
  };
}

/** The agent writes this message, so nothing in it is trusted until it parses into exactly this shape. */
export function parseExtraction(finalMessage: string): ParsedExtraction {
  const last = [...finalMessage.matchAll(OUTPUT_BLOCK)].at(-1);
  if (last === undefined) return { ok: false, reason: "the extraction's reply has no <output> block" };
  let content = last[1]!.trim();
  const fenced = JSON_FENCE.exec(content);
  if (fenced) content = fenced[1]!.trim();

  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch (error) {
    return { ok: false, reason: `the extraction's <output> block is not valid JSON: ${(error as Error).message}` };
  }
  try {
    return { ok: true, extraction: toExtraction(value) };
  } catch (error) {
    if (error instanceof ShapeError) return { ok: false, reason: `the extraction's <output> block: ${error.message}` };
    throw error;
  }
}

type OpenKind = "confirmed CRITICAL" | "Suspect CRITICAL" | "confirmed real WARNING" | "decision";

function openKind(finding: Finding): OpenKind | undefined {
  if (finding.standing === "decision") return "decision";
  if (finding.severity === "CRITICAL") return finding.standing === "confirmed" ? "confirmed CRITICAL" : "Suspect CRITICAL";
  if (finding.severity === "WARNING real" && finding.standing === "confirmed") return "confirmed real WARNING";
  return undefined;
}

function listCounts(counts: Map<OpenKind, number>): string {
  const parts = [...counts].map(([kind, n]) => `${n} ${kind}${n === 1 ? "" : "s"}`);
  return parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/**
 * An extraction can claim APPROVED over a finding that forbids it, so the verdict is derived from
 * the findings and the stricter one wins.
 */
export function deriveVerdict(extraction: Extraction): { verdict: Verdict; mismatch?: string } {
  const counts = new Map<OpenKind, number>();
  for (const finding of extraction.findings) {
    const kind = openKind(finding);
    if (kind !== undefined) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const derived: Verdict = counts.size > 0 ? "ESCALATED" : "APPROVED";
  if (derived === extraction.verdict) return { verdict: derived };
  if (derived === "ESCALATED") {
    return {
      verdict: "ESCALATED",
      mismatch: `The agent said APPROVED but left open ${listCounts(counts)}, so the verdict is ESCALATED.`,
    };
  }
  return {
    verdict: "ESCALATED",
    mismatch: "The agent said ESCALATED but left no blocking finding open; the stricter verdict, ESCALATED, stands.",
  };
}
