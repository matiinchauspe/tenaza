import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ANNOUNCE_DECLARATION,
  CHECKPOINT_NUDGE,
  handleClaudeHook,
  hasExitVerdict,
  isDispatchedRun,
  isNudgeDue,
  LABEL_NOT_RECORDED,
  parseLabelCommand,
  shouldNudgeCheckpoint,
} from "../../src/adapters/claude";
import { liveAnsweredEvent, promptSubmittedEvent, sessionEndedEvent, sessionLabeledEvent } from "../../src/contract/event";
import { writeAlive } from "../../src/daemonlink";
import { decideAction } from "../../src/decide";
import { inboxIdentityHash } from "../../src/identity";
import { appendEvent, appendHumanEvent, readSessionEvents } from "../../src/log";
import { SAMPLE_EVERY_GROWTH_BYTES } from "../../src/toolcalls";
import { readNotificationRecorder } from "../../src/notify";
import { renderSessionTree } from "../../src/sessions";
import { sessionLabelsMarkerPath, sessionTouchedPath, usageSampleMarkerPath } from "../../src/paths";
import { buildBoardPayload } from "../../src/daemon";
import { parseBoardPayload } from "../../src/contract/live";
import { sessionStartedEvent } from "../../src/contract/event";

const fixture = (name: string) =>
  path.join(import.meta.dir, "..", "fixtures", "transcripts", name);

