# tools-programmer

Independent Go CLI; no inherited application conventions. Artifacts are English. Use standard `database/sql`, `flag`, and the pinned pure-Go SQLite driver. Keep local review declarations, remote observations, durable mutation intents and confirmed approvals separate. Never bypass unknown intents or substitute CI for technical review.

## Checks

Run from this root:

```sh
gofmt -w cmd internal
go test ./...
go vet ./...
go test -race ./...
CGO_ENABLED=0 go build -trimpath -o bin/tools-programmer ./cmd/tools-programmer
TOOLS_PROGRAMMER_TEST_BINARY="$PWD/bin/tools-programmer" go test ./internal/cli -run TestBinarySmokeWithFakeGitHub -count=1
```

Tests must use temporary SQLite and fake GitHub/gh; never real credentials or remote writes. Do not create commits, remotes or globally install the skill unless explicitly requested. Keep generated database/build artifacts untracked. Do not hold SQLite transactions over network I/O.

## GitHub delivery and approvals

- **CLI approvals:** All GitHub writes performed by the `tools-programmer` CLI belong exclusively to the exact-SHA approval adapter. Require a durable atomic claim before the write and verified readback afterward.
- **Branch publication:** Outside the CLI, an assistant may use `git push` to create or fast-forward one explicitly named feature or documentation branch. Require authorization for the repository, the exact destination branch, and the account or credential to use. Verify the destination, the intended commit, and the current remote ref (or its absence) before pushing; verify the resulting remote SHA afterward. Do not force-push, delete branches, or push directly to `main` or another default or protected branch. Stop on unexpected remote state or an uncertain push result.
- **PR delivery:** Outside the CLI, an assistant may use `gh` to open a PR as a draft or change an existing PR's base only with explicit authorization for the repository, the operation, the PR or branch pair, and the signed-in account. Before writing, verify the account, repository, exact head and intended base, and the proposed comparison. For a base change, verify that the proposed comparison preserves the intended review diff. Afterward, verify the PR's draft status or new base, as applicable, and confirm the head and diff match the expected comparison. Stop if the comparison differs or the write outcome is uncertain.
- **Human-only merge:** This delivery authorization does not authorize approving reviews, marking drafts ready for review, enabling auto-merge, or merging PRs. Do not use `gh` to bypass the approval adapter or the project's merge rules.

## Project skill registry

For direct issue implementation, load the existing tools-programmer skill and read native tracking context when available. The OpenCode integration owns the advisory prompt in `integrations/opencode/issue-tracking.md`; this is not a development gate. Without the plugin, report unavailable tracking rather than inventing session IDs or creating replacement state. Informational issue mentions authorize no writes.

Before any explicitly authorized commit, load the project skill and run `tools-programmer project check --project NAME` from the intended checkout, using the registered project and existing database. Require success in the same environment as the commit; check both author and committer. Stop on unbound identity, checkout mismatch or identity mismatch. Never infer expected identities, switch GitHub accounts, change Git configuration, or create replacement state to bypass a block. Commit-time author overrides or preserved authors require separate verification; the ordinary pre-commit check does not certify those flows. Direct `git commit` bypasses this advisory gate; no hooks or global enforcement are installed.

| Skill | Trigger | Path |
|---|---|---|
| tools-programmer | Issue implementation/tracking, before commits, project identity check, PR review history, record review, approval plan, approve PR | `.opencode/skills/tools-programmer/SKILL.md` |

Read the skill before recording or applying PR reviews. Its local command reference travels with it. It is registered only in this project, not installed globally.
