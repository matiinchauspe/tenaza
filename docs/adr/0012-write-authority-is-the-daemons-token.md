# Write authority belongs to the Daemon's token

Every Daemon route that changes anything (answering an Inbox item, running or dismissing one, and
focusing or archiving a Session) needs the per-launch token the Daemon writes under its state
directory. A client that is not a browser holds that authority only through a CLI verb that reads
the token itself, in its own process: `tenaza focus` does, so whoever spawns it never sees the
token. The fence guards the verb: `runsTenazaFocus` in `src/fence.ts` holds `tenaza focus` as a
`human` Action when an agent runs it through the Bash tool, beside the existing checks on the token
path and the write routes.

Rejected: letting the Glance read the token and call the routes itself. It would put the one secret
in a mod an agent can read and edit, and every client would then hold write authority rather than
asking the verb that does. The mod instead spawns the verb through `$.process.run`
(`hooks/glance.js`), which the PreToolUse hook never sees, so the Glance's own focus is not held
while an agent's is.

The fence is a guardrail against honest mistakes, not a security boundary: agents run as the
Daemon's user. A launcher in front of the verb (`timeout 5 tenaza focus`) is a known, accepted miss.
