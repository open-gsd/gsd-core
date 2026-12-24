---
type: Fixed
pr: 0
---
**A Codex install into a custom config directory no longer points skills at files that are not there** — with `--config-dir` or `CODEX_HOME`, `$gsd-plan-review-convergence` and the installed command and agent copies still included files from `~/.codex/gsd-core/`. The includes now name the directory you installed to, and the installer's check for leftover Claude paths also covers skills and agents that Codex and Antigravity keep in a separate folder. Default installs are unchanged. (#6903)
