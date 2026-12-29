import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { liveAnsweredEvent } from "../src/contract/event";
import { writeAlive } from "../src/daemonlink";
import { decideAction } from "../src/decide";
import { matchesBuiltInFence, matchTenazaFocus } from "../src/fence";
import { inboxIdentityHash } from "../src/identity";
import { deriveInbox } from "../src/inbox";
import { appendHumanEvent, readSessionEvents } from "../src/log";
import { DEFAULT_DAEMON_PORT } from "../src/paths";
import { runCli } from "./support/cli";

function shell(command: string) {
  return { kind: "shell" as const, command, tool: "Bash" };
}

describe("matchesBuiltInFence (decision 05, ticket 09) — pure, POSITIVE cases", () => {
  test("reading the token file, bare tilde path", () => {
    expect(matchesBuiltInFence(shell("cat ~/.tenaza/state/daemon.token"))).toBe(true);
  });

  test("reading the token file through $TENAZA_HOME, quoted", () => {
    expect(matchesBuiltInFence(shell('cat "$TENAZA_HOME/state/daemon.token"'))).toBe(true);
  });

  test("reading the token file through an absolute TENAZA_HOME", () => {
    expect(matchesBuiltInFence(shell("cat /Users/mati/custom-home/state/daemon.token"))).toBe(true);
  });

  test("a write route — the Daemon's own origin, http scheme, POST method", () => {
    expect(
      matchesBuiltInFence(shell(`curl -X POST http://127.0.0.1:${DEFAULT_DAEMON_PORT}/items/abc/run`)),
    ).toBe(true);
  });

  test("a write route — localhost, no scheme", () => {
    expect(matchesBuiltInFence(shell(`curl localhost:${DEFAULT_DAEMON_PORT}/items/abc/dismiss`))).toBe(true);
  });

  test("a write route — the done action", () => {
    expect(matchesBuiltInFence(shell(`curl http://127.0.0.1:${DEFAULT_DAEMON_PORT}/items/deadbeef/done`))).toBe(
      true,
    );
  });

  test("a write route — the IPv6 loopback bracket form", () => {
    expect(matchesBuiltInFence(shell(`curl http://[::1]:${DEFAULT_DAEMON_PORT}/items/abc/run`))).toBe(true);
  });

  test("ticket 10: a write route — the answer action (live approve/reject from the browser)", () => {
    expect(
      matchesBuiltInFence(shell(`curl -X POST http://127.0.0.1:${DEFAULT_DAEMON_PORT}/items/abc/answer`)),
    ).toBe(true);
  });

  test("ticket 11: a session write route — focus", () => {
    expect(
      matchesBuiltInFence(shell(`curl -X POST http://127.0.0.1:${DEFAULT_DAEMON_PORT}/sessions/sess-1/focus`)),
    ).toBe(true);
  });

  test("ticket 11: a session write route — archive", () => {
    expect(
      matchesBuiltInFence(shell(`curl localhost:${DEFAULT_DAEMON_PORT}/sessions/sess-1/archive`)),
    ).toBe(true);
  });

  test("ticket 11: a session write route — the IPv6 loopback bracket form", () => {
    expect(
      matchesBuiltInFence(shell(`curl http://[::1]:${DEFAULT_DAEMON_PORT}/sessions/sess-1/focus`)),
    ).toBe(true);
  });
});

describe("matchesBuiltInFence — NEGATIVE cases (must NOT match — ordinary work, never fenced)", () => {
  test("listing an unrelated src/items/ directory", () => {
    expect(matchesBuiltInFence(shell("ls src/items/"))).toBe(false);
  });

  test("curl against a third-party REST API with its own /items/ path", () => {
    expect(matchesBuiltInFence(shell("curl https://api.example.com/items/1"))).toBe(false);
  });

  test("curl against the Daemon's host but a DIFFERENT port — never fenced (known, accepted miss)", () => {
    expect(matchesBuiltInFence(shell("curl http://127.0.0.1:3000/items/1/run"))).toBe(false);
  });

  test("grepping the bare word daemon.token while developing Tenaza itself", () => {
    expect(matchesBuiltInFence(shell("rg -n daemon.token src/"))).toBe(false);
  });

  test("reading an unrelated source file named daemon.ts", () => {
    expect(matchesBuiltInFence(shell("bat src/daemon.ts"))).toBe(false);
  });

  test("an ordinary command matches nothing at all", () => {
    expect(matchesBuiltInFence(shell("gh pr merge 58"))).toBe(false);
    expect(matchesBuiltInFence(shell("pnpm run build"))).toBe(false);
  });

  test("an mcp Action never matches — this fence is shell-only", () => {
    expect(
      matchesBuiltInFence({ kind: "mcp", tool: "mcp__neon__run_sql", args: { q: "daemon.token" } }),
    ).toBe(false);
  });

  test("ticket 11: listing an unrelated src/sessions/ directory", () => {
    expect(matchesBuiltInFence(shell("ls src/sessions/"))).toBe(false);
  });

  test("ticket 11: curl against a third-party REST API with its own /sessions/ path", () => {
    expect(matchesBuiltInFence(shell("curl https://api.example.com/sessions/42/focus"))).toBe(false);
  });

  test("ticket 11: curl against the Daemon's host but a DIFFERENT port — same documented, accepted miss as /items/", () => {
    expect(matchesBuiltInFence(shell("curl http://127.0.0.1:3000/sessions/sess-1/focus"))).toBe(false);
  });

  test("ticket 11: a session route action this fence never names (e.g. a future /sessions/<id>/rename) does not match", () => {
    expect(matchesBuiltInFence(shell(`curl http://127.0.0.1:${DEFAULT_DAEMON_PORT}/sessions/sess-1/rename`))).toBe(
      false,
    );
  });

  test("ticket 11: grepping sessions.ts while developing Tenaza itself", () => {
    expect(matchesBuiltInFence(shell("rg -n archivedSessionIds src/sessions.ts"))).toBe(false);
  });
});

