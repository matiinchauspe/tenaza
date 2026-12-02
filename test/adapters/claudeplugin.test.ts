import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type ClaudeRunner,
  claudeRunner,
  GLANCE_HINT,
  installClaudePlugin,
  pluginStepMessage,
  readClaudeRecorder,
} from "../../src/adapters/claudeplugin";

const TENAZA_INSTALLED = JSON.stringify([
  { id: "arsenal@arsenal", scope: "user", enabled: true },
  { id: "tenaza@tenaza", scope: "user", enabled: true },
]);
const TENAZA_MARKETPLACE = JSON.stringify([{ name: "tenaza", source: "github", repo: "matiinchauspe/tenaza" }]);

function scriptedRunner(replies: Record<string, { exitCode: number; stdout: string; stderr?: string }>): {
  run: ClaudeRunner;
  calls: string[][];
} {
  const calls: string[][] = [];
  const run: ClaudeRunner = (args) => {
    calls.push([...args]);
    const reply = replies[args.join(" ")] ?? { exitCode: 0, stdout: "" };
    return { stderr: "", ...reply };
  };
  return { run, calls };
}

describe("installClaudePlugin", () => {
  test("without the plugin or its marketplace, adds the marketplace then installs the plugin", () => {
    const { run, calls } = scriptedRunner({
      "plugin list --json": { exitCode: 0, stdout: "[]" },
      "plugin marketplace list --json": { exitCode: 0, stdout: "[]" },
    });

    expect(installClaudePlugin(run)).toEqual({ status: "installed" });
    expect(calls).toEqual([
      ["plugin", "list", "--json"],
      ["plugin", "marketplace", "list", "--json"],
      ["plugin", "marketplace", "add", "matiinchauspe/tenaza"],
      ["plugin", "install", "tenaza@tenaza"],
    ]);
  });

  test("with the marketplace already added, installs without adding it again", () => {
    const { run, calls } = scriptedRunner({
      "plugin list --json": { exitCode: 0, stdout: "[]" },
      "plugin marketplace list --json": { exitCode: 0, stdout: TENAZA_MARKETPLACE },
    });

    expect(installClaudePlugin(run)).toEqual({ status: "installed" });
    expect(calls).toEqual([
      ["plugin", "list", "--json"],
      ["plugin", "marketplace", "list", "--json"],
      ["plugin", "install", "tenaza@tenaza"],
    ]);
  });

  test("with the plugin already installed for the user, changes nothing", () => {
    const { run, calls } = scriptedRunner({ "plugin list --json": { exitCode: 0, stdout: TENAZA_INSTALLED } });

    expect(installClaudePlugin(run)).toEqual({ status: "already-installed" });
    expect(calls).toEqual([["plugin", "list", "--json"]]);
  });

  test("a project-scoped install elsewhere does not count as installed for the user", () => {
    const { run, calls } = scriptedRunner({
      "plugin list --json": {
        exitCode: 0,
        stdout: JSON.stringify([{ id: "tenaza@tenaza", scope: "project", projectPath: "/some/repo" }]),
      },
      "plugin marketplace list --json": { exitCode: 0, stdout: TENAZA_MARKETPLACE },
    });

    expect(installClaudePlugin(run)).toEqual({ status: "installed" });
    expect(calls.at(-1)).toEqual(["plugin", "install", "tenaza@tenaza"]);
  });

  test("without `claude` on PATH, skips the step", () => {
    const calls: string[][] = [];
    const run: ClaudeRunner = (args) => {
      calls.push([...args]);
      return undefined;
    };

    expect(installClaudePlugin(run)).toEqual({ status: "no-claude" });
    expect(calls).toEqual([["plugin", "list", "--json"]]);
  });

  test("a failing install is reported with claude's own last line, never thrown", () => {
    const { run } = scriptedRunner({
      "plugin list --json": { exitCode: 0, stdout: "[]" },
      "plugin marketplace list --json": { exitCode: 0, stdout: TENAZA_MARKETPLACE },
      "plugin install tenaza@tenaza": { exitCode: 1, stdout: "", stderr: "Network error\nfetch failed\n" },
    });

    expect(installClaudePlugin(run)).toEqual({ status: "failed", detail: "fetch failed" });
  });

  test("an unparseable plugin list is a failure, not a guess", () => {
    const { run, calls } = scriptedRunner({ "plugin list --json": { exitCode: 0, stdout: "not json" } });

    expect(installClaudePlugin(run).status).toBe("failed");
    expect(calls).toEqual([["plugin", "list", "--json"]]);
  });
});

describe("pluginStepMessage", () => {
  test("each outcome is one `tenaza: …` line, and the two that skip say how to install by hand", () => {
    const installed = pluginStepMessage({ status: "installed" });
    const already = pluginStepMessage({ status: "already-installed" });
    expect(installed).toMatch(/^tenaza: installed .*\n$/);
    expect(already).toMatch(/^tenaza: .*already installed.*\n$/);

    for (const step of [{ status: "no-claude" }, { status: "failed", detail: "boom" }] as const) {
      const message = pluginStepMessage(step);
      expect(message.startsWith("tenaza: ")).toBe(true);
      expect(message).toContain("/plugin marketplace add matiinchauspe/tenaza");
      expect(message).toContain("/plugin install tenaza@tenaza");
    }
    expect(pluginStepMessage({ status: "failed", detail: "boom" })).toContain("boom");
  });

  test("the Glance hint names `/tui fullscreen`", () => {
    expect(GLANCE_HINT).toMatch(/^tenaza: .*\/tui fullscreen.*\n$/);
  });
});

describe("claudeRunner", () => {
  let home: string;
  const savedRecorder = process.env.TENAZA_CLAUDE_RECORDER;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "tenaza-claudeplugin-"));
  });

  afterEach(() => {
    if (savedRecorder === undefined) delete process.env.TENAZA_CLAUDE_RECORDER;
    else process.env.TENAZA_CLAUDE_RECORDER = savedRecorder;
    rmSync(home, { recursive: true, force: true });
  });

  test("under the test recorder, records each call and answers as a machine without the plugin", () => {
    process.env.TENAZA_CLAUDE_RECORDER = "1";
    const run = claudeRunner(home);

    expect(installClaudePlugin(run)).toEqual({ status: "installed" });
    expect(readClaudeRecorder(home)).toEqual([
      ["plugin", "list", "--json"],
      ["plugin", "marketplace", "list", "--json"],
      ["plugin", "marketplace", "add", "matiinchauspe/tenaza"],
      ["plugin", "install", "tenaza@tenaza"],
    ]);
  });

  test("without the recorder and with no `claude` on PATH, answers not-found", () => {
    process.env.TENAZA_CLAUDE_RECORDER = "";
    const run = claudeRunner(home, "");

    expect(run(["plugin", "list", "--json"])).toBeUndefined();
  });
});
