import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createGateRunner, readGates } from "./gate-runner";

describe("readGates", () => {
  test("reads the list from the config", () => {
    expect(readGates('gates = ["bun run typecheck", "bun run test"]\n')).toEqual(["bun run typecheck", "bun run test"]);
  });

  test("a config with no gates has none", () => {
    expect(readGates("")).toEqual([]);
  });

  test("a gates value that is not a list of commands is refused", () => {
    expect(() => readGates('gates = "bun test"')).toThrow("must be a list of commands");
  });
});

describe("createGateRunner", () => {
  let repo: string;
  let head: string;
  let good: string;
  let bad: string;

  const sh = (...args: string[]) => {
    const proc = Bun.spawnSync(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
    return proc.stdout.toString().trim();
  };
  const commit = (content: string) => {
    writeFileSync(path.join(repo, "state.txt"), content);
    sh("commit", "-qam", content);
    return sh("rev-parse", "HEAD");
  };
  const options = (over: Partial<Parameters<typeof createGateRunner>[0]> = {}) => ({
    cwd: repo,
    headSha: head,
    install: [],
    gates: ['grep -q ok state.txt'],
    env: { PATH: process.env.PATH! },
    gateTimeoutMs: 10_000,
    budgetMs: 60_000,
    ...over,
  });

  beforeEach(() => {
    repo = mkdtempSync(path.join(tmpdir(), "gate-runner-test-"));
    sh("init", "-q", "-b", "main");
    sh("config", "user.email", "t@example.com");
    sh("config", "user.name", "t");
    writeFileSync(path.join(repo, "state.txt"), "ok\n");
    sh("add", ".");
    sh("commit", "-qm", "base");
    head = sh("rev-parse", "HEAD");
    good = commit("ok again\n");
    bad = commit("nope\n");
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  test("a commit passing every Gate is green, and a failing one names the Gate", async () => {
    const runner = createGateRunner(options());
    try {
      expect(await runner.check(good)).toBeUndefined();
      expect(await runner.check(bad)).toBe("`grep -q ok state.txt` failed");
    } finally {
      runner.dispose();
    }
  });

  test("the install runs before the Gates, and a failed install is red", async () => {
    const runner = createGateRunner(options({ install: ["false"] }));
    try {
      expect(await runner.check(good)).toBe("`false` failed");
    } finally {
      runner.dispose();
    }
  });

  test("a Gate over its timeout is red", async () => {
    const runner = createGateRunner(options({ gates: ["sleep 5"], gateTimeoutMs: 200 }));
    try {
      expect(await runner.check(good)).toBe("`sleep 5` timed out");
    } finally {
      runner.dispose();
    }
  });

  test("a spent budget turns every later commit red", async () => {
    const runner = createGateRunner(options({ budgetMs: -1 }));
    try {
      expect(await runner.check(good)).toBe("the time for checking commits ran out");
    } finally {
      runner.dispose();
    }
  });

  test("with no Gate configured nothing is green", async () => {
    const runner = createGateRunner(options({ gates: [] }));
    try {
      expect(await runner.check(good)).toBe("no Gate is configured to judge it");
    } finally {
      runner.dispose();
    }
  });

  test("the Gates see none of the caller's environment", async () => {
    process.env.GATE_RUNNER_SECRET = "s3cret";
    const runner = createGateRunner(options({ gates: ['test -z "$GATE_RUNNER_SECRET"'] }));
    try {
      expect(await runner.check(good)).toBeUndefined();
    } finally {
      delete process.env.GATE_RUNNER_SECRET;
      runner.dispose();
    }
  });

  test("dispose removes the worktree", () => {
    createGateRunner(options()).dispose();
    expect(sh("worktree", "list").split("\n")).toHaveLength(1);
  });
});
