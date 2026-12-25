---
type: Fixed
pr: 7489
---
**Installing a capability skill no longer writes over your own files** — on OpenCode and Kilo a linked SKILL.md or marker file let the install put third-party text into the link's target, and on any runtime with skills a capability skill named dev-preferences replaced your own dev-preferences skill. Both are now skipped, as is a capability skill whose name Windows could read as another folder's (such as one holding `:` or `~1`). A dev-preferences skill that an earlier install marked as a capability's is no longer deleted by `/gsd-surface`; you are told to check it, and regenerating your preferences removes the mark. (#7472)
