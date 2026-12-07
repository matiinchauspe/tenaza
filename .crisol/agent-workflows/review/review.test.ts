import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { review, TEMPLATE_PATH } from "./review";
import { fillTemplate } from "./template";

const YUNQUE_SHA = "b609606a2373e5ff2b2334ba45a64a7405370c78";

// Stands in for Crisol: its first call commits a fix on a new branch in the checkout, as Fetch-back
// would leave it.
const FAKE_CRISOL = `#!/usr/bin/env bun
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_LOG, JSON.stringify(args) + "\\n");
args.forEach((arg, i) => {
  if (arg === "--context" && readFileSync(args[i + 1], "utf8").trim() === "") {
    console.error(\`--context \${args[i + 1]} is empty.\`);
    process.exit(1);
  }
});
const git = (...a) => Bun.spawnSync(["git", ...a], { stdout: "pipe" }).stdout.toString().trim();
const result = { run: "r1", branch: "crisol/r1", base: "x", iterations: 1, gates: [], network: "open",
  blocked: [], warnings: [], fetchBack: true, finishedAt: 0 };
if (args.includes("--extract")) {
  console.log(JSON.stringify({ ...result, status: "verified", finalMessage: readFileSync(process.env.FAKE_EXTRACTION, "utf8") }));
} else {
  const status = process.env.FAKE_STATUS ?? "verified";
  if (process.env.FAKE_CRASH) process.exit(1);
  const fixes = JSON.parse(process.env.FAKE_FIXES ?? '["one\\\\nTWO fixed\\\\nthree\\\\n"]');
  git("checkout", "-q", "-b", "crisol/r1");
  for (const [i, content] of fixes.entries()) {
    await Bun.write("src.txt", content);
    if (process.env.FAKE_WEAKEN) await Bun.write(".crisol/config.toml", "gates = []\\n");
    git("commit", "-qam", "fix: " + (i + 1));
  }
  git("checkout", "-q", "-");
  console.log(JSON.stringify({ ...result, status, reason: process.env.FAKE_REASON, finalMessage: process.env.FAKE_FINAL, fetchBack: process.env.FAKE_NO_FETCH_BACK ? false : true }));
}
`;

let root: string;
let repo: string;
let inputs: string;
let out: string;
let log: string;
let extraction: string;
let env: Record<string, string | undefined>;

function sh(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
  return proc.stdout.toString().trim();
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "review-test-"));
  const origin = path.join(root, "origin.git");
  repo = path.join(root, "repo");
  sh(root, "init", "-q", "--bare", "-b", "main", origin);
  sh(root, "clone", "-q", origin, repo);
  sh(repo, "config", "user.email", "t@example.com");
  sh(repo, "config", "user.name", "t");
  mkdirSync(path.join(repo, ".fragua"));
  writeFileSync(path.join(repo, ".fragua/lock"), `yunque@${YUNQUE_SHA}\nyun-review-work\n`);
  writeFileSync(path.join(repo, "src.txt"), "one\ntwo\n");
  mkdirSync(path.join(repo, ".crisol"));
  writeFileSync(path.join(repo, ".crisol/config.toml"), 'gates = ["! grep -q BROKEN src.txt"]\n');
  sh(repo, "add", ".");
  sh(repo, "commit", "-qm", "base");
  sh(repo, "push", "-q", "origin", "main");
  sh(repo, "checkout", "-q", "-b", "feature");
  writeFileSync(path.join(repo, "src.txt"), "one\ntwo\nthree\n");
  sh(repo, "commit", "-qam", "feature");

  const bin = path.join(root, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "crisol"), FAKE_CRISOL);
  chmodSync(path.join(bin, "crisol"), 0o755);
  inputs = path.join(root, "inputs");
  mkdirSync(inputs);
  writeFileSync(path.join(inputs, "diff.patch"), "d");
  writeFileSync(path.join(inputs, "pr-body.md"), "b");
  out = path.join(root, "out");
  log = path.join(root, "crisol.log");
  extraction = path.join(root, "extraction.txt");
  env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: process.env.HOME,
    FAKE_LOG: log,
    FAKE_EXTRACTION: extraction,
    PR_NUMBER: "7",
    BRANCH: "feature",
    HEAD_SHA: sh(repo, "rev-parse", "HEAD"),
    BASE_REF: "main",
  };
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const plant = (value: unknown) => writeFileSync(extraction, `Review done.\n<output>${JSON.stringify(value)}</output>`);
const calls = (): string[][] => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const output = (name: string) => readFileSync(path.join(out, name), "utf8");
const run = (over: Partial<Parameters<typeof review>[0]> = {}) => review({ inputsDir: inputs, outDir: out, env, cwd: repo, install: [], ...over });

