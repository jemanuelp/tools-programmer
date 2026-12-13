# Review confirmation: client compatibility and authority

## Start a review from chat

The host launcher (`node integrations/opencode/review-chat-launch.mjs`)
provisions a dedicated OpenCode V2 and OpenChamber pair and prints its
loopback URL. Feed trusted deployment options as JSON on stdin; no
configuration file has to be prepared. Options are `checkout` (absolute
clean candidate worktree), `project` (the registered tools-programmer
project), `repository` (`owner/repo`), and `database` and `executable`
(absolute local paths). Optionally specify `model` as `provider/model`
and a trusted `providers` object. The launcher stops both services
and removes runtime files when stopped; the explicit report database
is retained.

For authenticated built-in OpenCode Go or Zen, provide
`TOOLS_PROGRAMMER_REVIEW_OPENCODE_API_KEY` explicitly in the launcher's
environment and set the corresponding `model` (for example,
`opencode-go/deepseek-v4.1-flash`). The launcher forwards the key only as
`OPENCODE_API_KEY` to the dedicated OpenCode server. It does not pick up
an ambient `OPENCODE_API_KEY`, persist a key in config, or allow provider
overrides with the explicit key.

The launcher creates fresh HOME/XDG locations and a clean runtime
directory separate from the candidate checkout. OpenCode loads only the
trusted runtime configuration: candidate files, including its
OpenCode configuration, are only diff data. The host uses an empty MCP
inventory and a random browser/server credential, without inheriting
ambient credentials. Do not reuse this plugin on a shared OpenCode
installation. No secrets belong in plugin options or the chat.

In that chat, select `v1fintech/review`, send `Review PR #86`, then choose
reviewers in the native selector. No per-review file or command is
required. The resolver reads GitHub PR and issue metadata, checks the
configured GitHub origin, and requires one explicit same-repository
closing issue with an `Acceptance criteria` bullet list. The candidate
and base objects must exist locally; launch requires a clean checkout of
the exact candidate. Missing prerequisites never launch a reviewer.

The GitHub adapter uses only GET requests to the configured repository.
Public reads use no credential by default. When needed, give the
dedicated host a repository-scoped, read-only
`TOOLS_PROGRAMMER_REVIEW_READ_TOKEN`; never pass it to OpenChamber, the
model, a reviewer tool, or MCP. Existing ambient credentials are not
discovered or reused.

Reviewer sessions have only an exact-diff reader and a local report
submission tool, both bound to the authorized child session. There are
no shell, generic network, or delegation tools. Chat reviewers do not
run tests; missing checks must be reported as unavailable. The native
form answer is one-shot and remains usable only on this isolated host.

The diff reader returns bounded numbered pages. Each reply ends with a
receipt bound to that page and reviewer session. A reviewer must submit
the receipts for every page before reporting a verdict; missing or
truncated pages permit only unverified criteria. Receipts show coverage
of the delivered diff, not that the reviewer's conclusions are correct.

Chat allows up to five minutes after dispatch to collect selected reviewers'
reports. The host produces a readable receipt from verified local state:
completeness, freshness, received report IDs, selected reviewers whose
reports did not arrive, and required reviewers the user did not select.
While waiting, chat reads only its local report store. The exact revision
check before dispatch is unchanged, and one final lookup determines
freshness after report readback. A GitHub rate limit or other lookup
failure leaves freshness unknown without dropping local reports.
The receipt is available in the tool result even if the model's final
message fails. A repeated tool call for the same PR in the same user
turn gets the same receipt rather than opening a new selector. A new
user message can start a new review. The terminal wait and output
contract are unchanged.

If dispatch stops after a session starts, the host retains the known
reviewers and the session whose prompt acknowledgement was lost while
waiting for evidence. The receipt distinguishes dispatched reviewers
from the interrupted step and the reviewers never attempted. Repeating
the call in the same turn returns that receipt without creating sessions.
Correctable report input errors are rejected before a submission is
consumed; a write with an unknown outcome is not retried automatically.
