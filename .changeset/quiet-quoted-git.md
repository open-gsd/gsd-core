---
type: Fixed
pr: 0
---
**`verify plan-structure` no longer warns about a piped `git` that is only quoted text** — a search such as `rg -F 'git am' f | wc -l` raised the R4 swallowed-failure warning although no stage ran `git`. (#7113)