describe("Claude Code PreToolUse adapter", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "tenaza-claude-"));
    mkdirSync(path.join(home, "config"), { recursive: true });
    writeFileSync(
      path.join(home, "config", "policy.toml"),
      `
[[rule]]
match = "gh pr merge"
effect = "human"

[[rule]]
match = "railway run"
effect = "flag"
`,
    );
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  test("denies a human-ruled Bash command with the standard message", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "gh pr merge 58" },
    });

    expect(response?.hookSpecificOutput?.permissionDecision).toBe("deny");
    const reason = response?.hookSpecificOutput?.permissionDecisionReason ?? "";
    expect(reason).toMatch(/inbox [0-9a-f]{4,40}\./);
    expect(reason.toLowerCase()).toContain("reserved for the human");
    expect(reason.toLowerCase()).toContain("do not retry");
    expect(reason.toLowerCase()).toContain("tell the user");
    expect(reason.toLowerCase()).toContain("continue");
  });

  test("a human-ruled Bash command INSIDE a subagent is decided and logged under agent_id, never session_id (ticket 05, M2)", async () => {
    // The real bug (#1423): v0.1 keyed PreToolUse's decision by
    // `session_id` always, so a subagent's own denied command landed in
    // the PARENT's log instead of its own.
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "gh pr merge 58" },
      agent_id: "agent-1",
    });

    expect(response?.hookSpecificOutput?.permissionDecision).toBe("deny");
    expect(readSessionEvents("sess-1", home)).toHaveLength(0);
    const events = readSessionEvents("agent-1", home);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ session: "agent-1", type: "action.decided", data: { decision: "deny" } });
  });

  test("a flag-ruled Bash command still logs action.decided, but returns NO hook output at all (decision 07, H2)", async () => {
    // v0.1's mistake: answering an explicit `allow` here runs BEFORE Claude
    // Code's own auto-mode classifier and skips it — LESS safe than saying
    // nothing. A `flag` match must still be recorded, just never as a
    // permission decision.
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "railway run -- psql" },
    });

    expect(response).toBeUndefined();
    const events = readSessionEvents("sess-1", home);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ data: { decision: "allow" } });
  });

  test("a Bash command matching no Rule produces no response and no log entry", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "ls -la" },
    });

    expect(response).toBeUndefined();
    expect(readSessionEvents("sess-1", home)).toHaveLength(0);
  });

  test("an mcp__ tool call normalizes fine even when the Policy carries ZERO mcp Rules (ticket 04 backward compat)", async () => {
    // The outer Policy (above) has only `shell` Rules — proves a Policy with
    // no `mcp` Rule at all never crashes on an mcp Action: it's simply an
    // allow, not logged, same as any other no-match.
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "mcp__neon__run_sql",
      tool_input: { sql: "select 1" },
    });

    expect(response).toBeUndefined();
    expect(readSessionEvents("sess-1", home)).toHaveLength(0);
  });

  test("a non-Bash tool call is passed through untouched", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Read",
      tool_input: { file_path: "/tmp/x" },
    });

    expect(response).toBeUndefined();
    expect(readSessionEvents("sess-1", home)).toHaveLength(0);
  });

  test("SessionStart writes session.started with no parent and the Adapter's declared Capabilities", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "SessionStart",
      cwd: "/repo",
    });

    expect(response).toEqual({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: ANNOUNCE_DECLARATION } });
    const events = readSessionEvents("sess-1", home);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      session: "sess-1",
      type: "session.started",
      data: { runtime: "claude", cwd: "/repo", capabilities: ["observe", "block", "measure"] },
    });
    expect((events[0] as { data: { parent?: string } }).data.parent).toBeUndefined();
  });

  /**
   * Ticket 11 (decision 09): `handleSessionStart` actually wires up
   * `captureTerminalLocator()` — unit-tested on its own in
   * `test/terminallocator.test.ts` (with an injected `psWalk`); this
   * confirms the END-TO-END integration, by temporarily setting
   * `process.env` to a known fixture (saved and restored either way) —
   * legitimate here, unlike a flaky assumption about whatever this
   * process's own real environment happens to carry.
   */
  test("SessionStart also captures and stores the terminal locator from its own env (decision 09, ticket 11)", async () => {
    const saved = { TERM_PROGRAM: process.env.TERM_PROGRAM, ORCA_TERMINAL_HANDLE: process.env.ORCA_TERMINAL_HANDLE };
    process.env.TERM_PROGRAM = "Orca";
    process.env.ORCA_TERMINAL_HANDLE = "term_fixture123";
    try {
      await handleClaudeHook(home, { session_id: "sess-2", hook_event_name: "SessionStart", cwd: "/repo" });
    } finally {
      process.env.TERM_PROGRAM = saved.TERM_PROGRAM;
      process.env.ORCA_TERMINAL_HANDLE = saved.ORCA_TERMINAL_HANDLE;
    }

    const events = readSessionEvents("sess-2", home);
    expect(events[0]).toMatchObject({
      type: "session.started",
      data: { terminal: { termProgram: "Orca", orcaHandle: "term_fixture123" } },
    });
  });

  /**
   * Ticket 02 ("a dead Session stops reading as live"): `handleSessionStart`
   * also wires up `captureProcessMarker()` — unit-tested on its own in
   * `test/terminallocator.test.ts` (with an injected `psRead`); this
   * confirms the END-TO-END integration against THIS test process's own
   * real `process.ppid` (deterministic — it never changes for the life of
   * the process, so asserting against it directly is not a flaky guess).
   */
  test("SessionStart also captures the runtime's own pid (ticket 02)", async () => {
    await handleClaudeHook(home, { session_id: "sess-pid", hook_event_name: "SessionStart", cwd: "/repo" }, "darwin");
    const events = readSessionEvents("sess-pid", home);
    expect((events[0] as { data: { pid?: number } }).data.pid).toBe(process.ppid);
  });

  test("SubagentStart never captures a terminal locator — resolving its PARENT's is the core's own job (ticket 11)", async () => {
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "SubagentStart",
      agent_id: "agent-1",
      cwd: "/repo",
    });
    const events = readSessionEvents("agent-1", home);
    expect((events[0] as { data: { terminal?: unknown } }).data.terminal).toBeUndefined();
  });

  /**
   * Ticket 02: UNLIKE the terminal locator, a subagent's own `session.started`
   * DOES carry a `pid` — it shares the same OS process as its parent, so its
   * own liveness check needs no parent walk at read time.
   */
  test("SubagentStart also captures the runtime's own pid (ticket 02)", async () => {
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "SubagentStart",
      agent_id: "agent-pid",
      cwd: "/repo",
    }, "darwin");
    const events = readSessionEvents("agent-pid", home);
    expect((events[0] as { data: { pid?: number } }).data.pid).toBe(process.ppid);
  });

  test("SubagentStart writes session.started keyed by agent_id, parented to session_id", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "SubagentStart",
      agent_id: "agent-1",
      cwd: "/repo",
    });

    expect(response).toEqual({ hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: ANNOUNCE_DECLARATION } });
    expect(readSessionEvents("sess-1", home)).toHaveLength(0);
    const events = readSessionEvents("agent-1", home);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      session: "agent-1",
      type: "session.started",
      data: { parent: "sess-1", runtime: "claude", cwd: "/repo", capabilities: ["observe", "block", "measure"] },
    });
  });

  test("SubagentStop writes session.ended for the agent_id Session, never the parent", async () => {
    // A REAL subagent — as of 2026-10-27, SubagentStop writes nothing at
    // all for an agent_id with no prior log, so the SubagentStart that
    // actually happens for a real subagent comes first.
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "SubagentStart",
      agent_id: "agent-1",
      cwd: "/repo",
    });

    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "SubagentStop",
      agent_id: "agent-1",
    });

    expect(response).toBeUndefined();
    expect(readSessionEvents("sess-1", home)).toHaveLength(0);
    const events = readSessionEvents("agent-1", home);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ session: "agent-1", type: "session.ended" });
  });

  test("SessionEnd writes session.ended for session_id, carrying the runtime's reason", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "SessionEnd",
      reason: "clear",
    });

    expect(response).toBeUndefined();
    const events = readSessionEvents("sess-1", home);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ session: "sess-1", type: "session.ended", data: { reason: "clear" } });
  });

  test("SessionEnd with a transcript_path ALSO samples usage for session_id (q9)", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "SessionEnd",
      reason: "clear",
      transcript_path: fixture("below-threshold.jsonl"),
    });

    expect(response).toBeUndefined();
    const events = readSessionEvents("sess-1", home);
    expect(events).toHaveLength(2);
    expect(events).toContainEqual(expect.objectContaining({ type: "session.ended" }));
    expect(events).toContainEqual(
      expect.objectContaining({ type: "usage.sampled", data: { context_tokens: 75704 } }),
    );
  });

  test("SubagentStop with an agent_transcript_path ALSO samples usage for agent_id, not session_id", async () => {
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "SubagentStart",
      agent_id: "agent-1",
      cwd: "/repo",
    });

    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "SubagentStop",
      agent_id: "agent-1",
      agent_transcript_path: fixture("above-threshold.jsonl"),
    });

    expect(response).toBeUndefined();
    expect(readSessionEvents("sess-1", home)).toHaveLength(0);
    const events = readSessionEvents("agent-1", home);
    expect(events).toHaveLength(3);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "usage.sampled", data: { context_tokens: 242170 } }),
    );
  });

  test("SubagentStop reads agent_transcript_path, NEVER the sibling transcript_path — which names the PARENT's transcript (ticket 05, M3)", async () => {
    // The real bug (#1423/#1436): v0.1 measured the parent's transcript for
    // every subagent, so dozens of internal side-agents all showed the
    // SAME huge token count as their parent. Give the two fields
    // DIFFERENT fixtures and assert the subagent's own (smaller) number
    // wins — proof `transcript_path` here is read by nobody.
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "SubagentStart",
      agent_id: "agent-1",
      cwd: "/repo",
    });

    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "SubagentStop",
      agent_id: "agent-1",
      transcript_path: fixture("above-threshold.jsonl"),
      agent_transcript_path: fixture("below-threshold.jsonl"),
    });

    expect(response).toBeUndefined();
    const events = readSessionEvents("agent-1", home);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "usage.sampled", data: { context_tokens: 75704 } }),
    );
  });

  test("SubagentStop with only a (parent) transcript_path and no agent_transcript_path samples nothing — never falls back to the wrong transcript", async () => {
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "SubagentStart",
      agent_id: "agent-1",
      cwd: "/repo",
    });

    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "SubagentStop",
      agent_id: "agent-1",
      transcript_path: fixture("above-threshold.jsonl"),
    });

    expect(response).toBeUndefined();
    const events = readSessionEvents("agent-1", home);
    expect(events.map((e) => e.type)).toEqual(["session.started", "session.ended"]);
    expect(events.some((e) => e.type === "usage.sampled")).toBe(false);
  });

  test("Stop samples usage for session_id, without ending the Session — and records turn.ended (ticket 05), usage FIRST", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "Stop",
      transcript_path: fixture("above-threshold.jsonl"),
    });

    expect(response).toBeUndefined();
    const events = readSessionEvents("sess-1", home);
    expect(events.map((e) => e.type)).toEqual(["usage.sampled", "turn.ended"]);
    expect(events[0]).toMatchObject({
      session: "sess-1",
      type: "usage.sampled",
      data: { context_tokens: 242170 },
    });
  });

  test("Stop with a transcript that yields no usage writes no usage.sampled Event — never a zero sample — but still records turn.ended (ticket 05)", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "Stop",
      transcript_path: fixture("no-usage.jsonl"),
    });

    expect(response).toBeUndefined();
    const events = readSessionEvents("sess-1", home);
    expect(events.map((e) => e.type)).toEqual(["turn.ended"]);
  });

  test("Stop with no transcript_path at all degrades silently — no crash, no sample, but still records turn.ended (ticket 05)", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "Stop",
    });

    expect(response).toBeUndefined();
    const events = readSessionEvents("sess-1", home);
    expect(events.map((e) => e.type)).toEqual(["turn.ended"]);
  });

  test("PostToolUse below the 25th call counts but writes nothing", async () => {
    for (let i = 1; i < 25; i++) {
      const response = await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "PostToolUse",
        transcript_path: fixture("below-threshold.jsonl"),
      });
      expect(response).toBeUndefined();
    }

    expect(readSessionEvents("sess-1", home)).toHaveLength(0);
  });

  test("PostToolUse on exactly the 25th call samples usage for session_id, and not before", async () => {
    for (let i = 1; i < 25; i++) {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "PostToolUse",
        transcript_path: fixture("below-threshold.jsonl"),
      });
    }
    expect(readSessionEvents("sess-1", home)).toHaveLength(0);

    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PostToolUse",
      transcript_path: fixture("below-threshold.jsonl"),
    });

    expect(response).toBeUndefined();
    const events = readSessionEvents("sess-1", home);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "usage.sampled", data: { context_tokens: 75704 } });
  });

  test("a `tenaza label` Bash command labels session_id's Session when there is no agent_id", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "tenaza label ticket=RES-131 project=reservee" },
    });

    expect(response).toBeUndefined();
    const events = readSessionEvents("sess-1", home);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      session: "sess-1",
      type: "session.labeled",
      data: { labels: { ticket: "RES-131", project: "reservee" } },
    });
  });

  test("a `tenaza label` Bash command run inside a subagent labels agent_id's Session, never session_id's (AC1)", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "tenaza label ticket=RES-131 project=reservee" },
      agent_id: "agent-1",
    });

    expect(response).toBeUndefined();
    expect(readSessionEvents("sess-1", home)).toHaveLength(0);
    const events = readSessionEvents("agent-1", home);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      session: "agent-1",
      type: "session.labeled",
      data: { labels: { ticket: "RES-131", project: "reservee" } },
    });
  });

  test("a `tenaza label` command never goes through the Policy — no action.decided, even with a matching Rule", async () => {
    writeFileSync(
      path.join(home, "config", "policy.toml"),
      `
[[rule]]
match = "tenaza label"
effect = "human"
`,
    );

    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "tenaza label ticket=RES-131" },
    });

    expect(response).toBeUndefined();
    const events = readSessionEvents("sess-1", home);
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe("session.labeled");
  });

  /**
   * announce-declaration/01 (the Policy bypass, engram #1736): only a PURE
   * label command skips the Policy. One chained, piped, substituted or
   * redirected is not an announce — it falls through to `decideAction`
   * whole, so a reserved command riding behind a label still hits its Rule.
   */
  test("a reserved command chained after `tenaza label` still hits its Rule — and labels nothing", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "tenaza label project=acme && gh pr merge 1" },
    });

    expect(response?.hookSpecificOutput?.permissionDecision).toBe("deny");
    expect(response?.hookSpecificOutput?.additionalContext).toBe(LABEL_NOT_RECORDED);
    expect(readSessionEvents("sess-1", home).some((event) => event.type === "session.labeled")).toBe(false);
  });

  test("a label inside a harmless non-pure command is not recorded — and the agent is told, with no permission decision", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "cd /repo && tenaza label project=acme" },
    });

    expect(response).toEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: LABEL_NOT_RECORDED },
    });
    expect(readSessionEvents("sess-1", home).some((event) => event.type === "session.labeled")).toBe(false);
  });

  test.each(["/opt/homebrew/bin/tenaza label project=acme", 'tenaza label verdict="needs work"'])(
    "a path-qualified or multi-word label is told it was not recorded too: %p",
    async (command) => {
      const response = await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command },
      });

      expect(response?.hookSpecificOutput?.additionalContext).toBe(LABEL_NOT_RECORDED);
      expect(response?.hookSpecificOutput?.permissionDecision).toBeUndefined();
    },
  );

  test("a command that never mentions a label gets no label notice", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "cd /repo && ls" },
    });

    expect(response).toBeUndefined();
  });

  test.each([
    ['tenaza label ticket="API-42"', { ticket: "API-42" }],
    ["tenaza label project='acme' verdict=pass", { project: "acme", verdict: "pass" }],
    ["tenaza label a=b\tc=d", { a: "b", c: "d" }],
    ["  tenaza   label a=b  ", { a: "b" }],
  ])("parseLabelCommand still takes a pure label: %p", (command, labels) => {
    expect(parseLabelCommand(command)).toEqual(labels);
  });

  test.each([
    "./tenaza label a=b",
    "/tmp/x/tenaza label a=b",
    "/tmp/*/tenaza label a=b",
    "/opt/homebrew/bin/tenaza label a=b",
    "tenaza label a=(b",
    "tenaza label a=b < in.txt",
    "tenaza label a=b \\",
    "tenaza label verdict='needs work'",
    'tenaza label a="b',
    "tenaza label a=b'",
  ])("parseLabelCommand rejects a path-qualified, unbalanced or escaped label: %p", (command) => {
    expect(parseLabelCommand(command)).toBeUndefined();
  });

  test.each([
    "tenaza label project=acme && gh pr merge 1",
    "tenaza label project=acme; gh pr merge 1",
    "tenaza label project=acme || gh pr merge 1",
    "tenaza label project=acme | sh",
    "tenaza label project=$(gh pr merge 1)",
    "tenaza label project=`gh pr merge 1`",
    "tenaza label project=acme > out.txt",
    "tenaza label project=acme\ngh pr merge 1",
    'tenaza label verdict="needs work"',
    "tenaza label project=acme &",
  ])("parseLabelCommand rejects a command that is not a pure label: %p", (command) => {
    expect(parseLabelCommand(command)).toBeUndefined();
  });

  test("`tenaza label` with no key=value pairs writes nothing — degrades silently, never a crash", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "tenaza label" },
    });

    expect(response).toBeUndefined();
    expect(readSessionEvents("sess-1", home)).toHaveLength(0);
  });

  test("a bare `tenaza` or `tenaza status` command is not mistaken for a label announce", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "tenaza status" },
    });

    expect(response).toBeUndefined();
    expect(readSessionEvents("sess-1", home)).toHaveLength(0);
  });

  describe("last tool (board lastTool)", () => {
    const lastToolOf = (session: string) =>
      buildBoardPayload(home).sessions.find((s) => s.id === session)?.lastTool;

    test("a PostToolUse for Read puts lastTool {name: Read, ts} on the board session", async () => {
      const before = Date.now();
      await handleClaudeHook(home, { session_id: "sess-1", hook_event_name: "PostToolUse", tool_name: "Read", cwd: home });
      const lastTool = lastToolOf("sess-1");
      expect(lastTool?.name).toBe("Read");
      expect(new Date(lastTool!.ts).getTime()).toBeGreaterThanOrEqual(before);
      expect(new Date(lastTool!.ts).getTime()).toBeLessThanOrEqual(Date.now());
    });

    test("a later PostToolUse for Edit on the same session replaces it", async () => {
      await handleClaudeHook(home, { session_id: "sess-1", hook_event_name: "PostToolUse", tool_name: "Read", cwd: home });
      await handleClaudeHook(home, { session_id: "sess-1", hook_event_name: "PostToolUse", tool_name: "Edit", cwd: home });
      expect(lastToolOf("sess-1")?.name).toBe("Edit");
    });

    test("a subagent's PostToolUse sets lastTool on the subagent's own session, not its parent's", async () => {
      appendEvent(home, sessionStartedEvent("parent-1", { runtime: "claude", cwd: home, capabilities: ["observe"] }));
      await handleClaudeHook(home, { session_id: "parent-1", hook_event_name: "PostToolUse", tool_name: "Bash", cwd: home });
      await handleClaudeHook(home, {
        session_id: "parent-1",
        agent_id: "agent-9",
        hook_event_name: "PostToolUse",
        tool_name: "WebSearch",
        cwd: home,
      });
      expect(lastToolOf("agent-9")?.name).toBe("WebSearch");
      expect(lastToolOf("parent-1")?.name).toBe("Bash");
    });

    test("a session with no tool call yet has no lastTool, and the payload stays valid", () => {
      appendEvent(home, sessionStartedEvent("sess-1", { runtime: "claude", cwd: home, capabilities: ["observe"] }));
      const payload = buildBoardPayload(home);
      expect(payload.sessions[0]?.lastTool).toBeUndefined();
      expect(parseBoardPayload(JSON.parse(JSON.stringify(payload)))).toBeDefined();
    });

    test("a PostToolUse carrying a tool name writes no Event beyond the backfilled session.started", async () => {
      await handleClaudeHook(home, { session_id: "sess-1", hook_event_name: "PostToolUse", tool_name: "Grep", cwd: home });
      await handleClaudeHook(home, { session_id: "sess-1", hook_event_name: "PostToolUse", tool_name: "Glob", cwd: home });
      expect(readSessionEvents("sess-1", home).map((e) => e.type)).toEqual(["session.started"]);
    });

    test("a PostToolUse with no tool_name leaves any earlier lastTool alone", async () => {
      await handleClaudeHook(home, { session_id: "sess-1", hook_event_name: "PostToolUse", tool_name: "Read", cwd: home });
      await handleClaudeHook(home, { session_id: "sess-1", hook_event_name: "PostToolUse", cwd: home });
      expect(lastToolOf("sess-1")?.name).toBe("Read");
    });
  });

  test("PostToolUse counts are scoped per Session, never shared across sessions", async () => {
    for (let i = 1; i < 25; i++) {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "PostToolUse",
        transcript_path: fixture("below-threshold.jsonl"),
      });
    }
    // sess-2's own 25th call must trigger its own sample, unaffected by sess-1's count.
    for (let i = 1; i < 25; i++) {
      await handleClaudeHook(home, {
        session_id: "sess-2",
        hook_event_name: "PostToolUse",
        transcript_path: fixture("above-threshold.jsonl"),
      });
    }
    expect(readSessionEvents("sess-2", home)).toHaveLength(0);

    await handleClaudeHook(home, {
      session_id: "sess-2",
      hook_event_name: "PostToolUse",
      transcript_path: fixture("above-threshold.jsonl"),
    });
    expect(readSessionEvents("sess-2", home)).toHaveLength(1);
  });

  test("PostToolUse INSIDE a subagent counts under agent_id, never session_id (ticket 05, M2)", async () => {
    for (let i = 1; i < 25; i++) {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "PostToolUse",
        agent_id: "agent-1",
        agent_transcript_path: fixture("below-threshold.jsonl"),
      });
    }
    expect(readSessionEvents("agent-1", home)).toHaveLength(0);

    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PostToolUse",
      agent_id: "agent-1",
      agent_transcript_path: fixture("below-threshold.jsonl"),
    });

    // the 25th call for the SUBAGENT samples under its own Session —
    // the parent's log never sees any of this.
    expect(readSessionEvents("agent-1", home)).toHaveLength(1);
    expect(readSessionEvents("sess-1", home)).toHaveLength(0);
  });

  test("PostToolUse INSIDE a subagent samples agent_transcript_path, NEVER the sibling transcript_path which names the PARENT's transcript (ticket 05, M3 recurring in PostToolUse)", async () => {
    for (let i = 1; i <= 25; i++) {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "PostToolUse",
        agent_id: "agent-1",
        transcript_path: fixture("above-threshold.jsonl"),
        agent_transcript_path: fixture("below-threshold.jsonl"),
      });
    }

    const events = readSessionEvents("agent-1", home);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "usage.sampled", data: { context_tokens: 75704 } }),
    );
  });

  test("PostToolUse INSIDE a subagent with only a (parent) transcript_path and no agent_transcript_path samples NOTHING on the 25th call — never falls back to the wrong transcript", async () => {
    for (let i = 1; i <= 25; i++) {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "PostToolUse",
        agent_id: "agent-1",
        transcript_path: fixture("above-threshold.jsonl"),
      });
    }

    expect(readSessionEvents("agent-1", home)).toHaveLength(0);
  });

  test("PostToolUse INSIDE a subagent with no agent_transcript_path samples the subagent's OWN transcript beside the parent's on the 25th call — never the parent's tokens", async () => {
    // Claude Code's real layout: the parent at <dir>/<id>.jsonl, its
    // subagents at <dir>/<id>/subagents/agent-<agent_id>.jsonl.
    const projectDir = mkdtempSync(path.join(tmpdir(), "tenaza-claude-subagent-transcript-"));
    const parentTranscript = path.join(projectDir, "parent-1.jsonl");
    const subagentTranscript = path.join(projectDir, "parent-1", "subagents", "agent-agent-1.jsonl");
    writeFileSync(parentTranscript, readFileSync(fixture("above-threshold.jsonl")));
    mkdirSync(path.dirname(subagentTranscript), { recursive: true });
    writeFileSync(subagentTranscript, readFileSync(fixture("below-threshold.jsonl")));

    try {
      for (let i = 1; i <= 25; i++) {
        await handleClaudeHook(home, {
          session_id: "sess-1",
          hook_event_name: "PostToolUse",
          agent_id: "agent-1",
          transcript_path: parentTranscript,
        });
      }

      const samples = readSessionEvents("agent-1", home).filter((e) => e.type === "usage.sampled");
      expect(samples).toEqual([expect.objectContaining({ data: { context_tokens: 75704 } })]);
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  describe("notifications (ticket 08: 🔴 fires at the moment a sample crosses the threshold)", () => {
    test("a Stop call with a transcript above the threshold fires exactly one 🔴", async () => {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "Stop",
        transcript_path: fixture("above-threshold.jsonl"),
      });

      const notifications = readNotificationRecorder(home);
      expect(notifications).toHaveLength(1);
      expect(notifications[0]).toMatchObject({
        tag: "threshold-sess-1",
        title: "🔴 Tenaza · pasó 200k",
      });
      expect(notifications[0]?.message).toContain("242k");
    });

    test("a second sample still above the threshold sends nothing more — once per Session", async () => {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "Stop",
        transcript_path: fixture("above-threshold.jsonl"),
      });
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "Stop",
        transcript_path: fixture("above-threshold.jsonl"),
      });

      expect(readNotificationRecorder(home)).toHaveLength(1);
    });

    test("a sample below the threshold sends nothing", async () => {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "Stop",
        transcript_path: fixture("below-threshold.jsonl"),
      });

      expect(readNotificationRecorder(home)).toEqual([]);
    });

    test("Session completion (SessionEnd) on its own, with no crossing sample, sends nothing", async () => {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "SessionEnd",
        reason: "clear",
        transcript_path: fixture("below-threshold.jsonl"),
      });

      expect(readNotificationRecorder(home)).toEqual([]);
    });

    test("a Session whose transcript reads lower on a later sample (e.g. after compaction) still never re-crosses", async () => {
      // First sample crosses (above-threshold); the running max is what
      // `shouldNotifyThresholdCrossing` compares against, never the latest
      // alone, so a later LOWER sample must not look like "never crossed."
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "Stop",
        transcript_path: fixture("above-threshold.jsonl"),
      });
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "Stop",
        transcript_path: fixture("below-threshold.jsonl"),
      });

      expect(readNotificationRecorder(home)).toHaveLength(1);
    });

    test("SubagentStop samples and notifies for agent_id, never the parent session_id", async () => {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "SubagentStart",
        agent_id: "agent-1",
        cwd: "/repo",
      });

      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "SubagentStop",
        agent_id: "agent-1",
        agent_transcript_path: fixture("above-threshold.jsonl"),
      });

      const notifications = readNotificationRecorder(home);
      expect(notifications).toHaveLength(1);
      expect(notifications[0]?.tag).toBe("threshold-agent-1");
    });
  });
});

