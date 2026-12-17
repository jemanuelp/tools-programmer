# Shared review installation
Objective: integrate review setup with tools-programmer and verify it in an isolated session.
Baseline: `d8ff180`; local preparation only. Existing review pilot and its log stay intact.

## Specs
- S1. “MCP: solicitar una revisión y consultar su estado.” Bind both operations to trusted session context; do not accept a model-supplied session ID as authority.
- S2. “Plugin de OpenCode: abrir el selector en la sesión correcta, sin reemplazar tus agentes ni herramientas.” Verify additive installation and session routing in disposable configuration.
- S3. “tools-review: arrancar automáticamente y ejecutar la revisión solo después de tu aprobación en Cloudflare Access.” Verify service startup and the approval gate separately. No activation in the habitual chat or real review is authorized for this trial.

## Tasks
- [ ] T1 (S2, inline): add idempotent opt-in plugin installation and preserve unrelated configuration; test in a disposable location.
- [x] T2 (S1–S2, inline): bind MCP request/status to trusted host context and verify the selector opens in the originating session. Independent probes and a disposable real OpenCode form test passed.
- [ ] T3 (S3, inline): integrate service provisioning and automatic startup with isolated lifecycle and approval tests; do not provision production credentials.
  - Delivery: fixed-path, opt-in Linux installer. Fresh offline Debian guest verified installation, socket readiness, identical-input reentry without restarting, refusal of a configuration conflict, and automatic startup after reboot. Host services and live staging credentials are out of scope. The signed approval gate was previously verified against the disposable fixture entrypoint; it was not exercised by the installer probe.

## Log
- Delivery branch: `feat/shared-chat-review-delivery`, base `bc54c772`. Local feature-branch chain only; no publication. Verification: Node, Go, Python fixture tests.
- Delivery request: “Prepara en un worktree nuevo desde `bc54c772` la cadena de cambios, resuelve el conflicto y crea los commits locales sin publicar nada.”
- L1: “si, quisiera integrar en la instalación de tools-programmer así

  • MCP: solicitar una revisión y consultar su estado.
  • Plugin de OpenCode: abrir el selector en la sesión correcta, sin reemplazar tus agentes ni herramientas.
  • tools-review: arrancar automáticamente y ejecutar la revisión solo después de tu aprobación en Cloudflare Access.”
- L2: Read-only mapping confirmed that plugin tools use OpenCode runtime session identity, the control socket validates only the ID shape, and ordinary sync does not provision the service. Proposed an explicit install path; production credential and rollout steps remain outside the isolated trial.
- L3: Added `integration prepare-review` for a separate private JSONC candidate. Regression test failed before implementation and passed afterward; CLI and installer packages passed. A disposable CLI probe confirmed unchanged input, retained existing plugin and MCP configuration, and output mode 0600. Plugin staging, MCP transport binding, automatic service startup, and the integrated approval trial remain open.
- L4: Wired disposable configuration to the session-bound stdio MCP process and added an explicit enable/start command for an already-provisioned system unit. The real CLI was built and exercised by nine isolated Node tests, including Unix socket routing and signed fixture approval. Full Go suite, vet, and diff checks passed. Startup used a fake supervisor in tests; no changes to live chat, service state, or credentials. Packaging/provisioning and independent verification remain open.
- L5: Independent verification passed 20 Go installer tests and 11 Node tests. In a separate disposable real OpenCode instance, the plugin adapter and MCP opened a pending form in the originating session; reading that form through a second session returned HTTP 404. No reviewer was selected or dispatched. Plugin packaging, service provisioning, and real startup verification remain open.
- L6: Embedded selector staging now supports byte-verified repeat staging and refuses modified assets. Full Go suite and vet passed; the staged plugin exercised the same real disposable OpenCode form and cross-session denial. Interactive system privileges were unavailable for a real systemd trial; the existing service remained inactive and disabled.
- Delivery slices (inline; no independent write surfaces were needed): `7466f4d` Access approval (233 lines) → `d2a4aea` coordinator and socket (313) → `4962813` separate listeners (172) → `3d3c59a` private executor (367) → `5130646` native selector and unit (311) → `7ced53b` additive plugin (322) → `122a2db` MCP and private configuration (353) → `6944085` packaging and start (238) → `c289e47` installer (347). Each slice retains its tests; none was published.
- Delivery conflict: preserved all upstream backend dispatch/help and all 53 pending review CLI additions; all other implementation files were byte-identical to the source worktree. Independent static verification found no candidate-caused defect or unresolved relative module import.
- Delivery checks: Go suite and race suite passed with process-local `umask 022`; the original `0077` storage-test failure reproduced at the upstream base. Go vet, static build, fake-GitHub binary smoke, 143 Node tests (2 opt-in skips), 3 Python installer tests, and diff checks passed. This run did not repeat the prior disposable VM or use live credentials.
