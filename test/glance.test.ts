import { describe, expect, test } from "bun:test";
import {
  type GlancePayload,
  type GlanceSession,
  daemonPortFile,
  daemonPortFrom,
  feedGate,
  glance,
  isGlanceCommand,
  readBoardFrame,
  spawnFailure,
  splitSseFrames,
  tenazaHomeFrom,
} from "../src/glance";
import { DEFAULT_DAEMON_PORT, daemonPortPath } from "../src/paths";

const NOW = new Date("2026-12-02T12:00:00.000Z");
const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1000).toISOString();

function session(id: string, project: string, extra: Partial<GlanceSession> = {}): GlanceSession {
  return { id, project, lastEventTs: ago(10), ...extra };
}

function payload(partial: Partial<GlancePayload>): GlancePayload {
  return {
    policy: { stallMinutes: 15, waitSeconds: 180 },
    sessions: [],
    inbox: [],
    ...partial,
  };
}

describe("grouping", () => {
  test("one line per project, by the project label when the Session has one", () => {
    const view = glance(
      payload({ sessions: [session("a", "tenaza"), session("b", "tenaza"), session("c", "rudy")] }),
      NOW,
    );
    expect(view.lines.map((l) => [l.project, l.states.length])).toEqual([
      ["rudy", 1],
      ["tenaza", 2],
    ]);
  });

  test("a Session with no label groups by the last segment of its directory", () => {
    const view = glance(
      payload({ sessions: [session("a", "/Users/me/code/rudy"), session("b", "/Users/me/code/rudy/")] }),
      NOW,
    );
    expect(view.lines.map((l) => l.project)).toEqual(["rudy"]);
  });

  test("a directory under a Yunque worktree groups under its repo, as the Live surface names it", () => {
    const view = glance(
      payload({ sessions: [session("a", "/ws/.worktrees/tenaza/aw/glance/02-e5fe"), session("b", "/ws/repos/tenaza")] }),
      NOW,
    );
    expect(view.lines.map((l) => [l.project, l.states.length])).toEqual([["tenaza", 2]]);
  });

  test("Sessions that have ended are left out, and a project with none alive draws no line", () => {
    const view = glance(
      payload({
        sessions: [
          session("a", "tenaza", { endedAt: ago(5) }),
          session("b", "rudy"),
          session("c", "rudy", { endedAt: ago(60) }),
        ],
      }),
      NOW,
    );
    expect(view.lines).toEqual([{ project: "rudy", states: ["working"], top: "working", focus: "b" }]);
  });
});

describe("urgency", () => {
  test("a Session ranks asks, then stalled, then waiting, then working", () => {
    const view = glance(
      payload({
        sessions: [
          session("work", "p"),
          session("wait", "p", { turnWait: { since: ago(30), backgroundCount: 0 } }),
          session("stall", "p", { lastEventTs: ago(16 * 60) }),
          session("ask", "p"),
        ],
        inbox: [{ sessionId: "ask", ts: ago(20), decision: "held" }],
      }),
      NOW,
    );
    expect(view.lines[0]).toEqual({
      project: "p",
      states: ["asks", "stalled", "waiting", "working"],
      top: "asks",
      focus: "ask",
    });
  });

  test("a native prompt reads as waiting, like a Turn that ended", () => {
    const view = glance(
      payload({ sessions: [session("a", "p", { nativeWait: { kind: "permission_prompt", since: ago(5) } })] }),
      NOW,
    );
    expect(view.lines[0]?.top).toBe("waiting");
  });

  test("lines order by their most urgent Session, then by name", () => {
    const view = glance(
      payload({
        sessions: [
          session("a", "zeta"),
          session("b", "alpha"),
          session("c", "mid", { lastEventTs: ago(20 * 60) }),
          session("d", "beta"),
          session("e", "last"),
        ],
        inbox: [{ sessionId: "e", ts: ago(1), decision: "held" }],
      }),
      NOW,
    );
    expect(view.lines.map((l) => `${l.project}:${l.top}`)).toEqual([
      "last:asks",
      "mid:stalled",
      "alpha:working",
      "beta:working",
      "zeta:working",
    ]);
  });
});