describe("a verdict=parked announce fires the one notification the human needs", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "tenaza-claude-parked-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  test("verdict=parked, labelled with a ticket, notifies naming that ticket", async () => {
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "tenaza label ticket=run-outcomes/02 base=main" },
    });
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "tenaza label verdict=parked" },
    });

    const notifications = readNotificationRecorder(home);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({ tag: "parked-sess-1", title: "🔴 Tenaza · te espera" });
    expect(notifications[0]?.message).toBe("#run-outcomes/02 espera tu respuesta");
  });

  test("verdict=checkpoint sends nothing — only `parked` needs the human", async () => {
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "tenaza label verdict=checkpoint" },
    });

    expect(readNotificationRecorder(home)).toEqual([]);
  });

  test("verdict=done and verdict=fail-fast send nothing either", async () => {
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "tenaza label verdict=done" },
    });
    await handleClaudeHook(home, {
      session_id: "sess-2",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "tenaza label verdict=fail-fast" },
    });

    expect(readNotificationRecorder(home)).toEqual([]);
  });

  test("a repeated verdict=parked announce sends only the one notification, never a second", async () => {
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "tenaza label verdict=parked" },
    });
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "tenaza label verdict=parked" },
    });

    expect(readNotificationRecorder(home)).toHaveLength(1);
  });

  test("a verdict=parked already in the log, with no marker, still blocks a second notification", async () => {
    appendEvent(home, sessionLabeledEvent("sess-1", { verdict: "parked" }));

    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "tenaza label verdict=parked" },
    });

    expect(readNotificationRecorder(home)).toEqual([]);
  });
});

