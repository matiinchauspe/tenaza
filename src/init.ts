import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { claudeSettingsPath, policyPath, tenazaHome } from "./paths";
// The text loader embeds the file's content, so a Homebrew binary with no
// `policy.example.toml` beside it still has it.
import policyExampleToml from "../policy.example.toml" with { type: "text" };

/**
 * Written as the whole `statusLine` command. Guarded so that once `tenaza` is
 * uninstalled the statusline prints nothing instead of erroring.
 */
export const STATUSLINE_PASTE_LINE = "command -v tenaza >/dev/null && tenaza statusline";

/**
 * Pasted at the end of the user's own statusline script, which has usually
 * drained stdin with `input=$(cat)`: so it re-pipes `$input`, and prints on its
 * own line because Claude Code truncates an overflowing line from the right.
 */
export const STATUSLINE_SCRIPT_SNIPPET = `command -v tenaza >/dev/null && printf '\\n%s' "$(echo "$input" | tenaza statusline)"`;

// A plugin cannot set the main `statusLine`, so init edits the user's settings.
const STATUSLINE_VALUE = { type: "command", command: STATUSLINE_PASTE_LINE };

export type PluginStep =
  | { status: "installed" }
  | { status: "already-installed" }
  | { status: "updated"; alsoEnabled: boolean }
  | { status: "enabled" }
  | { status: "no-claude" }
  | { status: "failed"; detail: string; byHand?: string };

export interface InitResult {
  policyWritten: boolean;
  /** `"unreadable"`: not valid JSON, so left untouched rather than risk rewriting a file it cannot parse. */
  statusLine: "set" | "already-set" | "unreadable";
  pasteLine?: string;
  plugin?: PluginStep;
}

function writePolicyIfAbsent(home: string): boolean {
  const target = policyPath(home);
  if (existsSync(target)) return false;

  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, policyExampleToml);
  return true;
}

function hasStatusLine(settings: unknown): boolean {
  return (
    typeof settings === "object" &&
    settings !== null &&
    !Array.isArray(settings) &&
    "statusLine" in settings &&
    (settings as Record<string, unknown>).statusLine !== undefined
  );
}

function writeSettingsWithStatusLine(settingsPath: string, settings: Record<string, unknown>): void {
  mkdirSync(path.dirname(settingsPath), { recursive: true });
  const next = { ...settings, statusLine: STATUSLINE_VALUE };
  writeFileSync(settingsPath, `${JSON.stringify(next, null, 2)}\n`);
}

function wireStatusline(settingsPath: string): Pick<InitResult, "statusLine" | "pasteLine"> {
  if (!existsSync(settingsPath)) {
    writeSettingsWithStatusLine(settingsPath, {});
    return { statusLine: "set" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
  } catch {
    return { statusLine: "unreadable", pasteLine: STATUSLINE_SCRIPT_SNIPPET };
  }

  if (hasStatusLine(parsed)) {
    return { statusLine: "already-set", pasteLine: STATUSLINE_SCRIPT_SNIPPET };
  }

  writeSettingsWithStatusLine(settingsPath, parsed as Record<string, unknown>);
  return { statusLine: "set" };
}

/** Idempotent: every step checks before it writes. */
export function runInit(
  home: string = tenazaHome(),
  settingsPath: string = claudeSettingsPath(),
  installPlugin?: () => PluginStep,
): InitResult {
  const policyWritten = writePolicyIfAbsent(home);
  const { statusLine, pasteLine } = wireStatusline(settingsPath);
  return { policyWritten, statusLine, pasteLine, plugin: installPlugin?.() };
}
