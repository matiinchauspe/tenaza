import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { PluginStep } from "../init";

const MARKETPLACE_SOURCE = "matiinchauspe/tenaza";
const MARKETPLACE_NAME = "tenaza";
const PLUGIN_ID = "tenaza@tenaza";

const BY_HAND =
  "Install it by hand in Claude Code:\n" +
  `  /plugin marketplace add ${MARKETPLACE_SOURCE}\n` +
  `  /plugin install ${PLUGIN_ID}\n`;

// Only a hint: the `tui` setting is La Fragua's to write, never init's.
export const GLANCE_HINT = "tenaza: the Glance docks in fullscreen — run `/tui fullscreen` in Claude Code to see it\n";

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** `undefined`: `claude` is not on PATH. */
export type ClaudeRunner = (args: readonly string[]) => CommandResult | undefined;

function parseArray(stdout: string): Record<string, unknown>[] | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function lastLine(text: string): string {
  return (
    text
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .at(-1) ?? ""
  );
}

function failed(result: CommandResult, what: string): PluginStep {
  return { status: "failed", detail: lastLine(result.stderr) || lastLine(result.stdout) || what };
}

/**
 * Adds the marketplace only when it is missing, so a re-run after a failed
 * install does not trip over an already-added marketplace.
 */
export function installClaudePlugin(run: ClaudeRunner): PluginStep {
  const listed = run(["plugin", "list", "--json"]);
  if (listed === undefined) return { status: "no-claude" };
  const plugins = listed.exitCode === 0 ? parseArray(listed.stdout) : undefined;
  if (plugins === undefined) return failed(listed, "could not list installed plugins");
  // A project-scoped install only covers that project, so only a user-scoped one counts.
  if (plugins.some((plugin) => plugin.id === PLUGIN_ID && plugin.scope === "user")) {
    return { status: "already-installed" };
  }

  const markets = run(["plugin", "marketplace", "list", "--json"]);
  if (markets === undefined) return { status: "no-claude" };
  const marketplaces = markets.exitCode === 0 ? parseArray(markets.stdout) : undefined;
  if (marketplaces === undefined) return failed(markets, "could not list marketplaces");

  if (!marketplaces.some((marketplace) => marketplace.name === MARKETPLACE_NAME)) {
    const added = run(["plugin", "marketplace", "add", MARKETPLACE_SOURCE]);
    if (added === undefined) return { status: "no-claude" };
    if (added.exitCode !== 0) return failed(added, "could not add the marketplace");
  }

  const installed = run(["plugin", "install", PLUGIN_ID]);
  if (installed === undefined) return { status: "no-claude" };
  if (installed.exitCode !== 0) return failed(installed, "could not install the plugin");
  return { status: "installed" };
}

export function pluginStepMessage(step: PluginStep): string {
  switch (step.status) {
    case "installed":
      return `tenaza: installed the ${PLUGIN_ID} plugin in Claude Code\n`;
    case "already-installed":
      return `tenaza: the ${PLUGIN_ID} plugin is already installed in Claude Code — left it untouched\n`;
    case "no-claude":
      return `tenaza: \`claude\` is not on PATH — skipped the plugin. ${BY_HAND}`;
    case "failed":
      return `tenaza: could not install the plugin (${step.detail}). ${BY_HAND}`;
  }
}

function claudeRecorderPath(home: string): string {
  return path.join(home, "state", "claude-recorder.jsonl");
}

export function readClaudeRecorder(home: string): string[][] {
  const file = claudeRecorderPath(home);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => (JSON.parse(line) as { args: string[] }).args);
}

/** Recorder mode answers as a fresh machine (no marketplace, no plugin), so init walks the full install path. */
export function claudeRunner(home: string, PATH: string = process.env.PATH ?? ""): ClaudeRunner {
  return (args) => {
    if (process.env.TENAZA_CLAUDE_RECORDER) {
      const file = claudeRecorderPath(home);
      mkdirSync(path.dirname(file), { recursive: true });
      appendFileSync(file, `${JSON.stringify({ args })}\n`);
      return { exitCode: 0, stdout: args.at(-1) === "--json" ? "[]" : "", stderr: "" };
    }

    const binary = Bun.which("claude", { PATH });
    if (binary === null) return undefined;
    const proc = Bun.spawnSync([binary, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    return { exitCode: proc.exitCode ?? 1, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
  };
}