describe("Live answering wiring (ticket 10): the adapter's own permission decision", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "tenaza-claude-live-"));
    mkdirSync(path.join(home, "config"), { recursive: true });
    writeFileSync(
      path.join(home, "config", "policy.toml"),
      `
[[rule]]
match = "gh pr merge"
effect = "human"

[live]
wait_seconds = 2
`,
    );
    process.env.TENAZA_LIVE_POLL_MS = "20";
  });

  afterEach(() => {
    delete process.env.TENAZA_LIVE_POLL_MS;
    rmSync(home, { recursive: true, force: true });
  });

  function postAnswer(session: string, answer: "approve" | "reject", message?: string): void {
    appendHumanEvent(home, liveAnsweredEvent(session, inboxIdentityHash(session, 1), answer, message));
  }

  test("a live APPROVE returns an EXPLICIT allow, with the human's message as additionalContext", async () => {
    writeAlive(home);
    const responsePromise = handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "gh pr merge 58" },
    });
    await Bun.sleep(60);
    postAnswer("sess-1", "approve", "dale, adelante");

    const response = await responsePromise;
    expect(response?.hookSpecificOutput?.permissionDecision).toBe("allow");
    expect(response?.hookSpecificOutput?.additionalContext).toBe("dale, adelante");
  });

  test("a live APPROVE with no message carries no additionalContext key at all", async () => {
    writeAlive(home);
    const responsePromise = handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "gh pr merge 58" },
    });
    await Bun.sleep(60);
    postAnswer("sess-1", "approve");

    const response = await responsePromise;
    expect(response?.hookSpecificOutput?.permissionDecision).toBe("allow");
    expect("additionalContext" in (response?.hookSpecificOutput ?? {})).toBe(false);
  });

  test("a live REJECT denies with the human's own message as the reason, never the generic 'Reserved for the human' wording", async () => {
    writeAlive(home);
    const responsePromise = handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "gh pr merge 58" },
    });
    await Bun.sleep(60);
    postAnswer("sess-1", "reject", "primero corré los tests");

    const response = await responsePromise;
    expect(response?.hookSpecificOutput?.permissionDecision).toBe("deny");
    expect(response?.hookSpecificOutput?.permissionDecisionReason).toBe("primero corré los tests");
  });

  test("expiry (no answer) denies with the spec's own es-AR wording, naming the inbox id", async () => {
    writeAlive(home);
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "gh pr merge 58" },
    });

    expect(response?.hookSpecificOutput?.permissionDecision).toBe("deny");
    const reason = response?.hookSpecificOutput?.permissionDecisionReason ?? "";
    expect(reason).toContain("nadie respondió");
    expect(reason).toMatch(/inbox [0-9a-f]{4,40} /);
  });

  test.each([
    ["gh pr merge 58", 'It matched the rule "gh pr merge".'],
    ['echo "unterminated gh pr merge', 'The command could not be parsed, and its text matched the rule "gh pr merge".'],
  ])("no Daemon up at all — the deny for %s names the rule", async (command, why) => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command },
    });

    expect(response?.hookSpecificOutput?.permissionDecision).toBe("deny");
    const reason = response?.hookSpecificOutput?.permissionDecisionReason ?? "";
    expect(reason).toMatch(/^Reserved for the human, inbox [0-9a-f]{4,40}\. /);
    expect(reason).toContain(why);
  });
});

describe("session.started backfill from a later event's own cwd (ticket 05, M6 — #1423's own fix)", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "tenaza-claude-backfill-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  test("a PostToolUse call for a Session that never got SessionStart backfills session.started from its own cwd", async () => {
    // A Session running before Tenaza was installed (or whose SessionStart
    // hook simply never fired) still gets grouped under a real project
    // on the next event that happens to carry a `cwd` — instead of
    // "(sin proyecto) sin datos" forever.
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PostToolUse",
      cwd: "/repos/predates-install",
    });

    const events = readSessionEvents("sess-1", home);
    expect(events[0]).toMatchObject({
      type: "session.started",
      data: { runtime: "claude", cwd: "/repos/predates-install" },
    });
    expect((events[0] as { data: { parent?: string } }).data.parent).toBeUndefined();
  });

  test("a PreToolUse call INSIDE a subagent that never got SubagentStart backfills session.started PARENTED to session_id", async () => {
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Read",
      tool_input: {},
      agent_id: "agent-1",
      cwd: "/repos/predates-install",
    });

    const events = readSessionEvents("agent-1", home);
    expect(events[0]).toMatchObject({
      type: "session.started",
      data: { parent: "sess-1", runtime: "claude", cwd: "/repos/predates-install" },
    });
  });

  test("a call with NO cwd at all backfills nothing — the Session simply stays lifecycle-less", async () => {
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PostToolUse",
    });

    expect(readSessionEvents("sess-1", home)).toHaveLength(0);
  });

  test("backfill never fires once the Session already has a session.started — never overwrites or duplicates one", async () => {
    await handleClaudeHook(home, { session_id: "sess-1", hook_event_name: "SessionStart", cwd: "/repo/real" });

    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PostToolUse",
      cwd: "/some/other/cwd",
    });

    const events = readSessionEvents("sess-1", home);
    expect(events.filter((e) => e.type === "session.started")).toHaveLength(1);
    expect(events[0]).toMatchObject({ data: { cwd: "/repo/real" } });
  });

  test("backfill never repeats when the log's FIRST line is NOT session.started — e.g. a Session that predates install (ticket 05 fix: sessionHasStarted's own infinite-append bug)", async () => {
    // The Session's log opens with an action.decided (ticket 01/02's own
    // lifecycle-less shape) — line 1 is NEVER session.started, real or
    // backfilled, since a backfill only ever appends at the END. Two
    // PostToolUse calls, each carrying a cwd, must still produce exactly
    // ONE session.started — not one per call.
    mkdirSync(path.join(home, "config"), { recursive: true });
    writeFileSync(path.join(home, "config", "policy.toml"), '\n[[rule]]\nmatch = "gh pr merge"\neffect = "human"\n');
    await decideAction(home, "sess-1", { kind: "shell", command: "gh pr merge 58", tool: "Bash" });

    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PostToolUse",
      cwd: "/repo/predates-install",
    });
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PostToolUse",
      cwd: "/repo/predates-install",
    });

    const events = readSessionEvents("sess-1", home);
    expect(events.filter((e) => e.type === "session.started")).toHaveLength(1);
  });
});