describe("review", () => {
  test("a verified Run yields a COMMENT review on the fixed tip, inline findings on the diff and the rest in the body", async () => {
    plant({
      verdict: "APPROVED",
      summary: "Fixed one typo.",
      findings: [
        { path: "src.txt", line: 2, body: "Wording.", severity: "SUGGESTION", standing: "confirmed" },
        { path: "elsewhere.ts", line: 9, body: "Unrelated.", severity: "WARNING theoretical", standing: "confirmed" },
      ],
    });

    expect(await run()).toBe(0);

    const tip = sh(repo, "rev-parse", "crisol/r1");
    const request = JSON.parse(output("review-request.json"));
    expect(request.commit_id).toBe(tip);
    expect(request.event).toBe("COMMENT");
    expect(request.body).toStartWith(`**APPROVED** · \`claude-code / opus / yunque@${YUNQUE_SHA}\``);
    expect(request.body).toContain("`elsewhere.ts:9`");
    expect(request.comments).toEqual([{ path: "src.txt", line: 2, side: "RIGHT", body: "**SUGGESTION** · confirmed\n\nWording." }]);
    expect(output("verdict.txt")).toBe("APPROVED\n");
    expect(output("green-prefix.txt")).toBe(`${tip}\n`);
    expect(existsSync(path.join(out, "failure_reason.txt"))).toBe(false);
  });

  test("an extraction that says APPROVED over a confirmed CRITICAL yields ESCALATED and names the mismatch", async () => {
    plant({
      verdict: "APPROVED",
      summary: "s",
      findings: [{ path: "src.txt", line: 3, body: "Data loss.", severity: "CRITICAL", standing: "confirmed" }],
    });

    expect(await run()).toBe(0);

    expect(output("verdict.txt")).toBe("ESCALATED\n");
    const body = JSON.parse(output("review-request.json")).body;
    expect(body).toStartWith("**ESCALATED**");
    expect(body).toContain("The agent said APPROVED but left open 1 confirmed CRITICAL");
  });

  test("the Run and the extraction turn each pass the adapter and the model, and the task carries the PR", async () => {
    plant({ verdict: "APPROVED", summary: "s", findings: [] });
    await run({ env: { ...env, CI: "true" } });

    const [first, second] = calls();
    for (const args of [first!, second!]) {
      expect(args.slice(0, 1)).toEqual(["run"]);
      expect(args.join(" ")).toContain("--adapter claude-code --model opus");
      expect(args).toContain("--no-container");
      expect(args).toContain("--json");
    }
    expect(first!.join(" ")).toContain(`--base ${env.HEAD_SHA} --max-iterations 2`);
    expect(first!.filter((a) => a === "--context")).toHaveLength(2);
    expect(second!.slice(1, 3)).toEqual(["--continue", "crisol/r1"]);
    expect(second).toContain("--extract");
    const task = output("task.md");
    expect(task).toContain("#7, branch `feature`");
    expect(task).toContain(`\`origin/main\``);
    expect(task).not.toContain("{{task}}");
  });

  test("off CI the Run keeps its container", async () => {
    plant({ verdict: "APPROVED", summary: "s", findings: [] });
    await run();
    expect(calls()[0]).not.toContain("--no-container");
  });

  test("a blank input never reaches crisol run as a --context file", async () => {
    writeFileSync(path.join(inputs, "review-threads.md"), "\n");
    plant({ verdict: "APPROVED", summary: "s", findings: [] });

    expect(await run()).toBe(0);

    const first = calls()[0]!;
    expect(first.filter((a) => a === "--context")).toHaveLength(2);
    expect(first.join(" ")).not.toContain("review-threads.md");
  });

  test("a Template without {{task}} fails before crisol run starts", async () => {
    const template = path.join(root, "bad.md");
    writeFileSync(template, "Review {{pr}}.");
    expect(await run({ templatePath: template })).toBe(1);
    expect(output("failure_reason.txt")).toContain("{{pr}}");
    expect(calls()).toEqual([]);
  });

  test("an extraction without a valid <output> block fails with that reason and writes no review", async () => {
    writeFileSync(extraction, "All good, approved.");
    expect(await run()).toBe(1);
    expect(output("failure_reason.txt")).toContain("no <output> block");
    expect(existsSync(path.join(out, "review-request.json"))).toBe(false);
  });

  test("a Run that is not verified fails with its status and reason, and asks for no extraction", async () => {
    env.FAKE_STATUS = "unverified";
    env.FAKE_REASON = "no Gate ran";
    expect(await run()).toBe(1);
    expect(output("failure_reason.txt")).toBe("the Crisol Run ended unverified: no Gate ran\n");
    expect(calls()).toHaveLength(1);
  });

  test("the shipped Template takes {{task}} and no other variable", () => {
    expect(() => fillTemplate(readFileSync(TEMPLATE_PATH, "utf8"), "X")).not.toThrow();
  });

  // Crisol's Preamble asks for a `CRISOL-STOP: parked` line from an agent "parked on a decision
  // only a human can make", which is what an ESCALATED review looks like. A parked Run runs no
  // Gate, so its fixes are unverified and the review is never posted.
  test("the shipped Template overrides the Preamble's Stop line and never tells the agent to stop", () => {
    const template = readFileSync(TEMPLATE_PATH, "utf8").replace(/\s+/g, " ");
    expect(template).toContain("Never end your Final message with a `CRISOL-STOP:` line");
    expect(template.replaceAll("CRISOL-STOP", "")).not.toMatch(/\bstop\b/i);
  });
});

