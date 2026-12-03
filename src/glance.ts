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
  focus: string;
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

  const byProject = new Map<string, Ranked[]>();
  for (const session of payload.sessions) {
    if (session.endedAt !== undefined) continue;
    const ranked = { state: stateOf(session, asking, now, stallMinutes), session };
    const project = projectLabel(session.project);
    byProject.set(project, [...(byProject.get(project) ?? []), ranked]);
  }

  const lines = [...byProject.entries()]
    .map(([project, ranked]): GlanceLine => {
      const sorted = [...ranked].sort(byUrgency);
      const top = sorted[0] as Ranked;
      return { project, states: sorted.map((r) => r.state), top: top.state, focus: top.session.id };
    })
    .sort((a, b) => rank(a.top) - rank(b.top) || a.project.localeCompare(b.project));

  return { lines, inbox: { asks, pending } };
}

interface Ranked {
  state: GlanceState;
  session: GlanceSession;
}

/** Within one state, the Session silent longest has waited on the human longest. */
function byUrgency(a: Ranked, b: Ranked): number {
  return (
    rank(a.state) - rank(b.state) ||
    (a.session.lastEventTs ?? "").localeCompare(b.session.lastEventTs ?? "") ||
    a.session.id.localeCompare(b.session.id)
  );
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

export function spawnFailure(verb: string, exitCode: number | undefined, stderr: string): string | undefined {
  if (exitCode === undefined) return `tenaza ${verb} no arrancó: ¿está \`tenaza\` en el PATH?`;
  if (exitCode === 0) return undefined;
  const said = stderr
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (said === undefined) return `tenaza ${verb} salió con código ${exitCode}`;
  return `tenaza ${verb}: ${said.replace(/^tenaza: /, "")}`;
}

/** Claude Code may report the command with its plugin prefix. */
export function isGlanceCommand(run: { command: string; args: string }): boolean {
  return (run.command === "tenaza" || run.command === "tenaza:tenaza") && run.args.trim() === "glance";
}

export function feedGate(): { start(): AbortSignal | undefined; stop(): void } {
  let run: AbortController | undefined;
  return {
    start() {
      if (run !== undefined) return undefined;
      run = new AbortController();
      return run.signal;
    },
    stop() {
      run?.abort();
      run = undefined;
    },
  };
}
