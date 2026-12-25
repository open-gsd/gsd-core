---
type: Fixed
pr: 0
---
**A fresh Codex, OpenCode or Kilo install no longer warns that model settings changed** — the warning now says only that a config file is newer than the installed agent files. With a model profile, a first OpenCode or Kilo install now bakes the models at once. With several runtimes, the stored `runtime` is now the first non-Claude one of the install, even when Codex is among them. An install now leaves a `~/.gsd/defaults.json` that is not a valid JSON object as it is, and says so. (#7312)
