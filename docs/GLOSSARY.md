# Tenaza glossary

Tenaza is a decoupled agent control plane: it observes agent sessions, enforces policy on
human-reserved actions, and shows state. It never launches work.

## Observation

**Session**:
One agent context window — a main agent or a subagent — with an optional parent: the Session
that launched it. The unit Tenaza observes.
_Avoid_: Run, conversation, job

**Label**:
An opaque key=value attached to a Session by whoever announced it. Tenaza stores and shows Labels
without interpreting them — except the keys it reads: `project` groups Sessions, `ticket` plus
`base` mark a Session to nudge toward a checkpoint past its context threshold, and a `verdict` of
`done`, `parked`, `checkpoint` or `fail-fast` stops that nudge. Labels merge last-write-wins and
cannot be deleted, so any other `verdict` value restarts it.
_Avoid_: Tag, metadata, annotation

**Event**:
One line in a Session's append-only log, in the contract's envelope (`v`, `ts`, `session`, `type`,
`data`). State is always derived from Events — and a Session's Activity touch — never stored
beside them.
_Avoid_: Record, entry, message

**Activity touch**:
A per-Session marker outside the log whose timestamp records the Session's latest ordinary tool
call — the activity that writes no Event.
_Avoid_: Heartbeat, ping, touched file

**Usage sample**:
An Event carrying a Session's context size (and cost when known) at a point in time.
_Avoid_: Metric, token count

**Process liveness**:
Whether a Session's runtime process (its OS pid, captured once at `session.started` and paired
with a start marker against pid reuse) is still running — checked fresh on every read, never
stored and never run from a hook. A Session whose process is confirmed gone reads as closed, with
a reason distinct from a real `SessionEnd`, even though no such Event ever arrived. A Session with
NO pid at all — every one started before `session.started` began capturing it (ADR 0008) — has
nothing to check, so it falls back to a second, time-based rule instead (ADR 0010): silent for
more than the board's own 24h TERMINÓ window, with no pid ever captured, reads as closed too, under
its own distinct reason — never confusable with the pid-confirmed case above.
_Avoid_: Heartbeat, ping, health check

**Turn**:
One request-response cycle between the human and the agent — begins when the human submits a
prompt (`prompt.submitted`) and ends when the agent stops to hand control back (`turn.ended`, the
runtime's own `Stop`). A Session not yet ended is **working** while mid-Turn, or **waiting for the
human** between Turns — derived fresh from which of the two Events is the LATEST thing observed
for that Session, never a stored flag (ADR 0009). Distinct from an Inbox item's own "waits for the
human" (that one needs the human to approve or deny a specific Action; a Turn simply ended and
nobody has typed the next prompt yet) and from a native prompt (`permission_prompt`/`idle_prompt`,
ticket 14's own signal) — a Turn ending is read IMMEDIATELY, with none of the ~60s a native
`idle_prompt` takes to fire.
_Avoid_: Round, cycle, request

**Stalled**:
An alive Session that is not waiting for the human, with no Event for longer than the Policy's
stall threshold — silence with no cause Tenaza can name. TRABADA (the board) and "sin señal" (the
CLI tree) are its labels, not other concepts.
_Avoid_: Stuck, idle, hung

## Runtimes

**Adapter**:
The plugin that translates one agent runtime's hooks and transcripts into Events, and the only
code that knows that runtime exists.
_Avoid_: Integration, driver, connector

**Capability**:
Something an Adapter declares it can do — observe, block, measure, stop. The core degrades by
Capability, never by runtime name.
_Avoid_: Feature, support

## Policy

**Action**:
An agent's attempted operation, normalized by the Adapter into a runtime-neutral shape
(`shell`, `file.write`, `mcp`) that Rules match on.
_Avoid_: Tool call, command

**Rule**:
One entry of the Policy: a pattern and the Effect applied when an Action matches it — for a
`shell` Action, a word sequence that runs inside a command the Action actually executes (text the
command only carries, like a quoted argument or a heredoc body, never matches); for an `mcp`
Action, a tool name with optional conditions on its arguments.
_Avoid_: Guard, filter

**Effect**:
What a matching Rule does: `human` (deny, and open an Inbox item) or `flag` (allow, but record it).
_Avoid_: Verdict, outcome

**Policy**:
The user's set of Rules and thresholds — one global file for every project; a Rule for a tool a
project lacks simply never matches.
A guardrail against honest agent mistakes, not a security boundary.
_Avoid_: Config, permissions

**Flag**:
A mark on a Session or Action that crossed a threshold or matched a `flag` Rule — shown, never
enforced.
_Avoid_: Alert, warning, alarm

## The human

**Inbox item**:
An Action that matched a `human` Rule, carrying the exact command, surfaced for the human: denied
and awaiting their run when the Adapter has the `block` Capability to enforce it, or — when it
doesn't — already allowed (the call could not actually be stopped) but still recorded and shown,
never silently dropped (ADR 0001). It is born **live** when a Daemon is up — its agent holds,
waiting for the human's answer in the Live surface — and turns **pending** (denied, awaiting
their run) when the wait window lapses; one item, one id, throughout.
_Avoid_: Approval, pending, ticket

**Resolution**:
The human closing an Inbox item: `done` (they ran it, by hand or through `tenaza run`, which
executes the stored command on their request and closes the item on exit 0 — but REFUSES on an
item that already ran once, unblocked, rather than run it a second time) or `dismissed` (no
longer applies). Tenaza never runs a command on its own initiative.
_Avoid_: Approval, ack

**Live surface**:
The page the Daemon serves in the browser, where the human watches their Sessions and Inbox
change on their own, and acts on them — the whole board.
_Avoid_: Dashboard, UI, panel, board, TUI

**Glance**:
A compact view of the Live surface docked beside an agent's transcript, one line per project, for
noticing what needs the human without leaving the Session. Not bound to show what the Live surface
shows. Shipped as a mod in Tenaza's plugin (ADR 0011).
_Avoid_: Panel, sidebar, mod, widget

**Write authority**:
The power to change state through the Daemon, held by its per-launch token alone. A client that is
not a browser reaches it through a CLI verb that reads the token in its own process; `tenaza open`
and `tenaza ui` also print the signed-in URL, so the token leaves the Daemon's process there too
(ADR 0012).
_Avoid_: Permission, credential, session cookie

**Daemon**:
The Tenaza process kept running by the OS service manager: it serves the Live surface, notices
the silences no hook sees, and runs a stored command only on the human's click — never on its own.
No hook depends on it, so its absence never leaves anything unsafe (ADR 0004).
_Avoid_: Server, service, agent

## Not Tenaza's language

- **Run** — Yunque's term (one ticket executed to completion). In Tenaza, a Yunque run is a Session
  carrying Labels.