describe("SubagentStop deliberately never backfills (ticket 05 fix — would defeat isNoiseSession)", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "tenaza-claude-subagentstop-nobackfill-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  /**
   * As of 2026-10-27: this scenario — a bare SubagentStop with
   * NO prior SubagentStart or backfill — is Claude Code's own INTERNAL
   * side-agent signature (216 such logs measured in 24h on the real
   * `~/.tenaza/state`). It used to write `session.ended` + a usage sample
   * anyway and rely on `isNoiseSession` to hide the result (this test's
   * own former title/assertions); it now writes NOTHING at all — no log
   * is ever born for it, superseding the old "write it, then hide it"
   * shape rather than merely relying on the board-side filter.
   */
  test("a NEVER-STARTED agent_id (no prior SubagentStart, no backfill) gets nothing written at all — no log is ever born for it", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "SubagentStop",
      agent_id: "agent-1",
      cwd: "/repos/some-project",
      agent_transcript_path: fixture("below-threshold.jsonl"),
    });

    expect(response).toBeUndefined();
    expect(readSessionEvents("agent-1", home)).toHaveLength(0);
    expect(renderSessionTree(home)).not.toContain("agent-1");
  });

  test("a REAL subagent (SubagentStart fired first) still gets its session.ended + usage sample, unaffected", async () => {
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "SubagentStart",
      agent_id: "agent-1",
      cwd: "/repos/some-project",
    });

    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "SubagentStop",
      agent_id: "agent-1",
      agent_transcript_path: fixture("below-threshold.jsonl"),
    });

    const events = readSessionEvents("agent-1", home);
    expect(events.map((e) => e.type)).toEqual(["session.started", "session.ended", "usage.sampled"]);
  });

  test("a subagent backfilled by an earlier PostToolUse (real work, no explicit SubagentStart) still gets its session.ended + usage sample", async () => {
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PostToolUse",
      agent_id: "agent-1",
      cwd: "/repos/some-project",
    });

    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "SubagentStop",
      agent_id: "agent-1",
      agent_transcript_path: fixture("below-threshold.jsonl"),
    });

    const events = readSessionEvents("agent-1", home);
    expect(events.some((e) => e.type === "session.started")).toBe(true);
    expect(events.some((e) => e.type === "session.ended")).toBe(true);
  });

  test("a RESUMED subagent (SubagentStart fires again under the same agent_id, ticket 13's own revival) keeps working through a second SubagentStop", async () => {
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "SubagentStart",
      agent_id: "agent-1",
      cwd: "/repos/some-project",
    });
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "SubagentStop",
      agent_id: "agent-1",
      agent_transcript_path: fixture("below-threshold.jsonl"),
    });
    // SendMessage re-fires SubagentStart under the SAME agent_id.
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "SubagentStart",
      agent_id: "agent-1",
      cwd: "/repos/some-project",
    });
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "SubagentStop",
      agent_id: "agent-1",
      agent_transcript_path: fixture("below-threshold.jsonl"),
    });

    const events = readSessionEvents("agent-1", home);
    expect(events.filter((e) => e.type === "session.started")).toHaveLength(2);
    expect(events.filter((e) => e.type === "session.ended")).toHaveLength(2);
  });

  test("a parse error on the SubagentStop payload fails safe: no new block, no throw, exit clean", async () => {
    await expect(
      handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "SubagentStop",
        // Malformed: agent_id missing entirely — must never throw.
      } as never),
    ).resolves.toBeUndefined();
  });

  /**
   * Board seam: a log ALREADY on disk from before the
   * hook fix shipped — session.ended{subagent_stop} as its ONLY Event, no
   * usage sample at all (an absent/unreadable transcript) — is never
   * deleted (ADR 0002), but must still never show as a phantom TERMINÓ
   * card.
   */
  test("a legacy log (pre-fix shape: only session.ended{subagent_stop}, no usage sample) stays hidden from status — never deleted, never shown", () => {
    appendEvent(home, sessionEndedEvent("agent-legacy", "subagent_stop"));
    expect(renderSessionTree(home)).not.toContain("agent-legacy");
  });

  test("a legacy top-level Session that ended with no session.started AND a DIFFERENT reason is never mistaken for the phantom shape", () => {
    appendEvent(home, sessionEndedEvent("sess-legacy-real", "prompt_input_exit"));
    expect(renderSessionTree(home)).toContain("sess-legacy-real");
  });
});

describe("Claude Code PreToolUse adapter: mcp Actions (ticket 04, decision 07)", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "tenaza-claude-mcp-"));
    mkdirSync(path.join(home, "config"), { recursive: true });
    writeFileSync(
      path.join(home, "config", "policy.toml"),
      `
[[rule]]
tool = "mcp__*neon*__run_sql*"
unless = { branch_id = ["br-dev-123"] }
effect = "human"

[[rule]]
tool = "mcp__*vercel*"
effect = "flag"
`,
    );
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  test("normalizes an mcp__* tool call into { kind: mcp, tool, args } and denies it on a human-ruled match", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "mcp__neon__run_sql",
      tool_input: { branch_id: "br-prod-999", sql: "select 1" },
    });

    expect(response?.hookSpecificOutput?.permissionDecision).toBe("deny");
    const events = readSessionEvents("sess-1", home);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "action.decided",
      data: {
        action: { kind: "mcp", tool: "mcp__neon__run_sql", args: { branch_id: "br-prod-999", sql: "select 1" } },
        decision: "deny",
      },
    });
  });

  test("an ABSENT branch_id still matches — the Neon default-branch-is-prod case", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "mcp__neon__run_sql",
      tool_input: { sql: "select 1" },
    });

    expect(response?.hookSpecificOutput?.permissionDecision).toBe("deny");
  });

  test("a safe branch_id is exempted — allowed, and not even logged (no Rule matched)", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "mcp__neon__run_sql",
      tool_input: { branch_id: "br-dev-123" },
    });

    expect(response).toBeUndefined();
    expect(readSessionEvents("sess-1", home)).toHaveLength(0);
  });

  test("a flag-ruled mcp call logs action.decided but returns NO hook output at all (H2, same as a shell flag match)", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "mcp__vercel__promote_deployment",
      tool_input: { target: "production" },
    });

    expect(response).toBeUndefined();
    const events = readSessionEvents("sess-1", home);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ data: { decision: "allow" } });
  });

  test("an mcp call matching no Rule produces no response and no log entry", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "mcp__railway__status",
      tool_input: {},
    });

    expect(response).toBeUndefined();
    expect(readSessionEvents("sess-1", home)).toHaveLength(0);
  });

  test("a non-Bash, non-mcp__ tool call is still passed through untouched", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Read",
      tool_input: { file_path: "/tmp/x" },
    });

    expect(response).toBeUndefined();
    expect(readSessionEvents("sess-1", home)).toHaveLength(0);
  });

  test("an mcp call with no tool_input at all normalizes with an empty args record, never a crash", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "mcp__neon__run_sql",
      tool_input: {},
    });

    // No branch_id at all → unsafe (absent is never safe) → still denies.
    expect(response?.hookSpecificOutput?.permissionDecision).toBe("deny");
  });
});

describe("UserPromptSubmit (ticket 14): a pure activity signal, once per turn", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "tenaza-claude-promptsubmit-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  test("appends a prompt.submitted Event for session_id, and answers with nothing at all", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "UserPromptSubmit",
    });

    expect(response).toBeUndefined();
    const events = readSessionEvents("sess-1", home);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ session: "sess-1", type: "prompt.submitted", data: {} });
  });

  test("inside a subagent, logs under agent_id, never session_id", async () => {
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "UserPromptSubmit",
      agent_id: "agent-1",
    });

    expect(readSessionEvents("sess-1", home)).toHaveLength(0);
    expect(readSessionEvents("agent-1", home)).toHaveLength(1);
  });

  test("a payload missing session_id entirely never throws — degrades silently, no Event written", async () => {
    await expect(
      handleClaudeHook(home, { hook_event_name: "UserPromptSubmit" } as never),
    ).resolves.toBeUndefined();
  });
});

describe("Notification (ticket 14): Claude Code's OWN native permission/idle signal — observed only, never a decision", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "tenaza-claude-notification-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  test("permission_prompt appends a notification.observed Event with that kind, and answers with nothing at all", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "Notification",
      notification_type: "permission_prompt",
    });

    expect(response).toBeUndefined();
    const events = readSessionEvents("sess-1", home);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      session: "sess-1",
      type: "notification.observed",
      data: { kind: "permission_prompt" },
    });
  });

  test("idle_prompt appends a notification.observed Event with that kind", async () => {
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "Notification",
      notification_type: "idle_prompt",
    });

    const events = readSessionEvents("sess-1", home);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "notification.observed", data: { kind: "idle_prompt" } }),
    );
  });

  test("every OTHER notification_type (Claude Code's own full matcher table) is a silent no-op — never logged, never a crash", async () => {
    for (const notificationType of ["auth_success", "agent_completed", "agent_needs_input", "elicitation_dialog"]) {
      const response = await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "Notification",
        notification_type: notificationType,
      });
      expect(response).toBeUndefined();
    }

    expect(readSessionEvents("sess-1", home)).toHaveLength(0);
  });

  test("a MISSING notification_type is also a silent no-op", async () => {
    const response = await handleClaudeHook(home, { session_id: "sess-1", hook_event_name: "Notification" });
    expect(response).toBeUndefined();
    expect(readSessionEvents("sess-1", home)).toHaveLength(0);
  });

  test("inside a subagent, logs under agent_id, never session_id", async () => {
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "Notification",
      agent_id: "agent-1",
      notification_type: "permission_prompt",
    });

    expect(readSessionEvents("sess-1", home)).toHaveLength(0);
    expect(readSessionEvents("agent-1", home)).toHaveLength(1);
  });

  test("a payload missing session_id entirely never throws — degrades silently, no Event written", async () => {
    await expect(
      handleClaudeHook(home, { hook_event_name: "Notification", notification_type: "permission_prompt" } as never),
    ).resolves.toBeUndefined();
  });

  test("a notification_type that is not even a string (malformed payload) never throws", async () => {
    await expect(
      handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "Notification",
        notification_type: 42,
      } as never),
    ).resolves.toBeUndefined();
    expect(readSessionEvents("sess-1", home)).toHaveLength(0);
  });
});

