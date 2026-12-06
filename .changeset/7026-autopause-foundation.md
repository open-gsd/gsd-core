---
type: Added
pr: 7035
---
**Autopause capability foundation: manifest and configuration reader** — a long unattended run had no supported way to pause, clear and resume at a context threshold, and the project-side command that types `/clear` could be set from a cloned repository's config. This adds the default-off, Claude-only `autopause` capability with its eight `autopause.*` keys, and a hook-side reader that honors the four `*_command` keys only from `~/.gsd/defaults.json` and `GSD_AUTOPAUSE_*` environment variables, never from `.planning/config.json`. The reader shares the handoff filename grammar with the session store as a registered follower. Nothing acts on the keys yet; the Stop and SessionStart hooks follow in later changes. (#7026)