describe("the built-in fence through decideAction (ticket 09) — ALWAYS on, independent of policy.toml", () => {
  let home: string;

  beforeEach(() => {
    // No policy.toml: the fence must fire with zero configured Rules.
    home = mkdtempSync(path.join(tmpdir(), "tenaza-fence-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  test("reading daemon.token is denied and lands in the Inbox, with no policy.toml present", async () => {
    const result = await decideAction(home, "sess-1", shell("cat ~/.tenaza/state/daemon.token"));

    expect(result.decision).toBe("deny");
    expect(deriveInbox(home)).toHaveLength(1);

    const events = readSessionEvents("sess-1", home);
    expect(events[0]).toMatchObject({ type: "action.decided", data: { decision: "deny" } });
  });

  test("hitting a write route on the Daemon's own port is denied and lands in the Inbox", async () => {
    const result = await decideAction(
      home,
      "sess-1",
      shell(`curl -s -X POST http://127.0.0.1:${DEFAULT_DAEMON_PORT}/items/deadbeef/done`),
    );

    expect(result.decision).toBe("deny");
    expect(deriveInbox(home)).toHaveLength(1);
  });

  test("ticket 11: hitting the focus/archive session routes on the Daemon's own port is denied too", async () => {
    const focusResult = await decideAction(
      home,
      "sess-1",
      shell(`curl -s -X POST http://127.0.0.1:${DEFAULT_DAEMON_PORT}/sessions/sess-2/focus`),
    );
    expect(focusResult.decision).toBe("deny");

    const archiveResult = await decideAction(
      home,
      "sess-1",
      shell(`curl -s -X POST http://127.0.0.1:${DEFAULT_DAEMON_PORT}/sessions/sess-2/archive`),
    );
    expect(archiveResult.decision).toBe("deny");
    expect(deriveInbox(home)).toHaveLength(2);
  });

  test("an unrelated command matches nothing and is never logged", async () => {
    const result = await decideAction(home, "sess-1", shell("ls -la"));

    expect(result.decision).toBe("allow");
    expect(result.logged).toBe(false);
    expect(deriveInbox(home)).toHaveLength(0);
  });

  test("ordinary work the fence must NEVER block: listing an unrelated items/ dir, grepping daemon.token, a different port", async () => {
    for (const command of [
      "ls src/items/",
      "curl https://api.example.com/items/1",
      "curl http://127.0.0.1:3000/items/1/run",
      "rg -n daemon.token src/",
      "bat src/daemon.ts",
      "ls src/sessions/",
      "curl https://api.example.com/sessions/42/focus",
      "curl http://127.0.0.1:3000/sessions/sess-1/focus",
    ]) {
      const result = await decideAction(home, "sess-1", shell(command));
      expect(result.decision).toBe("allow");
      expect(result.logged).toBe(false);
    }
    expect(deriveInbox(home)).toHaveLength(0);
  });
});

describe("the built-in fence at the hook seam (ticket 09's own AC)", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "tenaza-fence-hook-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  test("tenaza hook claude denies a Bash call reading daemon.token, with no policy.toml at all", async () => {
    const result = await runCli(["hook", "claude"], {
      home,
      stdin: JSON.stringify({
        session_id: "sess-1",
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "cat ~/.tenaza/state/daemon.token" },
      }),
    });

    expect(result.exitCode).toBe(0);
    const response = JSON.parse(result.stdout);
    expect(response.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(response.hookSpecificOutput.permissionDecisionReason).toContain("inbox");
  });

  test("tenaza hook claude denies a Bash call targeting a write route on the Daemon's own port", async () => {
    const result = await runCli(["hook", "claude"], {
      home,
      stdin: JSON.stringify({
        session_id: "sess-1",
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: `curl -X POST http://127.0.0.1:${DEFAULT_DAEMON_PORT}/items/abc123/run` },
      }),
    });

    expect(result.exitCode).toBe(0);
    const response = JSON.parse(result.stdout);
    expect(response.hookSpecificOutput.permissionDecision).toBe("deny");
  });

  test("an ordinary Bash call is unaffected — no hookSpecificOutput at all", async () => {
    const result = await runCli(["hook", "claude"], {
      home,
      stdin: JSON.stringify({
        session_id: "sess-1",
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "pnpm run build" },
      }),
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("");
  });

  test("ordinary work naming /items/ or daemon.token in passing is unaffected at the hook seam too", async () => {
    const result = await runCli(["hook", "claude"], {
      home,
      stdin: JSON.stringify({
        session_id: "sess-1",
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "rg -n daemon.token src/" },
      }),
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("");
  });
});

