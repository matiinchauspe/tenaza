import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { lastToolPath, sessionTouchedPath, sessionsDir, toolCallCounterPath } from "./paths";

export const SAMPLE_EVERY_N_TOOL_CALLS = 25;

/**
 * A transcript takes at least ~3 bytes per token, so this step lets at most ~13k tokens pass
 * unsampled — however few calls a run makes. One `Read` of a large file adds that in a single call.
 */
export const SAMPLE_EVERY_GROWTH_BYTES = 40_000;

/**
 * Records one PostToolUse call for `session`, returning the new running
 * total. A plain file beside the session's own log, never an Event —
 * "a tool call happened" isn't part of the Event contract. `tenaza hook
 * claude` is a fresh process per call, so nothing survives in memory
 * between calls — this file IS the count.
 *
 * Never reads the count to update it: each call appends exactly ONE byte
 * through an `O_APPEND`-opened fd, and the count is the file's size, read
 * back fresh every time. The kernel serializes an O_APPEND seek-and-write
 * as one atomic step, and a single byte is within the filesystem's atomic-
 * write guarantee — so two processes racing on this file can never land on
 * the same offset, the way a read-then-write always could.
 */
export function countToolCall(home: string, session: string): number {
  const file = toolCallCounterPath(session, home);
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, "x");
  return statSync(file).size;
}

export function shouldSampleOnToolCall(count: number, nearThreshold = false, grownBytes = 0): boolean {
  return nearThreshold || grownBytes >= SAMPLE_EVERY_GROWTH_BYTES || count % SAMPLE_EVERY_N_TOOL_CALLS === 0;
}

/** Never sampled is false; the call cadence or transcript growth takes the first sample. */
export function isWithinSampleMargin(
  latestSample: number | undefined,
  thresholdTokens: number,
  marginTokens: number,
): boolean {
  return latestSample !== undefined && latestSample >= thresholdTokens - marginTokens;
}

/**
 * Bumps `session`'s own "last ordinary activity" marker — a plain file
 * beside its log, same mechanism as `countToolCall` above. Called from
 * every hook on ordinary agent activity, matched or not. Swallows its own
 * failure: a DISPLAY-ONLY timestamp must never crash, or even warn on, the
 * hook call that triggered it.
 */
export function touchSession(home: string, session: string): void {
  try {
    const file = sessionTouchedPath(session, home);
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, "x");
  } catch {
    // Deliberately empty.
  }
}

export interface LastTool {
  name: string;
  ts: string;
}

/** Write-then-rename so the Daemon never reads a half-written file; failure is swallowed, as display-only. */
export function recordLastTool(home: string, session: string, name: string, now: Date = new Date()): void {
  try {
    const file = lastToolPath(session, home);
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ name, ts: now.toISOString() } satisfies LastTool));
    renameSync(tmp, file);
  } catch {}
}

export function readLastTools(home: string): Map<string, LastTool> {
  const map = new Map<string, LastTool>();
  const dir = sessionsDir(home);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return map;
  }
  const suffix = ".lasttool";
  for (const name of names) {
    if (!name.endsWith(suffix)) continue;
    try {
      const parsed = JSON.parse(readFileSync(path.join(dir, name), "utf8"));
      if (typeof parsed?.name === "string" && typeof parsed?.ts === "string") {
        map.set(name.slice(0, -suffix.length), { name: parsed.name, ts: parsed.ts });
      }
    } catch {}
  }
  return map;
}
