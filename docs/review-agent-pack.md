# Install and run the OpenCode review pack

The built-in `v1fintech` pack installs eight profiles in the `agents` section
of your global `opencode.json`. Installation does not run a review, use
GitHub, or open the review database.

## Preview, then install

```sh
tools-programmer agents install v1fintech --preview
tools-programmer agents install v1fintech
```

The preview reports the version, destination, and action for each profile.
The destination is `$XDG_CONFIG_HOME/opencode/opencode.json`, or
`~/.config/opencode/opencode.json` if `XDG_CONFIG_HOME` is unset. An unchanged
pack is a no-op. Check the preview before using `--replace`: that flag
explicitly replaces conflicting entries owned by the pack, not other
settings. A conflicting legacy entry, alternate global config file, invalid
config, or symlink requires manual resolution. The installer will not migrate
or overwrite those files.

The installer stages a replacement in the same directory, verifies that the
original contents still match, then renames it over the configuration. This
does not lock out unrelated editors: avoid editing the file during install.

## Run a review

Start an OpenCode server on loopback with the pack loaded. Use a clean
checkout at the candidate commit, preferably an isolated worktree. The
command refuses to launch reviewers against a different or dirty checkout
even if the selected refs still match. In this repository, run the host-side
command from an interactive terminal:

```sh
node integrations/opencode/review-command.mjs \
  --server http://127.0.0.1:4096 \
  --repo /path/to/checkout \
  --base-ref main \
  --candidate-ref feature-branch \
  --context /path/to/review-context.json
```

The context file supplies the registered project and criteria:

```json
{
  "project": "example",
  "pr": 42,
  "issue": "owner/repo#73",
  "criteria_revision": "issue-73-v1",
  "criteria": [{"id": "C1", "description": "Preserve the existing review history"}]
}
```

Use `--help` for model selection, the report database path, and the report
wait deadline. Use the same database and installed CLI in the reviewer
environment. Reviewers need native approval for shell operations, including
tests and report writes. Do not enable shell auto-approval; run untrusted
tests in an isolated environment with no real credentials.

The terminal presents three lists. Only eligible numbered selections can be
authorized. Press Enter without a selection to cancel. The command checks the
effective merge base and candidate again before each launch. Reviewers and the
consolidator persist JSON v1 reports locally. An incomplete or stale result
does not count as a current complete review and exits nonzero, even if
evidence was preserved under the original diff.

## Run the isolated verification

On a POSIX system with Python, Node.js and OpenCode installed:

```sh
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
go build -trimpath -o "$tmp/tools-programmer" ./cmd/tools-programmer
TOOLS_PROGRAMMER_REVIEW_TEST_BINARY="$tmp/tools-programmer" \
  node --test integrations/opencode/*.test.mjs
python3 -B integrations/opencode/review-runtime.test.py "$tmp/tools-programmer"
```

The runtime test installs into an isolated global configuration and uses a
real OpenCode server, child sessions, a pseudo-terminal, and temporary SQLite.
The loopback model fixture requests a shell tool that imports synthetic
evidence and verifies readback through the real CLI. The test approves only
those exact fixture commands. This exercises dispatch and persistence, not
the reasoning quality of a production model.