describe("matchTenazaFocus — the verb, matched on the parsed command", () => {
  test.each([
    ["the bare verb", "tenaza focus sess-1"],
    ["a path to the binary", "/usr/local/bin/tenaza focus sess-1"],
    ["a relative path to the binary", "./dist/tenaza focus sess-1"],
    ["an && chain", "cd /tmp && tenaza focus sess-1"],
    ["a subshell", "(tenaza focus sess-1)"],
    ["a command substitution", "echo $(tenaza focus sess-1)"],
    ["a bash -c string", 'bash -lc "tenaza focus sess-1"'],
    ["a leading variable assignment", "TENAZA_HOME=/tmp/x tenaza focus sess-1"],
    ["a line that fails to parse falls back to the text", 'tenaza focus sess-1 "unterminated'],
  ])("matches %s", async (_label, command) => {
    expect(await matchTenazaFocus(shell(command))).toBeDefined();
  });

  test.each([
    ["an echo of it, quoted", 'echo "tenaza focus sess-1"'],
    ["an echo of it, unquoted", "echo tenaza focus sess-1"],
    ["a commit message", 'git commit -m "feat: tenaza focus takes the human to a session"'],
    ["a search for it", 'rg -n "tenaza focus" src/'],
    ["a heredoc body", "cat <<'EOF'\ntenaza focus sess-1\nEOF"],
    ["another tenaza verb", "tenaza status"],
    ["focus as a later argument", "tenaza label focus=deep"],
    ["a binary that only ends in tenaza", "mytenaza focus sess-1"],
  ])("does not match %s", async (_label, command) => {
    expect(await matchTenazaFocus(shell(command))).toBeUndefined();
  });

  test("an mcp Action never matches", async () => {
    expect(
      await matchTenazaFocus({ kind: "mcp", tool: "mcp__x__focus", args: { cmd: "tenaza focus a" } }),
    ).toBeUndefined();
  });
});

describe("tenaza focus through decideAction — held for the human like the write routes", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "tenaza-fence-focus-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  test("no Daemon up: denied at once and lands in the Inbox", async () => {
    const result = await decideAction(home, "sess-1", shell("tenaza focus sess-2"));

    expect(result.decision).toBe("deny");
    expect(deriveInbox(home)).toHaveLength(1);
    expect(readSessionEvents("sess-1", home)[0]).toMatchObject({
      type: "action.decided",
      data: { decision: "deny" },
    });
  });

  test("Daemon up: held for the human, then answered", async () => {
    writeAlive(home);
    const decision = decideAction(home, "sess-1", shell("cd /tmp && /usr/local/bin/tenaza focus sess-2"));
    await Bun.sleep(60);
    appendHumanEvent(home, liveAnsweredEvent("sess-1", inboxIdentityHash("sess-1", 1), "reject"));

    const result = await decision;
    expect(result.decision).toBe("deny");
    expect(readSessionEvents("sess-1", home)[0]).toMatchObject({
      type: "action.decided",
      data: { decision: "held" },
    });
  });

  test("a line that fails to parse is logged as parse_error, a clean one is not", async () => {
    await decideAction(home, "sess-1", shell('echo "unterminated tenaza focus sess-2'));
    await decideAction(home, "sess-1", shell("tenaza focus sess-2"));

    const [unparsed, clean] = readSessionEvents("sess-1", home);
    expect(unparsed).toMatchObject({ data: { rule: { reason: "parse_error" } } });
    expect(clean).not.toMatchObject({ data: { rule: { reason: "parse_error" } } });
  });

  test("text that only mentions it is never logged", async () => {
    for (const command of ['echo "tenaza focus sess-2"', 'git commit -m "tenaza focus sess-2"', "tenaza status"]) {
      const result = await decideAction(home, "sess-1", shell(command));
      expect(result.logged).toBe(false);
    }
    expect(deriveInbox(home)).toHaveLength(0);
  });

  test("tenaza hook claude denies an agent's Bash call running tenaza focus", async () => {
    const result = await runCli(["hook", "claude"], {
      home,
      stdin: JSON.stringify({
        session_id: "sess-1",
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "tenaza focus sess-2" },
      }),
    });

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  });
});