describe("touchSession wiring (ticket 14, AC3): every ordinary call bumps the Session's own activity marker, never an Event", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "tenaza-claude-touch-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  test("an UNMATCHED PreToolUse call touches the Session, writing no Event at all", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Read",
      tool_input: { file_path: "/tmp/a" },
    });

    expect(response).toBeUndefined();
    expect(existsSync(sessionTouchedPath("sess-1", home))).toBe(true);
    expect(readSessionEvents("sess-1", home)).toHaveLength(0);
  });

  test("a MATCHED PreToolUse call touches the Session too, alongside its own action.decided Event", async () => {
    mkdirSync(path.join(home, "config"), { recursive: true });
    writeFileSync(path.join(home, "config", "policy.toml"), '[[rule]]\nmatch = "gh pr merge"\neffect = "human"\n');

    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "gh pr merge 1" },
    });

    expect(existsSync(sessionTouchedPath("sess-1", home))).toBe(true);
    expect(readSessionEvents("sess-1", home).some((e) => e.type === "action.decided")).toBe(true);
  });

  test("an ordinary PostToolUse call (below the 25th-call sample boundary) touches the Session, writing no usage.sampled Event", async () => {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PostToolUse",
      cwd: "/tmp/repo",
    });

    expect(response).toBeUndefined();
    expect(existsSync(sessionTouchedPath("sess-1", home))).toBe(true);
    // The M6 backfill's session.started is the ONLY Event — never usage.sampled this early.
    expect(readSessionEvents("sess-1", home).some((e) => e.type === "usage.sampled")).toBe(false);
  });

  test("a Stop call with no transcript writes turn.ended instead of touching the Session (ticket 05 supersedes ticket 13/14's own touch here: the Event itself is now the activity signal — see handleStop's own doc comment)", async () => {
    const response = await handleClaudeHook(home, { session_id: "sess-1", hook_event_name: "Stop" });

    expect(response).toBeUndefined();
    expect(existsSync(sessionTouchedPath("sess-1", home))).toBe(false);
    expect(readSessionEvents("sess-1", home).map((e) => e.type)).toEqual(["turn.ended"]);
  });

  test("touches are scoped per Session — a subagent's touch never lands on its parent's marker", async () => {
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PostToolUse",
      agent_id: "agent-1",
      cwd: "/tmp/repo",
    });

    expect(existsSync(sessionTouchedPath("agent-1", home))).toBe(true);
    expect(existsSync(sessionTouchedPath("sess-1", home))).toBe(false);
  });

  test("a later call moves the touch file's own mtime forward", async () => {
    await handleClaudeHook(home, { session_id: "sess-1", hook_event_name: "PostToolUse", cwd: "/tmp/repo" });
    const first = statSync(sessionTouchedPath("sess-1", home)).mtimeMs;

    await new Promise((resolve) => setTimeout(resolve, 20));
    await handleClaudeHook(home, { session_id: "sess-1", hook_event_name: "PostToolUse", cwd: "/tmp/repo" });
    const second = statSync(sessionTouchedPath("sess-1", home)).mtimeMs;

    expect(second).toBeGreaterThanOrEqual(first);
  });
});

describe("shouldNudgeCheckpoint: pure, at/past/below/never", () => {
  test.each([
    [200_000, 200_000, true],
    [200_001, 200_000, true],
    [199_999, 200_000, false],
    [undefined, 200_000, false],
  ])("shouldNudgeCheckpoint(%p, %p) -> %p", (latestSample, thresholdTokens, expected) => {
    expect(shouldNudgeCheckpoint(latestSample, thresholdTokens)).toBe(expected);
  });
});

describe("isNudgeDue: pure, immediate on a fresh crossing, then every Nth call", () => {
  test.each([
    [undefined, 5, true],
    [0, 5, false],
    [3, 5, false],
    [4, 5, true],
    [9, 5, true],
    [0, 1, true],
    [0, 0, true],
  ])("isNudgeDue(%p, %p) -> %p", (callsSinceNudge, everyCalls, expected) => {
    expect(isNudgeDue(callsSinceNudge, everyCalls)).toBe(expected);
  });
});

describe("isDispatchedRun: pure, both labels / either alone / neither", () => {
  test.each([
    [{ ticket: "RES-1", base: "main" }, true],
    [{ ticket: "RES-1" }, false],
    [{ base: "main" }, false],
    [{}, false],
    [{ project: "acme" }, false],
  ])("isDispatchedRun(%p) -> %p", (labels, expected) => {
    expect(isDispatchedRun(labels)).toBe(expected);
  });
});

describe("hasExitVerdict: pure, the four exit values only", () => {
  test.each([
    [{ verdict: "done" }, true],
    [{ verdict: "parked" }, true],
    [{ verdict: "checkpoint" }, true],
    [{ verdict: "fail-fast" }, true],
    [{ verdict: "pending" }, false],
    [{ verdict: "shipped" }, false],
    [{}, false],
  ])("hasExitVerdict(%p) -> %p", (labels, expected) => {
    expect(hasExitVerdict(labels)).toBe(expected);
  });
});

