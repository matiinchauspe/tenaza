#!/usr/bin/env bun
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { commentableLines, partitionByDiff } from "./diff-lines";
import { createGateRunner, readGates } from "./gate-runner";
import { deriveVerdict, EXTRACTION_REQUEST, parseExtraction } from "./findings";
import { describeWalk, walkGreenPrefix } from "./green-prefix";
import type { Commit } from "./green-prefix";
import { buildReviewRequest, readYunqueSha, reviewBody } from "./review-request";
import { fillTemplate } from "./template";

const AGENT = "claude-code";
const MODEL = "opus";
const MAX_ITERATIONS = 2;
const RUN_TIMEOUT_MINUTES = 30;
const EXTRACT_TIMEOUT_MINUTES = 5;
const INSTALL = ["bun install --frozen-lockfile"];
const GATE_TIMEOUT_MINUTES = 10;
const WALK_BUDGET_MINUTES = 20;

// Files the workflow reads. A stale one from an earlier call would read as this run's outcome.
const OUTPUTS = ["review-request.json", "verdict.txt", "green-prefix.txt", "failure_reason.txt"];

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
  install?: string[];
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

function commitsAbove(cwd: string, base: string, tip: string): Commit[] {
  return git(cwd, ["rev-list", "--reverse", "--topo-order", "--format=%H%x09%s", "--no-commit-header", `${base}..${tip}`])
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [sha, ...subject] = line.split("\t");
      return { sha: sha!, subject: subject.join("\t") };
    });
}

/** A Run that did not converge may still hold good fixes: the Gates only judged its last state. */
async function keepGreenPrefix(options: ReviewOptions, run: RunResult, headSha: string): Promise<Error> {
  const { cwd, env, outDir } = options;
  const reason = outcomeReason(run);
  if (!run.fetchBack) return new Error(`${reason}; its branch did not come back, so no fix is kept`);

  const config = Bun.spawnSync(["git", "show", `${headSha}:.crisol/config.toml`], { cwd, stdout: "pipe", stderr: "pipe" });
  // Read from the base, as Crisol does: a commit of the agent's must not pick its own Gates.
  const gates = config.exitCode === 0 ? readGates(config.stdout.toString()) : [];
  const runner = createGateRunner({
    cwd,
    headSha,
    install: options.install ?? INSTALL,
    gates,
    env: Object.fromEntries(["PATH", "HOME", "CI", "LANG", "TMPDIR"].flatMap((k) => (env[k] === undefined ? [] : [[k, env[k]!]]))),
    gateTimeoutMs: GATE_TIMEOUT_MINUTES * 60_000,
    budgetMs: WALK_BUDGET_MINUTES * 60_000,
  });
  try {
    const walk = await walkGreenPrefix(commitsAbove(cwd, headSha, run.branch), runner.check);
    const last = walk.pushed.at(-1);
    if (last !== undefined) writeFileSync(path.join(outDir, "green-prefix.txt"), `${last.sha}\n`);
    return new Error([reason, describeWalk(walk)].filter((part) => part !== "").join("\n\n"));
  } finally {
    runner.dispose();
  }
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
  if (run.status === "not-converged") throw await keepGreenPrefix(options, run, headSha);
  if (run.status !== "verified") throw new Error(outcomeReason(run));
  if (!run.fetchBack) throw new Error(`Fetch-back did not bring \`${run.branch}\` into the checkout`);

  // Pushed before the extraction pass: the Gates passed on the tip, whatever the review text turns out to be.
  const tip = git(cwd, ["rev-parse", `${run.branch}^{commit}`]).trim();
  writeFileSync(path.join(outDir, "green-prefix.txt"), `${tip}\n`);
  try {
    await extractAndWrite(options, run, tip);
  } catch (error) {
    const pushed = describeWalk({ pushed: commitsAbove(cwd, headSha, tip), dropped: [] });
    throw new Error([error instanceof Error ? error.message : String(error), pushed].filter((part) => part !== "").join("\n\n"));
  }
}

async function extractAndWrite(options: ReviewOptions, run: RunResult, tip: string): Promise<void> {
  const { cwd, outDir } = options;
  const baseRef = required(options.env, "BASE_REF");
  const requestFile = path.join(outDir, "extract.md");
  writeFileSync(requestFile, EXTRACTION_REQUEST);
  const extracted = await crisolRun(options, ["--continue", run.branch, "--file", requestFile, "--extract"], EXTRACT_TIMEOUT_MINUTES);
  const parsed = parseExtraction(extracted.finalMessage ?? "");
  if (!parsed.ok) throw new Error(parsed.reason);
  const { extraction } = parsed;

  const diff = git(cwd, ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", `origin/${baseRef}...${tip}`]);
  const { inline, dropped } = partitionByDiff(extraction.findings, commentableLines(diff));
  const { verdict, mismatch } = deriveVerdict(extraction);
  const yunqueSha = readYunqueSha(readFileSync(path.join(git(cwd, ["rev-parse", "--show-toplevel"]).trim(), ".fragua/lock"), "utf8"));
  const body = reviewBody({ verdict, summary: extraction.summary, mismatch, dropped, stamp: { agent: AGENT, model: MODEL, yunqueSha } });

  writeFileSync(path.join(outDir, "review-request.json"), JSON.stringify(buildReviewRequest({ commitId: tip, body, inline })));
  writeFileSync(path.join(outDir, "verdict.txt"), `${verdict}\n`);
}

/** Nothing here calls GitHub; the workflow publishes the outputs. */
export async function review(options: ReviewOptions): Promise<number> {
  mkdirSync(options.outDir, { recursive: true });
  for (const name of OUTPUTS) rmSync(path.join(options.outDir, name), { force: true });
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
