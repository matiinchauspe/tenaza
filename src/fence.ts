import type { Action } from "./contract/event";
import { DEFAULT_DAEMON_PORT } from "./paths";
import type { MatchOutcome, Rule } from "./policy";
import { parseExecutedCommands } from "./shellparse";

// A guardrail against honest mistakes, not a security boundary: agents run as the Daemon's user.
// A match too wide blocks ordinary work, so each check matches only the shape it must catch.

// The token path and a write-route URL sit inside one argv word, out of reach of word matching,
// so these checks scan raw text and quoted or heredoc text still matches: an accepted gap.
const DAEMON_TOKEN_PATH_MARKER = "state/daemon.token";

export const DAEMON_WRITE_ROUTE_ACTIONS: readonly string[] = ["run", "done", "dismiss", "answer"];

/** A third-party API that also serves `/items/…` must never match, so only the Daemon's own loopback hosts count. */
const DAEMON_HOSTS = ["127\\.0\\.0\\.1", "localhost", "\\[::1\\]"];

/**
 * Known, accepted miss: the route checks match only the default port, so a
 * Daemon started with another `--port` escapes them. The token check does not
 * depend on the port.
 */
function buildWriteRoutePattern(port: number): RegExp {
  const host = `(?:${DAEMON_HOSTS.join("|")})`;
  const action = `(?:${DAEMON_WRITE_ROUTE_ACTIONS.join("|")})`;
  return new RegExp(`(?:https?:\\/\\/)?${host}:${port}\\/items\\/[^\\s"'\`]+\\/${action}\\b`);
}

const WRITE_ROUTE_PATTERN = buildWriteRoutePattern(DEFAULT_DAEMON_PORT);

export const DAEMON_SESSION_ROUTE_ACTIONS: readonly string[] = ["focus", "archive"];

function buildSessionRoutePattern(port: number): RegExp {
  const host = `(?:${DAEMON_HOSTS.join("|")})`;
  const action = `(?:${DAEMON_SESSION_ROUTE_ACTIONS.join("|")})`;
  return new RegExp(`(?:https?:\\/\\/)?${host}:${port}\\/sessions\\/[^\\s"'\`]+\\/${action}\\b`);
}

const SESSION_ROUTE_PATTERN = buildSessionRoutePattern(DEFAULT_DAEMON_PORT);

export const BUILT_IN_FENCE_RULE: Rule = { match: "<built-in: daemon token/write-route fence>", effect: "human" };

export const BUILT_IN_FOCUS_FENCE_RULE: Rule = { match: "<built-in: tenaza focus fence>", effect: "human" };

export function matchesBuiltInFence(action: Action): boolean {
  if (action.kind !== "shell") return false;
  const { command } = action;
  if (command.includes(DAEMON_TOKEN_PATH_MARKER)) return true;
  return WRITE_ROUTE_PATTERN.test(command) || SESSION_ROUTE_PATTERN.test(command);
}

const TENAZA_BINARY = "tenaza";
const FOCUS_VERB = "focus";

/**
 * Matched only as the executed command, so `echo tenaza focus` never fires. Known, accepted miss:
 * a launcher in front of it (`timeout 5 tenaza focus`), which only a per-launcher table would catch.
 */
export async function matchTenazaFocus(action: Action): Promise<MatchOutcome | undefined> {
  if (action.kind !== "shell") return undefined;
  const { command } = action;
  if (!command.includes(TENAZA_BINARY) || !command.includes(FOCUS_VERB)) return undefined;

  const parsed = await parseExecutedCommands(command);
  // A line that does not parse falls back to its text, so the fence never goes empty.
  if (!parsed) {
    return command.includes(`${TENAZA_BINARY} ${FOCUS_VERB}`)
      ? { rule: BUILT_IN_FOCUS_FENCE_RULE, reason: "parse_error" }
      : undefined;
  }

  const runs = parsed.commands.some(([name, verb]) => name?.split("/").pop() === TENAZA_BINARY && verb === FOCUS_VERB);
  return runs ? { rule: BUILT_IN_FOCUS_FENCE_RULE } : undefined;
}

export async function matchBuiltInFence(action: Action): Promise<MatchOutcome | undefined> {
  if (matchesBuiltInFence(action)) return { rule: BUILT_IN_FENCE_RULE };
  return matchTenazaFocus(action);
}