const GOOD = (n: number) => `one\ntwo\nfix ${n}\n`;
const BAD = "one\ntwo\nBROKEN\n";
const fixes = (...contents: string[]) => (env.FAKE_FIXES = JSON.stringify(contents));
const reason = () => output("failure_reason.txt");
const noReview = () => {
  expect(existsSync(path.join(out, "review-request.json"))).toBe(false);
  expect(existsSync(path.join(out, "verdict.txt"))).toBe(false);
};

describe("review, when the Run does not verify", () => {
  test("not-converged keeps the green prefix, drops the commit that breaks a Gate, and posts no review", async () => {
    env.FAKE_STATUS = "not-converged";
    env.FAKE_REASON = "Gates still red after 2 iterations";
    fixes(GOOD(1), GOOD(2), BAD);

    expect(await run()).toBe(1);

    const [first, second, third] = sh(repo, "rev-list", "--reverse", `${env.HEAD_SHA}..crisol/r1`).split("\n");
    expect(output("green-prefix.txt")).toBe(`${second}\n`);
    const text = reason();
    expect(text).toStartWith("the Crisol Run ended not-converged: Gates still red after 2 iterations");
    expect(text).toContain(`- \`${first!.slice(0, 7)}\` fix: 1`);
    expect(text).toContain(`- \`${second!.slice(0, 7)}\` fix: 2`);
    expect(text).toContain(`- \`${third!.slice(0, 7)}\` fix: 3 (\`! grep -q BROKEN src.txt\` failed)`);
    expect(text.indexOf("Pushed")).toBeLessThan(text.indexOf("Dropped"));
    noReview();
    expect(calls()).toHaveLength(1);
  });

  test("a commit after a dropped one is dropped too, even when it is green again", async () => {
    env.FAKE_STATUS = "not-converged";
    fixes(GOOD(1), BAD, GOOD(3));

    expect(await run()).toBe(1);

    const [first] = sh(repo, "rev-list", "--reverse", `${env.HEAD_SHA}..crisol/r1`).split("\n");
    expect(output("green-prefix.txt")).toBe(`${first}\n`);
    expect(reason()).toContain("which was dropped)");
  });

  test("not-converged with no green commit pushes nothing", async () => {
    env.FAKE_STATUS = "not-converged";
    fixes(BAD);

    expect(await run()).toBe(1);

    expect(existsSync(path.join(out, "green-prefix.txt"))).toBe(false);
    expect(reason()).toContain("No fix was pushed.");
  });

  test("the walk judges a commit by the Gates of the base, even when the commit empties them", async () => {
    env.FAKE_STATUS = "not-converged";
    env.FAKE_WEAKEN = "1";
    fixes(BAD);

    expect(await run()).toBe(1);

    expect(existsSync(path.join(out, "green-prefix.txt"))).toBe(false);
    expect(reason()).toContain("failed)");
  });

  test("the walk leaves the checkout on its own branch and removes its worktree", async () => {
    env.FAKE_STATUS = "not-converged";
    fixes(GOOD(1), BAD);
    await run();
    expect(sh(repo, "branch", "--show-current")).toBe("feature");
    expect(sh(repo, "worktree", "list").split("\n")).toHaveLength(1);
  });

  test("not-converged whose branch never came back keeps no fix", async () => {
    env.FAKE_STATUS = "not-converged";
    env.FAKE_NO_FETCH_BACK = "1";
    expect(await run()).toBe(1);
    expect(reason()).toContain("no fix is kept");
    expect(existsSync(path.join(out, "green-prefix.txt"))).toBe(false);
  });

  test("parked fails with the agent's Final message as the reason, and pushes nothing", async () => {
    env.FAKE_STATUS = "parked";
    env.FAKE_FINAL = "Which retention do you want?\nCRISOL-STOP: parked";
    fixes(GOOD(1));

    expect(await run()).toBe(1);

    expect(reason()).toBe("the agent parked the Run: Which retention do you want?\nCRISOL-STOP: parked\n");
    expect(existsSync(path.join(out, "green-prefix.txt"))).toBe(false);
    noReview();
    expect(calls()).toHaveLength(1);
  });

  test.each([
    ["unverified", "no Gate ran", "the Crisol Run ended unverified: no Gate ran\n"],
    ["checkpoint", "context is deep", "the Crisol Run ended checkpoint: context is deep\n"],
  ])("%s fails with its reason, pushes nothing and posts no review", async (status, why, expected) => {
    env.FAKE_STATUS = status;
    env.FAKE_REASON = why;
    fixes(GOOD(1));

    expect(await run()).toBe(1);

    expect(reason()).toBe(expected);
    expect(existsSync(path.join(out, "green-prefix.txt"))).toBe(false);
    noReview();
  });

  test("an error, a Crisol that prints no Run result, fails with that and pushes nothing", async () => {
    env.FAKE_CRASH = "1";
    expect(await run()).toBe(1);
    expect(reason()).toContain("printed no Run result");
    expect(existsSync(path.join(out, "green-prefix.txt"))).toBe(false);
    noReview();
  });

  test("a verified Run whose extraction fails still names the fixes already pushed", async () => {
    writeFileSync(extraction, "no block here");
    fixes(GOOD(1), GOOD(2));

    expect(await run()).toBe(1);

    const tip = sh(repo, "rev-parse", "crisol/r1");
    expect(output("green-prefix.txt")).toBe(`${tip}\n`);
    expect(reason()).toContain("no <output> block");
    expect(reason()).toContain("Pushed to the branch");
    expect(reason()).toContain("fix: 2");
    noReview();
  });

  test("outputs left by an earlier call never read as this one's", async () => {
    mkdirSync(out, { recursive: true });
    for (const name of ["green-prefix.txt", "verdict.txt", "review-request.json"]) writeFileSync(path.join(out, name), "stale");
    env.FAKE_STATUS = "unverified";

    expect(await run()).toBe(1);

    expect(existsSync(path.join(out, "green-prefix.txt"))).toBe(false);
    noReview();
  });
});

describe("review.ts", () => {
  test("holds exactly one `crisol run` call, and it sets the adapter and the model", () => {
    const source = readFileSync(path.join(import.meta.dir, "review.ts"), "utf8");
    const calls = [...source.matchAll(/\["crisol",\s*"run",[^\]]*\]/g)];
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toContain('"--adapter", AGENT');
    expect(calls[0]![0]).toContain('"--model", MODEL');
    expect(source.match(/crisol",\s*"run"/g)).toHaveLength(1);
  });
});
