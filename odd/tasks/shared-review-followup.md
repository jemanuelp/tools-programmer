# Shared review follow-up

Baseline `a5eba29` matches the implementation tree reviewed in PR #115. Local implementation only; no publication or changes to the installed service. Runners: Go, Node, Python and an offline guest.

## Specs

- S1. “El instalador puede reportar éxito aunque OpenCode no pueda conectarse.” Give an explicitly selected unprivileged OpenCode account persistent socket-only access and verify that identity, not root.
- S2. “`prepare-review` rechaza configuraciones sin `plugins`.” Insert a missing array without rewriting unrelated JSONC; keep rejecting incompatible existing values.
- S3. “Un reinicio puede interrumpir una revisión ya aprobada sin dejar resultado.” Bound shutdown, retain uncertain dispatch status across restart, and never replay automatically.

## Tasks

- T1 · S1 · inline · RED root-only readiness; GREEN offline VM installed and reentered, then a distinct desktop UID read socket status after reboot and could not read protected files. An unrelated UID was denied.
- T2 · S2 · inline · RED missing array refused; GREEN additive JSONC tests including byte preservation, invalid type and idempotence.
- T3 · S3 · inline · RED missing shutdown lifecycle and uncertainty recovery; GREEN bounded coordinator tests, private journal recreation and partial-dispatch regression. No automatic replay. No active real-model dispatch was interrupted in the VM.

## Log

- L1: “fixea los hallazgos”
- L2: Scope is the three reviewed findings only. One local writer; the installer and shutdown share unit configuration. No commits or remote actions authorized.
- L3: Go and race suites, vet, static build, fake-GitHub binary smoke and five Python tests passed. Final Node run: 148 passes, two opt-in skips. Independent static verification identified lost uncertainty after partial dispatch; reproduced and fixed it, then reran Node. Offline guest shut down cleanly; the host unit stayed inactive and disabled.
- L4: “si, autorizo” authorized local commits on the verified PR #115 tracker base `77b52fd8`, without push or PR creation. Delivery branch: `fix/shared-review-followup`. Slice 01 (S1) `500be9d`; slice 02 (S2) `5693d45`; slice 03 (S3) contains this delivery log. The original worktree remains unchanged.