describe("PostToolUse checkpoint nudge: nag a dispatched run past the threshold, never a block", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "tenaza-claude-checkpoint-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  /** Labels through the real `tenaza label` path, so the cache is written as in production. */
  async function label(session: string, pairs: Record<string, string>, agentId?: string): Promise<void> {
    const command = `tenaza label ${Object.entries(pairs)
      .map(([key, value]) => `${key}=${value}`)
      .join(" ")}`;
    await handleClaudeHook(home, {
      session_id: session,
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command },
      agent_id: agentId,
    });
  }

  test("a dispatched Session (ticket + base labeled) whose latest sample lands past the default threshold is told to checkpoint and end the run — nothing else, never a permission decision", async () => {
    await label("sess-1", { ticket: "RES-1", base: "main" });
    for (let i = 1; i < 25; i++) {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "PostToolUse",
        transcript_path: fixture("above-threshold.jsonl"),
      });
    }

    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PostToolUse",
      transcript_path: fixture("above-threshold.jsonl"),
    });

    expect(response).toEqual({
      hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: CHECKPOINT_NUDGE },
    });
  });

  test("a later sample below the threshold stops the nudge — the latest reading counts, never the max", async () => {
    await label("sess-1", { ticket: "RES-1", base: "main" });
    for (let i = 1; i < 25; i++) {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "PostToolUse",
        transcript_path: fixture("above-threshold.jsonl"),
      });
    }
    const nudged = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PostToolUse",
      transcript_path: fixture("above-threshold.jsonl"),
    });
    expect(nudged?.hookSpecificOutput?.additionalContext).toBe(CHECKPOINT_NUDGE);
    for (let i = 26; i < 50; i++) {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "PostToolUse",
        transcript_path: fixture("below-threshold.jsonl"),
      });
    }

    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PostToolUse",
      transcript_path: fixture("below-threshold.jsonl"),
    });

    expect(response).toBeUndefined();
  });

  test("an UNLABELED Session past the threshold is never nudged — this walk's own interactive session included", async () => {
    for (let i = 1; i <= 25; i++) {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "PostToolUse",
        transcript_path: fixture("above-threshold.jsonl"),
      });
    }

    const response = await handleClaudeHook(home, { session_id: "sess-1", hook_event_name: "PostToolUse" });

    expect(response).toBeUndefined();
  });

  test("labeled with `ticket` alone (an attended current-branch build) past the threshold is never nudged — a checkpoint is dispatched-only", async () => {
    await label("sess-1", { ticket: "RES-1" });
    for (let i = 1; i <= 25; i++) {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "PostToolUse",
        transcript_path: fixture("above-threshold.jsonl"),
      });
    }

    const response = await handleClaudeHook(home, { session_id: "sess-1", hook_event_name: "PostToolUse" });

    expect(response).toBeUndefined();
  });

  test.each(["done", "parked", "checkpoint", "fail-fast"])(
    "a dispatched Session past the threshold that already announced `verdict=%s` is never nudged — its run has ended",
    async (verdict) => {
      await label("sess-1", { ticket: "RES-1", base: "main", verdict });
      for (let i = 1; i <= 25; i++) {
        await handleClaudeHook(home, {
          session_id: "sess-1",
          hook_event_name: "PostToolUse",
          transcript_path: fixture("above-threshold.jsonl"),
        });
      }

      const response = await handleClaudeHook(home, { session_id: "sess-1", hook_event_name: "PostToolUse" });

      expect(response).toBeUndefined();
    },
  );

  test("a dispatched Session sent back with `verdict=pending` after an exit verdict is nudged again past the threshold", async () => {
    await label("sess-1", { ticket: "RES-1", base: "main", verdict: "done" });
    await label("sess-1", { verdict: "pending" });
    for (let i = 1; i < 25; i++) {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "PostToolUse",
        transcript_path: fixture("above-threshold.jsonl"),
      });
    }

    const response = await handleClaudeHook(home, { session_id: "sess-1", hook_event_name: "PostToolUse", transcript_path: fixture("above-threshold.jsonl") });

    expect(response?.hookSpecificOutput?.additionalContext).toBe(CHECKPOINT_NUDGE);
  });

  test("a `verdict` outside the exit list still gets nudged — an unknown value fails toward the nudge", async () => {
    await label("sess-1", { ticket: "RES-1", base: "main", verdict: "shipped" });
    for (let i = 1; i < 25; i++) {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "PostToolUse",
        transcript_path: fixture("above-threshold.jsonl"),
      });
    }

    const response = await handleClaudeHook(home, { session_id: "sess-1", hook_event_name: "PostToolUse", transcript_path: fixture("above-threshold.jsonl") });

    expect(response?.hookSpecificOutput?.additionalContext).toBe(CHECKPOINT_NUDGE);
  });

  test("labeled with `base` alone past the threshold is never nudged — `ticket` is required too", async () => {
    await label("sess-1", { base: "main" });
    for (let i = 1; i <= 25; i++) {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "PostToolUse",
        transcript_path: fixture("above-threshold.jsonl"),
      });
    }

    const response = await handleClaudeHook(home, { session_id: "sess-1", hook_event_name: "PostToolUse" });

    expect(response).toBeUndefined();
  });

  test("below the threshold, a dispatched Session gets nothing", async () => {
    await label("sess-1", { ticket: "RES-1", base: "main" });
    for (let i = 1; i < 25; i++) {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "PostToolUse",
        transcript_path: fixture("below-threshold.jsonl"),
      });
    }

    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PostToolUse",
      transcript_path: fixture("below-threshold.jsonl"),
    });

    expect(response).toBeUndefined();
  });

  test("with no usage sample yet, a dispatched Session gets nothing", async () => {
    await label("sess-1", { ticket: "RES-1", base: "main" });
    const response = await handleClaudeHook(home, { session_id: "sess-1", hook_event_name: "PostToolUse", cwd: "/tmp/repo" });

    expect(response).toBeUndefined();
  });

  test("a sample exactly AT the threshold still nudges — never only strictly past it", async () => {
    mkdirSync(path.join(home, "config"), { recursive: true });
    writeFileSync(path.join(home, "config", "policy.toml"), "[flag]\nthreshold_tokens = 242170\n");
    await label("sess-1", { ticket: "RES-1", base: "main" });

    for (let i = 1; i < 25; i++) {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "PostToolUse",
        transcript_path: fixture("above-threshold.jsonl"),
      });
    }

    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PostToolUse",
      transcript_path: fixture("above-threshold.jsonl"),
    });

    expect(response?.hookSpecificOutput?.additionalContext).toBe(CHECKPOINT_NUDGE);
  });

  test("the nudge is scoped per Session — a sibling session's crossing never nudges this one", async () => {
    await label("sess-1", { ticket: "RES-1", base: "main" });
    await label("sess-2", { ticket: "RES-2", base: "main" });
    for (let i = 1; i <= 25; i++) {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "PostToolUse",
        transcript_path: fixture("above-threshold.jsonl"),
      });
    }

    const response = await handleClaudeHook(home, { session_id: "sess-2", hook_event_name: "PostToolUse" });

    expect(response).toBeUndefined();
  });

  test("a subagent's own crossing nudges by agent_id, independent of its parent session — each needs its own labels", async () => {
    await label("sess-1", { ticket: "RES-1", base: "main" }, "agent-1");
    for (let i = 1; i < 25; i++) {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "PostToolUse",
        agent_id: "agent-1",
        agent_transcript_path: fixture("above-threshold.jsonl"),
      });
    }

    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PostToolUse",
      agent_id: "agent-1",
      agent_transcript_path: fixture("above-threshold.jsonl"),
    });

    expect(response?.hookSpecificOutput?.additionalContext).toBe(CHECKPOINT_NUDGE);
    // The parent carries no labels of its own (a subagent's announce never
    // reaches it) and was never sampled itself — unnudged on both counts.
    const parentResponse = await handleClaudeHook(home, { session_id: "sess-1", hook_event_name: "PostToolUse", transcript_path: fixture("above-threshold.jsonl") });
    expect(parentResponse).toBeUndefined();
  });

  test("labels accumulate across separate `tenaza label` calls, same as the log they mirror", async () => {
    await label("sess-1", { project: "acme" });
    await label("sess-1", { ticket: "RES-1", base: "main" });
    for (let i = 1; i < 25; i++) {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "PostToolUse",
        transcript_path: fixture("above-threshold.jsonl"),
      });
    }

    const response = await handleClaudeHook(home, { session_id: "sess-1", hook_event_name: "PostToolUse", transcript_path: fixture("above-threshold.jsonl") });

    expect(response?.hookSpecificOutput?.additionalContext).toBe(CHECKPOINT_NUDGE);
  });
});

describe("the checkpoint nudge reads small per-session markers, never the whole log (the hot path)", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "tenaza-claude-markers-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  test("sampling writes the Session's latest reading to its own small marker file", async () => {
    for (let i = 1; i < 25; i++) {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "PostToolUse",
        transcript_path: fixture("above-threshold.jsonl"),
      });
    }

    expect(existsSync(usageSampleMarkerPath("sess-1", home))).toBe(false);

    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PostToolUse",
      transcript_path: fixture("above-threshold.jsonl"),
    });

    expect(readFileSync(usageSampleMarkerPath("sess-1", home), "utf8")).toBe("242170");
  });

  test.each(["", "  ", "\n"])(
    "an empty or blank usage marker (%p) reads as never-sampled, never a lying zero — even at a 0 threshold",
    async (blank) => {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "tenaza label ticket=RES-1 base=main" },
      });
      // A real write never leaves this file empty — this stands in for a
      // torn one. `Number("")` is `0`, a finite number: read naively, a
      // blank file would pass for a genuine zero-token sample.
      await handleClaudeHook(home, { session_id: "sess-1", hook_event_name: "PostToolUse", cwd: "/tmp/repo" });
      writeFileSync(usageSampleMarkerPath("sess-1", home), blank, "utf8");
      mkdirSync(path.join(home, "config"), { recursive: true });
      writeFileSync(path.join(home, "config", "policy.toml"), "[flag]\nthreshold_tokens = 0\n");

      const response = await handleClaudeHook(home, { session_id: "sess-1", hook_event_name: "PostToolUse" });

      expect(response).toBeUndefined();
    },
  );

  test("a `tenaza label` announce mirrors onto the Session's own small label marker, merged across calls", async () => {
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "tenaza label project=acme" },
    });
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "tenaza label ticket=RES-1 base=main" },
    });

    expect(JSON.parse(readFileSync(sessionLabelsMarkerPath("sess-1", home), "utf8"))).toEqual({
      project: "acme",
      ticket: "RES-1",
      base: "main",
    });
  });

  test("the nudge decision never grows past a fixed, tiny read — correct even when the Session's own log holds thousands of unrelated lines", async () => {
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "tenaza label ticket=RES-1 base=main" },
    });
    for (let i = 1; i < 25; i++) {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "PostToolUse",
        transcript_path: fixture("above-threshold.jsonl"),
      });
    }
    // Pad the log far past anything a real Session would ever carry — the
    // two small markers the nudge actually reads stay a few bytes
    // regardless of how long this log grows.
    for (let i = 0; i < 5000; i++) {
      appendEvent(home, promptSubmittedEvent("sess-1"));
    }

    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PostToolUse",
      transcript_path: fixture("above-threshold.jsonl"),
    });

    expect(response?.hookSpecificOutput?.additionalContext).toBe(CHECKPOINT_NUDGE);
    expect(statSync(usageSampleMarkerPath("sess-1", home)).size).toBeLessThan(16);
    expect(statSync(sessionLabelsMarkerPath("sess-1", home)).size).toBeLessThan(64);
  });
});

describe("the `.labels` marker heals from the log instead of staying missing or torn", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "tenaza-claude-heal-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  test("a Session labeled only in its log (no marker ever written) is still nudged past the threshold — the marker heals from the log", async () => {
    appendEvent(home, sessionLabeledEvent("sess-1", { ticket: "RES-1", base: "main" }));
    expect(existsSync(sessionLabelsMarkerPath("sess-1", home))).toBe(false);

    for (let i = 1; i < 25; i++) {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "PostToolUse",
        transcript_path: fixture("above-threshold.jsonl"),
      });
    }
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PostToolUse",
      transcript_path: fixture("above-threshold.jsonl"),
    });

    expect(response?.hookSpecificOutput?.additionalContext).toBe(CHECKPOINT_NUDGE);
    expect(JSON.parse(readFileSync(sessionLabelsMarkerPath("sess-1", home), "utf8"))).toEqual({
      ticket: "RES-1",
      base: "main",
    });
  });

  test("an unlabeled Session's marker heals to `{}` on its first PostToolUse call, never left missing", async () => {
    await handleClaudeHook(home, { session_id: "sess-1", hook_event_name: "PostToolUse" });

    expect(readFileSync(sessionLabelsMarkerPath("sess-1", home), "utf8")).toBe("{}");
  });

  test("a torn `.labels` marker heals from the log rather than staying broken, and a fresh label write still lands over it", async () => {
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "tenaza label ticket=RES-1 base=main" },
    });
    writeFileSync(sessionLabelsMarkerPath("sess-1", home), "{not json", "utf8");

    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "tenaza label extra=value" },
    });

    expect(JSON.parse(readFileSync(sessionLabelsMarkerPath("sess-1", home), "utf8"))).toEqual({
      ticket: "RES-1",
      base: "main",
      extra: "value",
    });
  });

  test("a torn `.labels` marker still lets the checkpoint nudge fire, healed from the log", async () => {
    appendEvent(home, sessionLabeledEvent("sess-1", { ticket: "RES-1", base: "main" }));
    writeFileSync(sessionLabelsMarkerPath("sess-1", home), "{not json", "utf8");

    for (let i = 1; i < 25; i++) {
      await handleClaudeHook(home, {
        session_id: "sess-1",
        hook_event_name: "PostToolUse",
        transcript_path: fixture("above-threshold.jsonl"),
      });
    }
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PostToolUse",
      transcript_path: fixture("above-threshold.jsonl"),
    });

    expect(response?.hookSpecificOutput?.additionalContext).toBe(CHECKPOINT_NUDGE);
  });
});

