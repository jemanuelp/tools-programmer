# Integrate repository-wide worktree authorization with review reports
Branch: `feat/project-worktrees-reports`; baseline `f4c5ca5`; local delivery.

## Specs

- S1. “no quiero que me pida autorizacion cada vez que creo un nuevo worktree o cambio el checkout”: bind one local Git repository and check each linked worktree without further authorization.
- S2. “Adaptar la migración de #73”: preserve prior project and review report data and keep unactivated projects on their existing policy.
- S3. Check origin, author and committer from the current worktree; reject a separate clone after repository binding. Validate the migration on disposable databases before any live rollout.

## Tasks

- T1 · S1–S3 · inline · complete: integrated and verified in a disposable database; no commit or live migration performed.

## Log

- L1: “dale, vamos por esos pasos”
- Keep both existing worktrees unchanged; integrate on a new worktree based on the review-report branch.
- RED: `TestRepositoryBindingAllowsFutureWorktrees` reproduced `checkout_mismatch` for a linked worktree created after the original was removed. GREEN: it passes after v10, preserves a v9 report, and proves legacy scope is unchanged until explicit activation.
- Migration order: v8 keeps explicit roots, v9 keeps review reports, and v10 adds repository binding and audited revision. Repository scope overrides the legacy pre-commit allowlist only after activation; legacy activity discovery is unchanged.
- Rollout must identify the active database and all readers before migration. Use a closed-database backup and the same v10 build for all consumers. A default path or a copy is not evidence of the live database.
- Passed: `go vet ./...`, `go test ./...`, `go test -race ./...`, CGO-disabled build, binary smoke with fake GitHub, and `git diff --check`. A race-suite run while the embedded skill reference was being edited compared different bundle versions; repeating on unchanged bundle inputs passed.
- Independent baseline-binary verification: actual v9 CLI import and v10 migration preserved report-list bytes, project data, review history and legacy scope. Two linked worktrees passed after activation. Separate clone, invalid origin/identities and legacy authorization were rejected without changing database bytes. A repository binding A → B → A did not revive stale approval claims.
- Windows amd64 cross-build completed; runtime verification was Linux only.
