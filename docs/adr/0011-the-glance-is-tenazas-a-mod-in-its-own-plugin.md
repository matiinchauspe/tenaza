# The Glance is Tenaza's, shipped as a Claude Code mod in its own plugin

The in-session view of the Live surface is the Glance, and Tenaza owns it: a Claude Code mod
(`hooks/glance.js`, behind `/tenaza glance`) shipped in Tenaza's own plugin, reading the same Daemon
the Live surface reads. A mod docks beside the agent's transcript, which is the only place the human
already looks, and a plugin keeps the one runtime that knows Claude Code inside the Adapter
boundary (ADR 0001).

Rejected: a panel in the Orca host, which would make the view a feature of one host that Tenaza does
not control and leave every other terminal without it; and a terminal version of the Live surface,
which would be a second board to keep in step with the first and still sit outside the transcript.
The cost: the Glance exists only where Claude Code mods run, in exchange for a surface that is
Tenaza's to evolve and needs no host's cooperation.

The Glance acts through the CLI, not by reaching into the Daemon: the mod spawns `tenaza focus`
through `$.process.run`, never through the Bash tool (ADR 0012).
