import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { PluginStep } from "../init";
import { TENAZA_VERSION } from "../version";

const MARKETPLACE_SOURCE = "matiinchauspe/tenaza";
const MARKETPLACE_NAME = "tenaza";
const PLUGIN_ID = "tenaza@tenaza";

const BY_HAND =
  "Install it by hand in Claude Code:\n" +
  `  /plugin marketplace add ${MARKETPLACE_SOURCE}\n` +
  `  /plugin install ${PLUGIN_ID}\n`;

const UPDATE_BY_HAND = `Update it by hand in Claude Code:\n  /plugin update ${PLUGIN_ID}\n`;
const ENABLE_BY_HAND = `Enable it by hand in Claude Code:\n  /plugin enable ${PLUGIN_ID}\n`;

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

function failed(result: CommandResult, what: string, byHand?: string): PluginStep {
  const detail = lastLine(result.stderr) || lastLine(result.stdout) || what;
  return byHand === undefined ? { status: "failed", detail } : { status: "failed", detail, byHand };
}

/** A version that does not parse counts as behind: better one needless update than a stale plugin kept. */
function isBehind(listed: unknown, current: string): boolean {
  const have = String(listed).split(".").map(Number);
  const want = current.split(".").map(Number);
  if (have.length !== 3 || have.some(Number.isNaN)) return true;
  for (let i = 0; i < 3; i++) {
    if (have[i] !== want[i]) return (have[i] ?? 0) < (want[i] ?? 0);
  }
  return false;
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
  const present = plugins.find((plugin) => plugin.id === PLUGIN_ID && plugin.scope === "user");
  if (present !== undefined) return refreshClaudePlugin(run, present);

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

/** An install that predates the current version has no Glance, and a disabled one never loads it. */
function refreshClaudePlugin(run: ClaudeRunner, present: Record<string, unknown>): PluginStep {
  const behind = isBehind(present.version, TENAZA_VERSION);
  const disabled = present.enabled === false;
  if (!behind && !disabled) return { status: "already-installed" };

  if (behind) {
    const updated = run(["plugin", "update", PLUGIN_ID, "--scope", "user", "--yes"]);
    if (updated === undefined) return { status: "no-claude" };
    if (updated.exitCode !== 0) return failed(updated, "could not update the plugin", UPDATE_BY_HAND);
  }
  if (disabled) {
    const enabled = run(["plugin", "enable", PLUGIN_ID, "--scope", "user"]);
    if (enabled === undefined) return { status: "no-claude" };
    if (enabled.exitCode !== 0) return failed(enabled, "could not enable the plugin", ENABLE_BY_HAND);
  }
  return behind ? { status: "updated", alsoEnabled: disabled } : { status: "enabled" };
}

export function pluginStepMessage(step: PluginStep): string {
  switch (step.status) {
    case "installed":
      return `tenaza: installed the ${PLUGIN_ID} plugin in Claude Code\n`;
    case "already-installed":
      return `tenaza: the ${PLUGIN_ID} plugin is already installed in Claude Code — left it untouched\n`;
    case "updated":
      return `tenaza: updated the ${PLUGIN_ID} plugin${step.alsoEnabled ? " and enabled it" : ""} in Claude Code — restart Claude Code to load it\n`;
    case "enabled":
      return `tenaza: enabled the ${PLUGIN_ID} plugin in Claude Code — restart Claude Code to load it\n`;
    case "no-claude":
      return `tenaza: \`claude\` is not on PATH — skipped the plugin. ${BY_HAND}`;
    case "failed":
      return `tenaza: could not set up the plugin (${step.detail}). ${step.byHand ?? BY_HAND}`;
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

/**
 * Recorder mode answers as a fresh machine, so init walks the full install path.
 * A JSON-array value stages an older or disabled install.
 */
export function claudeRunner(home: string, PATH: string = process.env.PATH ?? ""): ClaudeRunner {
  return (args) => {
    if (process.env.TENAZA_CLAUDE_RECORDER) {
      const file = claudeRecorderPath(home);
      mkdirSync(path.dirname(file), { recursive: true });
      appendFileSync(file, `${JSON.stringify({ args })}\n`);
      const listing = process.env.TENAZA_CLAUDE_RECORDER.startsWith("[") ? process.env.TENAZA_CLAUDE_RECORDER : "[]";
      const stdout = args.join(" ") === "plugin list --json" ? listing : args.at(-1) === "--json" ? "[]" : "";
      return { exitCode: 0, stdout, stderr: "" };
    }

    const binary = Bun.which("claude", { PATH });
    if (binary === null) return undefined;
    const proc = Bun.spawnSync([binary, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    return { exitCode: proc.exitCode ?? 1, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
  };
}
