---
type: Fixed
pr: 0
---
**Installed Claude agents now contain the references they name** — 18 agents loaded shared text, including the untrusted-input boundary, through `@` lines that Claude Code leaves unexpanded in agent bodies, so the text never reached them. The installer now copies it into each installed agent. (#6921)
