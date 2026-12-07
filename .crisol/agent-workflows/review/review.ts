#!/usr/bin/env bun
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { commentableLines, partitionByDiff } from "./diff-lines";
import { deriveVerdict, EXTRACTION_REQUEST, parseExtraction } from "./findings";
import { buildReviewRequest, readYunqueSha, reviewBody } from "./review-request";
import { fillTemplate } from "./template";

const AGENT = "claude-code";
const MODEL = "opus";
const MAX_ITERATIONS = 2;
const RUN_TIMEOUT_MINUTES = 30;
const EXTRACT_TIMEOUT_MINUTES = 5;

export const TEMPLATE_PATH = path.join(import.meta.dir, "prompt.md");

interface RunResult {
  run: string;
  branch: string;
  status: string;
  reason?: string;
  fetchBack: boolean;
  finalMessage?: string;
}

export interface ReviewOptions {
  inputsDir: string;
  outDir: string;
  env: Record<string, string | undefined>;
  cwd: string;
  templatePath?: string;
}

function git(cwd: string, args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`\`git ${args.join(" ")}\` failed: ${proc.stderr.toString().trim()}`);
  }
  return proc.stdout.toString();
}

function required(env: ReviewOptions["env"], name: string): string {
  const value = env[name];
  if (value === undefined || value === "") throw new Error(`${name} is not set`);
  return value;
}

/**
 * The one place that names the agent and the model. On CI the runner is a disposable VM and the
 * agent holds no GitHub token, so the Run goes without a container; locally it keeps Docker.
 */
async function crisolRun(options: ReviewOptions, args: string[], timeoutMinutes: number): Promise<RunResult> {
  const hostMode = options.env.CI === "true" ? ["--no-container"] : [];
  const argv = ["crisol", "run", ...args, "--json", "--adapter", AGENT, "--model", MODEL, "--timeout", String(timeoutMinutes), ...hostMode];
  const proc = Bun.spawn(argv, { cwd: options.cwd, env: options.env, stdout: "pipe", stderr: "inherit" });
  const stdout = await new Response(proc.stdout).text();
  await proc.exited;
  // Crisol's exit code is not the outcome: a failed Run can still print its Run result.
  const line = stdout.trim().split("\n").at(-1);
  if (line === undefined || line === "") {
    throw new Error(`\`crisol run\` printed no Run result (exit ${proc.exitCode}); see the log`);
  }
  try {
    return JSON.parse(line) as RunResult;
  } catch {
    throw new Error(`\`crisol run\` printed something that is not a Run result: ${line.slice(0, 200)}`);
  }
}

function contextFiles(dir: string): string[] {
  return readdirSync(dir)
    .sort()
    .map((name) => path.join(dir, name))
    .filter((file) => statSync(file).isFile())
    // Crisol refuses a blank --context file, and a fresh PR leaves several inputs blank.
    .filter((file) => readFileSync(file, "utf8").trim() !== "");
}

function outcomeReason(result: RunResult): string {
  if (result.status === "parked") return `the agent parked the Run: ${result.finalMessage?.trim() || "no final message"}`;
  return `the Crisol Run ended ${result.status}${result.reason ? `: ${result.reason}` : ""}`;
}

async function runReview(options: ReviewOptions): Promise<void> {
  const { env, cwd, outDir } = options;
  const pr = required(env, "PR_NUMBER");
  const branch = required(env, "BRANCH");
  const headSha = required(env, "HEAD_SHA");
  const baseRef = required(env, "BASE_REF");

  // Crisol's Clone sees only the host's local refs, so the fixed point travels as a sha.
  const fixedPoint = git(cwd, ["merge-base", `origin/${baseRef}`, headSha]).trim();
  const taskText = [
    `- Pull request: #${pr}, branch \`${branch}\``,
    `- Head: \`${headSha}\``,
    `- Fixed point: \`${fixedPoint}\`, where this branch left \`origin/${baseRef}\``,
  ].join("\n");
  const task = fillTemplate(readFileSync(options.templatePath ?? TEMPLATE_PATH, "utf8"), taskText);
  const taskFile = path.join(outDir, "task.md");
  writeFileSync(taskFile, task);

  const contexts = contextFiles(options.inputsDir).flatMap((file) => ["--context", file]);
  const run = await crisolRun(
    options,
    ["--file", taskFile, ...contexts, "--base", headSha, "--max-iterations", String(MAX_ITERATIONS)],
    RUN_TIMEOUT_MINUTES,
  );
  if (run.status !== "verified") throw new Error(outcomeReason(run));
  if (!run.fetchBack) throw new Error(`Fetch-back did not bring \`${run.branch}\` into the checkout`);

  const requestFile = path.join(outDir, "extract.md");
  writeFileSync(requestFile, EXTRACTION_REQUEST);
  const extracted = await crisolRun(options, ["--continue", run.branch, "--file", requestFile, "--extract"], EXTRACT_TIMEOUT_MINUTES);
  const parsed = parseExtraction(extracted.finalMessage ?? "");
  if (!parsed.ok) throw new Error(parsed.reason);
  const { extraction } = parsed;

  const tip = git(cwd, ["rev-parse", `${run.branch}^{commit}`]).trim();
  const diff = git(cwd, ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", `origin/${baseRef}...${tip}`]);
  const { inline, dropped } = partitionByDiff(extraction.findings, commentableLines(diff));
  const { verdict, mismatch } = deriveVerdict(extraction);
  const yunqueSha = readYunqueSha(readFileSync(path.join(git(cwd, ["rev-parse", "--show-toplevel"]).trim(), ".fragua/lock"), "utf8"));
  const body = reviewBody({ verdict, summary: extraction.summary, mismatch, dropped, stamp: { agent: AGENT, model: MODEL, yunqueSha } });

  writeFileSync(path.join(outDir, "review-request.json"), JSON.stringify(buildReviewRequest({ commitId: tip, body, inline })));
  writeFileSync(path.join(outDir, "verdict.txt"), `${verdict}\n`);
  writeFileSync(path.join(outDir, "green-prefix.txt"), `${tip}\n`);
}

/** Nothing here calls GitHub; the workflow publishes the outputs. */
export async function review(options: ReviewOptions): Promise<number> {
  mkdirSync(options.outDir, { recursive: true });
  try {
    await runReview(options);
    return 0;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    writeFileSync(path.join(options.outDir, "failure_reason.txt"), `${reason}\n`);
    console.error(`review: ${reason}`);
    return 1;
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { inputs: { type: "string" }, out: { type: "string" } } });
  if (values.inputs === undefined || values.out === undefined) {
    console.error("Usage: bun review.ts --inputs <dir> --out <dir>");
    process.exit(2);
  }
  process.exit(await review({ inputsDir: values.inputs, outDir: values.out, env: process.env, cwd: process.cwd() }));
}
