---
type: Fixed
pr: 7234
---
**An unrecognized `--exit-contract` value is a usage error, not a crash** — `gsd-tools <command> --exit-contract=v9` (or `GSD_EXIT_CONTRACT=v3`) printed a Node stack trace. It now exits 1 with `unrecognized exit-contract version "v9" (expected 'v1' or 'v2')`, as JSON when `--json-errors` is given.
