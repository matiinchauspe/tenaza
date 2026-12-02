/**
 * Imports stay on a zero-import chain (`board.ts`, `sessionstate.ts`,
 * `daemonport.ts`): `hooks/glance.js` loads this inside Claude Code, with no
 * Node and no node_modules.
 */

import { liveItemPhase, projectLabel, sessionColumn } from "./board";
import { DEFAULT_DAEMON_PORT } from "./daemonport";

export interface GlanceSession {
  id: string;
  project: string;
  endedAt?: string;
  lastEventTs?: string;
  turnWait?: unknown;
  nativeWait?: unknown;
}

export interface GlanceInboxItem {
  sessionId: string;
  ts: string;
  decision: "allow" | "deny" | "held";
}

export interface GlancePayload {
  policy: { stallMinutes: number; waitSeconds: number };
  sessions: GlanceSession[];
  inbox: GlanceInboxItem[];
}

export const GLANCE_STATES = ["asks", "stalled", "waiting", "working"] as const;
export type GlanceState = (typeof GLANCE_STATES)[number];

export interface GlanceLine {
  project: string;
  states: GlanceState[];
  top: GlanceState;
}

export interface Glance {
  lines: GlanceLine[];
  inbox: { asks: number; pending: number };
}

const rank = (state: GlanceState): number => GLANCE_STATES.indexOf(state);

export function glance(payload: GlancePayload, now: Date): Glance {
  const { stallMinutes, waitSeconds } = payload.policy;
  const asking = new Set<string>();
  let pending = 0;
  for (const item of payload.inbox) {
    if (item.decision === "held" && liveItemPhase(item.ts, now, waitSeconds) === "live") asking.add(item.sessionId);
    else pending += 1;
  }
  const asks = payload.inbox.length - pending;

  const byProject = new Map<string, GlanceState[]>();
  for (const session of payload.sessions) {
    if (session.endedAt !== undefined) continue;
    const state = stateOf(session, asking, now, stallMinutes);
    const project = projectLabel(session.project);
    byProject.set(project, [...(byProject.get(project) ?? []), state]);
  }

  const lines = [...byProject.entries()]
    .map(([project, states]): GlanceLine => {
      const sorted = [...states].sort((a, b) => rank(a) - rank(b));
      return { project, states: sorted, top: sorted[0] as GlanceState };
    })
    .sort((a, b) => rank(a.top) - rank(b.top) || a.project.localeCompare(b.project));

  return { lines, inbox: { asks, pending } };
}

function stateOf(session: GlanceSession, asking: Set<string>, now: Date, stallMinutes: number): GlanceState {
  if (asking.has(session.id)) return "asks";
  if (session.turnWait !== undefined || session.nativeWait !== undefined) return "waiting";
  return sessionColumn(session, now, stallMinutes) === "trabada" ? "stalled" : "working";
}

/** Chunks from `/events` can split a frame anywhere. */
export function splitSseFrames(buffer: string): { data: string[]; rest: string } {
  const data: string[] = [];
  let rest = buffer;
  let cut = rest.indexOf("\n\n");
  while (cut >= 0) {
    const frame = rest.slice(0, cut);
    rest = rest.slice(cut + 2);
    const lines = frame.split("\n").filter((line) => line.startsWith("data: "));
    if (lines.length > 0) data.push(lines.map((line) => line.slice(6)).join("\n"));
    cut = rest.indexOf("\n\n");
  }
  return { data, rest };
}

export function readBoardFrame(json: string): GlancePayload | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null) return undefined;
  const board = raw as Record<string, unknown>;
  const policy = board.policy as Record<string, unknown> | undefined;
  if (board.v !== 1 || !Array.isArray(board.sessions) || !Array.isArray(board.inbox)) return undefined;
  if (typeof policy?.stallMinutes !== "number" || typeof policy.waitSeconds !== "number") return undefined;
  return raw as GlancePayload;
}

export function tenazaHomeFrom(env: { TENAZA_HOME?: string; HOME?: string }): string {
  return env.TENAZA_HOME ?? `${env.HOME ?? ""}/.tenaza`;
}

/** Must match `paths.ts`'s `daemonPortPath`; written out because the mod has no `node:path`. */
export function daemonPortFile(home: string): string {
  return `${home}/state/daemon.port`;
}

/**
 * Falls back to the default port only for the default home, for a Daemon too
 * old to record it; under `TENAZA_HOME` that port is another home's Daemon.
 */
export function daemonPortFrom(env: { TENAZA_HOME?: string }, text: string | undefined): number | undefined {
  const port = Number(text?.trim());
  if (Number.isInteger(port) && port > 0 && port < 65536) return port;
  return env.TENAZA_HOME === undefined ? DEFAULT_DAEMON_PORT : undefined;
}

/** Claude Code may report the command with its plugin prefix. */
export function isGlanceCommand(run: { command: string; args: string }): boolean {
  return (run.command === "tenaza" || run.command === "tenaza:tenaza") && run.args.trim() === "glance";
}
