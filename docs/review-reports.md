# Local criterion-level review reports

Import a report into the registered project's local history, then list reports
for the exact effective diff base and candidate:

```sh
tools-programmer review report import --project example --pr 42 \
  --base "$BASE" --candidate "$CANDIDATE" --issue owner/repo#73 < report.json
tools-programmer review report list --project example --pr 42 \
  --base "$BASE" --candidate "$CANDIDATE"
```

Version 1 accepts one JSON document (at most 1 MiB). Use field names exactly
as shown; duplicate fields and case variants are rejected.

```json
{
  "version": 1,
  "project": "example",
  "pr": 42,
  "issue": "owner/repo#73",
  "effective_base_sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "candidate_sha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "criteria_revision": "acceptance-criteria-v1",
  "criteria": [
    {
      "id": "C1",
      "status": "met",
      "evidence": ["test-log:review-history"],
      "checks": [{"name": "review history round trip", "outcome": "passed"}]
    }
  ]
}
```

Use a stable criteria revision identifier. Criterion IDs must be unique.
Statuses are `met`, `unmet`, `unverified`, and `not_applicable`. Check outcomes
are `passed`, `failed`, `skipped`, and `unavailable`. A `met` criterion requires
at least one evidence reference and cannot cite a nonpassing check.

The importer checks declared identity against the command arguments. It does
not inspect Git objects, prove the diff's provenance, or require the current PR
head. Imports append to history; an exact-range list returns all matches in
import order with local IDs and timestamps. Listing is read-only. On a database
from an older release, a valid import applies the additive schema migration.

Neither command calls GitHub or changes technical verdicts, approval eligibility,
or publication state. `review record` and `review list` retain their existing
behavior.
