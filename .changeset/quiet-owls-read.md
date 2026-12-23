---
type: Fixed
pr: 7382
---
**Claude agents now contain the references they name** — 18 agents named shared text, including the untrusted-input boundary, on standalone `@` lines that Claude Code leaves unexpanded in agent bodies, so that text never reached them. The installer and the published plugin branch now copy it into each agent. (#6921)
