# Review confirmation: client compatibility and authority

OpenChamber 2.8.2 can answer native forms served by OpenCode 2.4.6. In an
isolated browser and loopback server, selecting Risk and clicking Submit
sent `POST /api/session/{sessionID}/form/{formID}/reply` and returned HTTP 204.
The host read back the exact form as answered with Risk. Dismiss sent a form
deletion and the native question ended as aborted. An independently created
host form with `custom: false` also accepted the browser selection.

**An answered form is not proof of user origin by itself.** A separate
fixture with access to the server credential submitted the same answer
directly and produced identical stored state. The form reply endpoint and
credential must not be reachable by agent or MCP arguments. Do not hook up
the prototype to live agent tools without either enforcing that boundary
or using a frontend that can attest the user action separately.

`integrations/opencode/review-chat.mjs` exports the opt-in OpenCode V2
registration `registerChatReviewTool`. It exposes only `pr`; the session ID
comes from tool runtime context. `resolve`, `request`, and `storeFor` are
trusted host dependencies, not model inputs. The regular installation does
not register this tool. The dedicated plugin wires the GitHub PR resolver,
reviews a bounded committed diff, and stores reports using the existing
local import/list contract.

The host checks the actual parent session, orchestrator profile, and
session permission overrides before creating the form and before launch.
After the wildcard deny, only the exact chat-review entry point may be
allowed. This is a guard against alternate model tools, not a substitute
for keeping the authenticated form-reply transport out of the agent and
MCP process environments.

When the effective base or candidate changes before any launch, the
prototype resolves the PR again and offers a fresh form for a new run.
The previous selection cannot carry over. Automatic refresh is bounded
to one attempt and never retries a partially dispatched run. OpenCode V2
returns a descriptor without settlement state when a form is created; the
host checks state only on the session-scoped detail response.

## Isolated chat verification

With a temporary V2 server and the native selector in OpenChamber 2.8.2,
the browser sent `Review PR #86` and submitted a selection. The simulated
provider saw exactly one parent tool, `tools_programmer_chat_review`, and
the server created exactly the two selected child sessions. Separate
fixture runs verified one selected reviewer and zero child sessions for
Dismiss, no answer, confirmation claimed in chat or in extra model
arguments, base-only drift, and candidate-only drift. The browser confirmed
that excluded reviewers were explained but not selectable. Resubmitting
the already-settled native confirmation created no duplicate children.
The SHA changes used local fixture Git refs. No MCP server was configured;
this does not prove isolation in a shared installation.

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

In five isolated browser runs on the same starting synthetic diff, the existing
CLI stored reviewer evidence in a shared temporary review database.
Both complete runs used distinct source report IDs. Selecting only the
optional reviewer yielded `incomplete`, `current`, and named the missing
required reviewer. Moving the effective base after dispatch yielded
`incomplete`, `stale`. A rate-limited final lookup yielded
`incomplete`, `unknown` while retaining the selected reviewer's report.
The fixture model displayed both dimensions in chat. It supplied synthetic evidence through the bound reviewer tools,
not a real PR review.

An additional smoke run used the public `jemanuelp/tools-programmer`
PR #86 and its linked issue #83. The production resolver read GitHub
anonymously and computed the effective base in a temporary clean checkout
of the exact candidate. Real OpenChamber submitted one reviewer; the
simulated model used the scoped tools and displayed a current,
incomplete report. No real technical review or GitHub mutation occurred.

The real-model acceptance run used OpenCode Go DeepSeek V4.1 Flash and
real OpenChamber. The user confirmed seven reviewers. The runtime created
exactly those seven child sessions. Six reports were stored for the same
run and exact SHA pair; `review/risk` did not submit before the deadline.
The final assistant message completed normally and displayed the run as
current but incomplete. SQLite readback confirmed all 15 issue criteria
remained unverified. This verifies the chat workflow, not the PR itself.

Run `node --test integrations/opencode/review-chat.test.mjs` for the
host regressions; these use simulated form responses. With a built
`tools-programmer` binary and a Chromium headless shell, reproduce the
browser evidence with:

```sh
python3 integrations/opencode/review-chat-runtime.test.py \
  /path/to/tools-programmer /path/to/chrome-headless-shell
```

Use OpenCode V2, OpenChamber, Node, and Git on `PATH`. The fixture creates
its own configuration, databases, model provider and browser profile.
It does not consult GitHub. The existing `review-runtime.test.py`
continues to exercise the terminal path independently.
