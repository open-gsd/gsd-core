---
type: Fixed
pr: 0
---
**Installing a capability skill no longer writes over your own files** — on OpenCode and Kilo a linked SKILL.md or marker file let the install put third-party text into the link's target, and on any runtime with skills a capability skill named dev-preferences replaced your own dev-preferences skill. Both are now skipped. (#7472)
