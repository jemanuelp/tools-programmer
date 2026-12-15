# Stable OpenCode backend review plan

Tracks the safe backend cutover requested in issue #107. Review this series
as a unit before integrating it into the default branch.

1. Review the read-only preflight and backup destination checks.
2. Review the SQLite backup and authenticated message history comparison.
3. Review ownership checks, terminal isolation, and recovery helpers.
4. Review the guarded cutover with simulated services and SQLite.
5. Review the public install and uninstall commands and operator instructions.

Only preview is public before the final slice. The final slice makes the
mutating commands available together. It does not install a review plugin,
change agent management, or execute a live migration.