describe("the Session a line focuses", () => {
  test("is the line's most urgent Session: asks, then stalled, then waiting, then working", () => {
    const line = (sessions: GlanceSession[], inbox: GlancePayload["inbox"] = []) =>
      glance(payload({ sessions, inbox }), NOW).lines[0]?.focus;
    const work = session("work", "p");
    const wait = session("wait", "p", { turnWait: { since: ago(30), backgroundCount: 0 } });
    const stall = session("stall", "p", { lastEventTs: ago(16 * 60) });
    const ask = session("ask", "p");
    const held = [{ sessionId: "ask", ts: ago(20), decision: "held" as const }];

    expect(line([work, wait, stall, ask], held)).toBe("ask");
    expect(line([work, wait, stall])).toBe("stall");
    expect(line([work, wait])).toBe("wait");
    expect(line([work])).toBe("work");
  });

  test("a lapsed hold no longer pulls the focus to its Session", () => {
    const view = glance(
      payload({
        sessions: [session("lapsed", "p"), session("wait", "p", { turnWait: { since: ago(30), backgroundCount: 0 } })],
        inbox: [{ sessionId: "lapsed", ts: ago(181), decision: "held" }],
      }),
      NOW,
    );
    expect(view.lines[0]?.focus).toBe("wait");
  });

  test("between two equally urgent Sessions, the one silent longest", () => {
    const view = glance(
      payload({
        sessions: [
          session("a-recent", "p", { turnWait: { since: ago(5), backgroundCount: 0 }, lastEventTs: ago(5) }),
          session("z-older", "p", { turnWait: { since: ago(90), backgroundCount: 0 }, lastEventTs: ago(90) }),
        ],
      }),
      NOW,
    );
    expect(view.lines[0]?.focus).toBe("z-older");
  });

  test("an ended Session is never focused, even when it is the only one left asking", () => {
    const view = glance(
      payload({
        sessions: [session("gone", "p", { endedAt: ago(5) }), session("alive", "p")],
        inbox: [{ sessionId: "gone", ts: ago(5), decision: "held" }],
      }),
      NOW,
    );
    expect(view.lines).toEqual([{ project: "p", states: ["working"], top: "working", focus: "alive" }]);
  });
});

describe("the Inbox count", () => {
  test("a held item counts as asks while its hold is live, and as pending once it has lapsed", () => {
    const view = glance(
      payload({
        sessions: [session("live", "p"), session("lapsed", "q")],
        inbox: [
          { sessionId: "live", ts: ago(179), decision: "held" },
          { sessionId: "lapsed", ts: ago(181), decision: "held" },
        ],
      }),
      NOW,
    );
    expect(view.inbox).toEqual({ asks: 1, pending: 1 });
    expect(view.lines.map((l) => `${l.project}:${l.top}`)).toEqual(["p:asks", "q:working"]);
  });

  test("a plain denied or unblockable item is pending, whatever its Session's state", () => {
    const view = glance(
      payload({
        sessions: [session("gone", "p", { endedAt: ago(10) })],
        inbox: [
          { sessionId: "gone", ts: ago(5), decision: "deny" },
          { sessionId: "other", ts: ago(5), decision: "allow" },
        ],
      }),
      NOW,
    );
    expect(view.inbox).toEqual({ asks: 0, pending: 2 });
    expect(view.lines).toEqual([]);
  });

  test("the lapse follows the Policy's own wait window", () => {
    const view = glance(
      payload({
        policy: { stallMinutes: 15, waitSeconds: 30 },
        sessions: [session("a", "p")],
        inbox: [{ sessionId: "a", ts: ago(45), decision: "held" }],
      }),
      NOW,
    );
    expect(view.inbox).toEqual({ asks: 0, pending: 1 });
  });
});

