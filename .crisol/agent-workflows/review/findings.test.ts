import { describe, expect, test } from "bun:test";
import { deriveVerdict, parseExtraction } from "./findings";
import type { Extraction, Finding } from "./findings";

const finding = (over: Partial<Finding> = {}): Finding => ({
  path: "src/a.ts",
  line: 3,
  body: "b",
  severity: "SUGGESTION",
  standing: "confirmed",
  ...over,
});

const block = (value: unknown) => `<output>${JSON.stringify(value)}</output>`;

describe("parseExtraction", () => {
  const valid: Extraction = { verdict: "APPROVED", summary: "ok", findings: [finding()] };

  test("reads the <output> block's JSON", () => {
    expect(parseExtraction(`Done.\n\n${block(valid)}`)).toEqual({ ok: true, extraction: valid });
  });

  test("takes the last <output> block when the message quotes an earlier one", () => {
    const earlier = { ...valid, verdict: "ESCALATED" };
    const parsed = parseExtraction(`${block(earlier)}\nrevised:\n${block(valid)}`);
    expect(parsed).toEqual({ ok: true, extraction: valid });
  });

  test("strips one ```json fence inside the block", () => {
    const text = "<output>\n```json\n" + JSON.stringify(valid) + "\n```\n</output>";
    expect(parseExtraction(text)).toEqual({ ok: true, extraction: valid });
  });

  test("a message with no <output> block fails", () => {
    const parsed = parseExtraction("I reviewed it, all good.");
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toContain("no <output> block");
  });

  test("invalid JSON fails", () => {
    const parsed = parseExtraction("<output>{verdict: APPROVED}</output>");
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toContain("not valid JSON");
  });

  test.each([
    [{ ...valid, verdict: "LGTM" }, "verdict"],
    [{ ...valid, summary: 3 }, "summary"],
    [{ ...valid, findings: {} }, "findings"],
    [{ ...valid, findings: [finding({ line: 0 })] }, "findings[0].line"],
    [{ ...valid, findings: [finding({ line: 2.5 })] }, "findings[0].line"],
    [{ ...valid, findings: [finding(), finding({ path: "" })] }, "findings[1].path"],
    [{ ...valid, findings: [finding({ body: "  " })] }, "findings[0].body"],
    [{ ...valid, findings: [finding({ severity: "WARNING" as Finding["severity"] })] }, "findings[0].severity"],
    [{ ...valid, findings: [finding({ standing: "Suspect" as Finding["standing"] })] }, "findings[0].standing"],
    [[valid], "an object"],
  ])("a shape that breaks the schema fails, naming the field (%#)", (value, field) => {
    const parsed = parseExtraction(block(value));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toContain(field);
  });

  test("extra fields are dropped, not passed on", () => {
    const parsed = parseExtraction(block({ ...valid, extra: 1, findings: [{ ...finding(), side: "LEFT" }] }));
    expect(parsed).toEqual({ ok: true, extraction: valid });
  });
});

describe("deriveVerdict", () => {
  const extraction = (verdict: Extraction["verdict"], findings: Finding[]): Extraction => ({
    verdict,
    summary: "s",
    findings,
  });

  test.each([
    ["a confirmed CRITICAL", finding({ severity: "CRITICAL", standing: "confirmed" })],
    ["a Suspect CRITICAL", finding({ severity: "CRITICAL", standing: "suspect" })],
    ["a confirmed real WARNING", finding({ severity: "WARNING real", standing: "confirmed" })],
    ["a decision", finding({ severity: "SUGGESTION", standing: "decision" })],
  ])("%s left open escalates", (_, open) => {
    expect(deriveVerdict(extraction("ESCALATED", [open]))).toEqual({ verdict: "ESCALATED" });
  });

  test.each([
    ["a Suspect real WARNING", finding({ severity: "WARNING real", standing: "suspect" })],
    ["a confirmed theoretical WARNING", finding({ severity: "WARNING theoretical", standing: "confirmed" })],
    ["a confirmed SUGGESTION", finding({ severity: "SUGGESTION", standing: "confirmed" })],
  ])("%s left open still approves", (_, open) => {
    expect(deriveVerdict(extraction("APPROVED", [open]))).toEqual({ verdict: "APPROVED" });
  });

  test("an APPROVED extraction that leaves a confirmed CRITICAL open is ESCALATED, and the mismatch is named", () => {
    const critical = finding({ severity: "CRITICAL", standing: "confirmed" });
    const result = deriveVerdict(extraction("APPROVED", [critical]));
    expect(result.verdict).toBe("ESCALATED");
    expect(result.mismatch).toBe("The agent said APPROVED but left open 1 confirmed CRITICAL, so the verdict is ESCALATED.");
  });

  test("an ESCALATED extraction with nothing blocking stays ESCALATED, and the mismatch is named", () => {
    const result = deriveVerdict(extraction("ESCALATED", [finding()]));
    expect(result.verdict).toBe("ESCALATED");
    expect(result.mismatch).toContain("left no blocking finding open");
  });

  test("the mismatch counts every kind left open", () => {
    const open = [
      finding({ severity: "CRITICAL", standing: "confirmed" }),
      finding({ severity: "CRITICAL", standing: "confirmed" }),
      finding({ severity: "WARNING real", standing: "decision" }),
    ];
    expect(deriveVerdict(extraction("APPROVED", open)).mismatch).toBe(
      "The agent said APPROVED but left open 2 confirmed CRITICALs and 1 decision, so the verdict is ESCALATED.",
    );
  });
});
