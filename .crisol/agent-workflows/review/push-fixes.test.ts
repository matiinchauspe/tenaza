import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const SCRIPT = path.join(import.meta.dir, "push-fixes.sh");

let root: string;
let origin: string;
let clone: string;
let out: string;
let head: string;
let tip: string;

function git(cwd: string, ...args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
  return proc.stdout.toString().trim();
}

function push(over: Record<string, string> = {}) {
  return Bun.spawnSync(["bash", SCRIPT], {
    cwd: clone,
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH!, HOME: process.env.HOME!, OUT_DIR: out, HEAD_SHA: head, BRANCH: "feature", GH_TOKEN: "t", REMOTE_URL: origin, ...over },
  });
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "push-fixes-test-"));
  origin = path.join(root, "origin.git");
  clone = path.join(root, "clone");
  out = path.join(root, "out");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "clone", "-q", origin, clone);
  git(clone, "config", "user.email", "t@example.com");
  git(clone, "config", "user.name", "t");
  writeFileSync(path.join(clone, "a.txt"), "a\n");
  git(clone, "add", ".");
  git(clone, "commit", "-qm", "base");
  git(clone, "push", "-q", "origin", "main:feature");
  head = git(clone, "rev-parse", "HEAD");
  writeFileSync(path.join(clone, "a.txt"), "fixed\n");
  git(clone, "commit", "-qam", "fix");
  tip = git(clone, "rev-parse", "HEAD");
  Bun.spawnSync(["mkdir", "-p", out]);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const remoteTip = () => git(origin, "rev-parse", "feature");
const reason = () => readFileSync(path.join(out, "failure_reason.txt"), "utf8");

describe("push-fixes.sh", () => {
  test("pushes the green prefix when the branch has not moved", () => {
    writeFileSync(path.join(out, "green-prefix.txt"), `${tip}\n`);
    expect(push().exitCode).toBe(0);
    expect(remoteTip()).toBe(tip);
  });

  test("a push made during the run fails the lease and stays intact", () => {
    const human = mkdtempSync(path.join(root, "human-"));
    git(root, "clone", "-q", "-b", "feature", origin, human);
    git(human, "config", "user.email", "h@example.com");
    git(human, "config", "user.name", "h");
    writeFileSync(path.join(human, "b.txt"), "human\n");
    git(human, "add", ".");
    git(human, "commit", "-qm", "human work");
    git(human, "push", "-q", "origin", "feature");
    const humanTip = git(human, "rev-parse", "HEAD");
    writeFileSync(path.join(out, "green-prefix.txt"), `${tip}\n`);

    expect(push().exitCode).toBe(1);

    expect(reason()).toBe("Branch advanced during review run\n");
    expect(remoteTip()).toBe(humanTip);
  });

  test("a push that fails for another reason does not blame the human", () => {
    writeFileSync(path.join(out, "green-prefix.txt"), `${tip}\n`);
    expect(push({ REMOTE_URL: path.join(root, "missing.git") }).exitCode).toBe(1);
    expect(reason()).toStartWith("the push failed:");
  });

  test.each([
    ["no green-prefix file", undefined],
    ["a prefix equal to the head", "head"],
  ])("%s pushes nothing", (_, content) => {
    if (content !== undefined) writeFileSync(path.join(out, "green-prefix.txt"), `${head}\n`);
    expect(push().exitCode).toBe(0);
    expect(remoteTip()).toBe(head);
    expect(existsSync(path.join(out, "failure_reason.txt"))).toBe(false);
  });
});
