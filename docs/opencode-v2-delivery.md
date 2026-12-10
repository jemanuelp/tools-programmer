# OpenCode V2 adapter delivery tracker

Tracks [#61](https://github.com/jemanuelp/tools-programmer/issues/61).
Review the adapter as a chain. Keep the tracker in draft until the reviewed
slices are integrated and the assembled candidate is verified.

## Review order

The first slice targets the tracker branch, `feat/issue-61-chain-base`.
Each later slice targets the immediately preceding slice. Branch suffixes
below follow `feat/issue-61-chain-`.

| Slice | Review scope |
| --- | --- |
| `01-transport` | Bounded client transport and pinned dependency lockfile |
| `02-native-reads` | Bounded native reads and session identity |
| `03-tracking-tools` | Native tracking tools |
| `04-advisory-hooks` | Advisory hooks and cleanup |
| `05-tracking-namespace` | Setup-owned tracking namespace |
| `06-native-runtime` | Tracking runtime wiring |
| `07-plugin-entrypoint` | Native plugin entry point |
| `08-event-decoder` | V2 event decoding |
| `09-event-stream` | Bounded event subscription |
| `10-lifecycle-attribution` | Tool, child, and question attribution |
| `11-bounded-reconnect` | Observation recovery after reconnect |
| `12-native-diagnostics` | Independent native diagnostics |
| `13-bundle-producer` | Reproducible bundle production |
| `14-binary-embedding` | Explicit V2 binary embedding |
| `15-confirmed-setup` | V2 setup and explicitly confirmed migration |
| `16-diagnostic-identity` | Bundle identity and acceptance handoff |
| `17-pinned-host-evidence` | Pinned host output and bounded lab evidence |

Local `size:exception` approval is scoped to the measured heads below.
Reassess if a head or its review diff changes.

| Slice | Head | Changed lines | Lockfile lines |
| --- | --- | ---: | ---: |
| 01 | `b129333` | 3,998 | 3,635 |
| 10 | `bf74809` | 493 | 0 |
| 11 | `03f64e3` | 404 | 0 |
| 12 | `b42ef46` | 819 | 0 |
| 13 | `2603642` | 750 | 485 |
| 15 | `531ca30` | 2,069 | 0 |

## Integration criteria

- Confirm each child diff contains only its intended slice. Review and
  verify every slice against its actual base and head before integrating it.
- Compare the assembled adapter with local delivery reference `70b51dc`.
  Account explicitly for this tracker and any later intentional corrections.
- Run the default and V2-tagged Go suites, the V2 TypeScript and JavaScript
  checks, and the tagged binary smoke test on the assembled candidate.
- Keep mock, bounded installed-host, and broader runtime evidence distinct.
  Record supported host identities, activation, and remaining limitations
  through #50/#62 before claiming full acceptance. The #60 follow-up
  commits are not part of this chain.
