---
type: Fixed
pr: 8178
---

**Commit-message check finds node in a manager shim folder** — the `gsd-validate-commit.sh` hook now resolves node through `gsd-node-runner.sh --resolve-only` (the same candidate list as the other community hooks) instead of a bare `node`, so a runtime only in `~/.volta/bin` or a mise shim folder no longer disables the check when the hook's PATH is short.
