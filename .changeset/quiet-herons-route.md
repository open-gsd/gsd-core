---
type: Fixed
pr: 7497
---
**`--ws <name>` now reaches every loop-hook render** — a workflow started with `--ws` rendered most loop hooks from the root config, and each shell block now reads the flag itself, so hooks that only the named workstream turns on now run and hooks that it turns off no longer run; `plan-phase --tdd` likewise turns TDD mode on in the named workstream's config, where `execute-phase` now reads it to decide which plans are TDD (#7292).