describe("PostToolUse spaces the checkpoint nudge: immediate on crossing, then every Nth call", () => {
  let home: string;
  let transcript: string;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "tenaza-claude-spacing-"));
    transcript = path.join(home, "transcript.jsonl");
    setContext(205_000);
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function setContext(tokens: number): void {
    writeFileSync(
      transcript,
      `${JSON.stringify({ type: "assistant", message: { usage: { input_tokens: tokens } } })}\n`,
    );
  }

  async function label(pairs: string): Promise<void> {
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: `tenaza label ${pairs}` },
    });
  }

  /** Within the margin every call samples, so a call right after `setContext` reads the new level. */
  async function nudged(): Promise<boolean> {
    const response = await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PostToolUse",
      transcript_path: transcript,
    });
    return response?.hookSpecificOutput?.additionalContext === CHECKPOINT_NUDGE;
  }

  async function nudgePattern(calls: number): Promise<string> {
    let out = "";
    for (let i = 0; i < calls; i++) out += (await nudged()) ? "N" : ".";
    return out;
  }

  /** The 25th call is the first sample, so calls after this are the counted ones. */
  async function crossAt25(): Promise<void> {
    for (let i = 1; i < 25; i++) await nudged();
  }

  test("the first call after crossing is nudged, then only every 5th call", async () => {
    await label("ticket=RES-1 base=main");
    await crossAt25();

    expect(await nudgePattern(12)).toBe("N....N....N.");
  });

  test("[flag] nudge_every_calls overrides the spacing", async () => {
    mkdirSync(path.join(home, "config"), { recursive: true });
    writeFileSync(path.join(home, "config", "policy.toml"), "[flag]\nnudge_every_calls = 2\n");
    await label("ticket=RES-1 base=main");
    await crossAt25();

    expect(await nudgePattern(6)).toBe("N.N.N.");
  });

  test("a run that announces verdict=checkpoint 3 calls after crossing gets exactly one nudge", async () => {
    await label("ticket=RES-1 base=main");
    await crossAt25();

    const before = await nudgePattern(3);
    await label("verdict=checkpoint");
    const after = await nudgePattern(10);

    expect(before + after).toBe("N..".concat(".".repeat(10)));
  });

  test("a reading that drops below the threshold resets the spacing, so the next crossing nudges at once", async () => {
    await label("ticket=RES-1 base=main");
    await crossAt25();
    expect(await nudgePattern(3)).toBe("N..");

    setContext(180_000);
    expect(await nudgePattern(2)).toBe("..");

    setContext(205_000);
    expect(await nudgePattern(2)).toBe("N.");
  });

  test("a run sent back with verdict=pending after an exit verdict is nudged at once, not mid-spacing", async () => {
    await label("ticket=RES-1 base=main");
    await crossAt25();
    expect(await nudgePattern(2)).toBe("N.");
    await label("verdict=done");
    await nudgePattern(1);
    await label("verdict=pending");

    expect(await nudgePattern(1)).toBe("N");
  });

  test("the spacing is per Session — a sibling's nudge never delays this one", async () => {
    await label("ticket=RES-1 base=main");
    await crossAt25();
    expect(await nudgePattern(1)).toBe("N");

    await handleClaudeHook(home, {
      session_id: "sess-2",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "tenaza label ticket=RES-2 base=main" },
    });
    for (let i = 1; i < 25; i++) {
      await handleClaudeHook(home, { session_id: "sess-2", hook_event_name: "PostToolUse", transcript_path: transcript });
    }
    const other = await handleClaudeHook(home, { session_id: "sess-2", hook_event_name: "PostToolUse", transcript_path: transcript });

    expect(other?.hookSpecificOutput?.additionalContext).toBe(CHECKPOINT_NUDGE);
  });
});

describe("PostToolUse samples every call once the latest sample is within the margin of the threshold", () => {
  let home: string;
  let transcript: string;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "tenaza-claude-margin-"));
    transcript = path.join(home, "transcript.jsonl");
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function setContext(tokens: number): void {
    writeFileSync(
      transcript,
      `${JSON.stringify({ type: "assistant", message: { usage: { input_tokens: tokens } } })}\n`,
    );
  }

  async function toolCall(): Promise<Awaited<ReturnType<typeof handleClaudeHook>>> {
    return handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PostToolUse",
      transcript_path: transcript,
    });
  }

  async function callsUpToFirstSample(tokens: number): Promise<void> {
    setContext(tokens);
    for (let i = 1; i <= 25; i++) await toolCall();
  }

  const sampleCount = () => readSessionEvents("sess-1", home).filter((e) => e.type === "usage.sampled").length;

  test("below the margin, the 26th call does not sample — the 25-call cadence holds", async () => {
    await callsUpToFirstSample(100_000);
    expect(sampleCount()).toBe(1);

    for (let i = 26; i < 50; i++) await toolCall();

    expect(sampleCount()).toBe(1);
    await toolCall();
    expect(sampleCount()).toBe(2);
  });

  test("at the margin boundary (threshold minus margin), the very next call samples", async () => {
    await callsUpToFirstSample(150_000);

    await toolCall();

    expect(sampleCount()).toBe(2);
  });

  test("within the margin, every call samples", async () => {
    await callsUpToFirstSample(180_000);

    for (let i = 0; i < 5; i++) await toolCall();

    expect(sampleCount()).toBe(6);
  });

  test("a dispatched run crossing the threshold between two 25-call samples is nudged on the first call after crossing", async () => {
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "tenaza label ticket=RES-1 base=main" },
    });
    await callsUpToFirstSample(190_000);
    for (let i = 26; i < 31; i++) expect(await toolCall()).toBeUndefined();

    setContext(205_000);
    const response = await toolCall();

    expect(response?.hookSpecificOutput?.additionalContext).toBe(CHECKPOINT_NUDGE);
  });

  test("[flag] sample_margin_tokens overrides the default margin", async () => {
    mkdirSync(path.join(home, "config"), { recursive: true });
    writeFileSync(path.join(home, "config", "policy.toml"), "[flag]\nsample_margin_tokens = 10000\n");
    await callsUpToFirstSample(180_000);

    await toolCall();
    expect(sampleCount()).toBe(1);

    setContext(195_000);
    for (let i = 27; i <= 50; i++) await toolCall();
    expect(sampleCount()).toBe(2);
    await toolCall();
    expect(sampleCount()).toBe(3);
  });
});

describe("PostToolUse samples once the transcript has grown by the growth step, whatever the call count", () => {
  let home: string;
  let transcript: string;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "tenaza-claude-growth-"));
    transcript = path.join(home, "transcript.jsonl");
    mkdirSync(path.join(home, "config"), { recursive: true });
    writeFileSync(path.join(home, "config", "policy.toml"), "[flag]\nthreshold_tokens = 60000\n");
    writeFileSync(transcript, "");
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function grow(bytes: number, tokens: number): void {
    const filler = JSON.stringify({ type: "user", message: { content: "x".repeat(bytes) } });
    const usage = JSON.stringify({ type: "assistant", message: { usage: { input_tokens: tokens } } });
    writeFileSync(transcript, `${readFileSync(transcript, "utf8")}${filler}\n${usage}\n`);
  }

  async function toolCall(): Promise<Awaited<ReturnType<typeof handleClaudeHook>>> {
    return handleClaudeHook(home, { session_id: "sess-1", hook_event_name: "PostToolUse", transcript_path: transcript });
  }

  const sampleCount = () => readSessionEvents("sess-1", home).filter((e) => e.type === "usage.sampled").length;

  test("a dispatched run that crosses the threshold in a few large calls is nudged on the call that crossed", async () => {
    await handleClaudeHook(home, {
      session_id: "sess-1",
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "tenaza label ticket=RES-1 base=main" },
    });
    grow(1_000, 25_000);
    expect((await toolCall())?.hookSpecificOutput?.additionalContext).toBeUndefined();

    grow(SAMPLE_EVERY_GROWTH_BYTES, 70_000);
    const crossed = await toolCall();

    expect(sampleCount()).toBe(1);
    expect(crossed?.hookSpecificOutput?.additionalContext).toBe(CHECKPOINT_NUDGE);
  });

  test("growth below the step does not sample before the 25th call", async () => {
    for (let i = 1; i < 25; i++) {
      grow(Math.floor(SAMPLE_EVERY_GROWTH_BYTES / 30), 5_000);
      await toolCall();
    }
    expect(sampleCount()).toBe(0);
  });

  test("the step counts from the last sample, not from the start", async () => {
    grow(SAMPLE_EVERY_GROWTH_BYTES, 5_000);
    await toolCall();
    expect(sampleCount()).toBe(1);

    grow(Math.floor(SAMPLE_EVERY_GROWTH_BYTES / 2), 6_000);
    await toolCall();
    expect(sampleCount()).toBe(1);

    grow(Math.floor(SAMPLE_EVERY_GROWTH_BYTES / 2), 7_000);
    await toolCall();
    expect(sampleCount()).toBe(2);
  });
});
