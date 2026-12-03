# Write authority belongs to the Daemon's token

Every Daemon route that changes anything (answering an Inbox item, running or dismissing one, and
focusing or archiving a Session) needs the per-launch token the Daemon writes under its state
directory. A client that is not a browser reaches that authority through a CLI verb that reads the
token itself, in its own process. `tenaza focus` is the verb that never lets the token out:
whoever spawns it sees none. `tenaza open` and `tenaza ui` do hand it out, since they print the
signed-in URL (`?token=`) to stdout, and the plugin's `/tenaza` command shows that output verbatim.
The Glance spawns `focus` and never reads `open`'s stdout. The fence guards the focus verb: `runsTenazaFocus` in `src/fence.ts` holds `tenaza focus` as a
`human` Action when an agent runs it through the Bash tool, beside the existing checks on the token
path and the write routes.

Rejected: letting the Glance read the token and call the routes itself. That puts the one secret in
a mod an agent can read and edit, and makes every such client a holder of write authority instead of
a caller of the verb. The mod instead spawns the verb through `$.process.run`
(`hooks/glance.js`), which the PreToolUse hook never sees, so the Glance's own focus is not held
while an agent's is.

The fence is a guardrail against honest mistakes, not a security boundary: agents run as the
Daemon's user. A launcher in front of the verb (`timeout 5 tenaza focus`) is a known, accepted miss.
