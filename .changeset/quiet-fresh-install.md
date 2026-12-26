---
type: Fixed
pr: 7498
---
**A fresh Codex, OpenCode or Kilo install no longer warns that model settings changed** — the warning now says only that a config file is newer than the installed agent files. With a model profile, a first OpenCode or Kilo install now bakes the models at once. With several runtimes, the stored `runtime` is now the first non-Claude one of the install, even when Codex is among them. (#7312)