describe("the feed", () => {
  test("splits complete SSE frames and keeps the torn tail for the next chunk", () => {
    const first = splitSseFrames('data: {"a":1}\n\ndata: {"b"');
    expect(first).toEqual({ data: ['{"a":1}'], rest: 'data: {"b"' });
    const second = splitSseFrames(`${first.rest}:2}\n\n`);
    expect(second).toEqual({ data: ['{"b":2}'], rest: "" });
  });

  test("a frame with no data line yields nothing", () => {
    expect(splitSseFrames(": keepalive\n\n")).toEqual({ data: [], rest: "" });
  });

  test("reads a board frame, and refuses one that is torn or of another version", () => {
    const frame = JSON.stringify({ v: 1, ...payload({ sessions: [session("a", "p")] }) });
    expect(readBoardFrame(frame)?.sessions).toHaveLength(1);
    expect(readBoardFrame("{not json")).toBeUndefined();
    expect(readBoardFrame(JSON.stringify({ v: 2, policy: {}, sessions: [], inbox: [] }))).toBeUndefined();
    expect(readBoardFrame(JSON.stringify({ v: 1, policy: {} }))).toBeUndefined();
  });
});

describe("where the Daemon is", () => {
  test("TENAZA_HOME wins over HOME", () => {
    expect(tenazaHomeFrom({ TENAZA_HOME: "/tmp/scratch", HOME: "/Users/me" })).toBe("/tmp/scratch");
    expect(tenazaHomeFrom({ HOME: "/Users/me" })).toBe("/Users/me/.tenaza");
  });

  test("reads the same port file the Daemon writes", () => {
    expect(daemonPortFile("/tmp/scratch")).toBe(daemonPortPath("/tmp/scratch"));
  });

  test("the port is the one the Daemon recorded", () => {
    expect(daemonPortFrom({ TENAZA_HOME: "/tmp/scratch" }, "4791\n")).toBe(4791);
    expect(daemonPortFrom({}, "5000")).toBe(5000);
  });

  test("under TENAZA_HOME, no recorded port means that home's Daemon is down, never the default home's", () => {
    expect(daemonPortFrom({ TENAZA_HOME: "/tmp/scratch" }, undefined)).toBeUndefined();
    expect(daemonPortFrom({ TENAZA_HOME: "/tmp/scratch" }, "not a port")).toBeUndefined();
    expect(daemonPortFrom({ TENAZA_HOME: "/tmp/scratch" }, "70000")).toBeUndefined();
  });

  test("in the default home, no recorded port falls back to Tenaza's default", () => {
    expect(daemonPortFrom({}, undefined)).toBe(DEFAULT_DAEMON_PORT);
    expect(daemonPortFrom({}, "not a port")).toBe(DEFAULT_DAEMON_PORT);
  });
});

describe("a spawned verb that fails", () => {
  test("a zero exit is no failure", () => {
    expect(spawnFailure("focus", 0, "")).toBeUndefined();
  });

  test("shows the verb's own first line of complaint, on one line", () => {
    expect(spawnFailure("focus", 1, "\ntenaza: unknown Session abc\nmore detail\n")).toBe(
      "tenaza focus: unknown Session abc",
    );
  });

  test("says how it exited when the verb said nothing", () => {
    expect(spawnFailure("open", 2, "  \n")).toBe("tenaza open salió con código 2");
  });

  test("a verb that could not start at all", () => {
    expect(spawnFailure("focus", undefined, "")).toBe("tenaza focus no arrancó: ¿está `tenaza` en el PATH?");
  });
});

describe("the command", () => {
  test("`/tenaza glance` opens the Glance; bare `/tenaza` and other arguments do not", () => {
    expect(isGlanceCommand({ command: "tenaza", args: "glance" })).toBe(true);
    expect(isGlanceCommand({ command: "tenaza:tenaza", args: " glance " })).toBe(true);
    expect(isGlanceCommand({ command: "tenaza", args: "" })).toBe(false);
    expect(isGlanceCommand({ command: "tenaza", args: "open" })).toBe(false);
    expect(isGlanceCommand({ command: "other", args: "glance" })).toBe(false);
  });
});

describe("feedGate", () => {
  test("a second start while a feed runs is refused", () => {
    const gate = feedGate();
    expect(gate.start()).toBeDefined();
    expect(gate.start()).toBeUndefined();
  });

  test("stop aborts the running feed, and the next start gets a fresh one", () => {
    const gate = feedGate();
    const first = gate.start();
    gate.stop();
    expect(first?.aborted).toBe(true);

    const second = gate.start();
    expect(second).toBeDefined();
    expect(second?.aborted).toBe(false);
  });

  test("stop with no feed running does nothing", () => {
    expect(() => feedGate().stop()).not.toThrow();
  });
});
