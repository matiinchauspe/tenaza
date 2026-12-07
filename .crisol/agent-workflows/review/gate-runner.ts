import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CheckCommit } from "./green-prefix";

export interface GateRunnerOptions {
  cwd: string;
  headSha: string;
  install: string[];
  gates: string[];
  /** Never the caller's env: the agent's commits run here, and it holds the agent's token. */
  env: Record<string, string>;
  gateTimeoutMs: number;
  /** One bound over the whole walk, so a long run of commits cannot outlive the job's timeout. */
  budgetMs: number;
}

export function readGates(configToml: string): string[] {
  const { gates } = Bun.TOML.parse(configToml) as { gates?: unknown };
  if (gates === undefined) return [];
  if (!Array.isArray(gates) || !gates.every((g) => typeof g === "string")) {
    throw new Error("`gates` in .crisol/config.toml must be a list of commands");
  }
  return gates;
}

function git(cwd: string, args: string[]): void {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`\`git ${args.join(" ")}\` failed: ${proc.stderr.toString().trim()}`);
}

/**
 * Crisol judged the Run's last state, never each commit, so the walk replays the Gates itself in
 * a worktree of its own and leaves the checkout alone.
 */
export function createGateRunner(options: GateRunnerOptions): { check: CheckCommit; dispose: () => void } {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), "gate-walk-")), "tree");
  git(options.cwd, ["worktree", "add", "--detach", dir, options.headSha]);
  const deadline = Date.now() + options.budgetMs;

  async function run(command: string): Promise<string | undefined> {
    const left = deadline - Date.now();
    if (left <= 0) return "the time for checking commits ran out";
    const proc = Bun.spawn(["sh", "-c", command], {
      cwd: dir,
      env: options.env,
      stdout: "inherit",
      stderr: "inherit",
      timeout: Math.min(options.gateTimeoutMs, left),
      killSignal: "SIGKILL",
    });
    await proc.exited;
    if (proc.exitCode === 0) return undefined;
    return `\`${command}\` ${proc.signalCode === null ? "failed" : "timed out"}`;
  }

  const check: CheckCommit = async (sha) => {
    if (options.gates.length === 0) return "no Gate is configured to judge it";
    git(dir, ["checkout", "-q", "-f", "--detach", sha]);
    git(dir, ["clean", "-fdq"]);
    for (const command of [...options.install, ...options.gates]) {
      const red = await run(command);
      if (red !== undefined) return red;
    }
    return undefined;
  };

  const dispose = () => {
    Bun.spawnSync(["git", "worktree", "remove", "--force", dir], { cwd: options.cwd, stdout: "pipe", stderr: "pipe" });
    rmSync(path.dirname(dir), { recursive: true, force: true });
  };
  return { check, dispose };
}
