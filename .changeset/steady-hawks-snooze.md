---
type: Fixed
pr: 8087
---
**Parallel commands keep their own results** — When two commands write large results in the same millisecond, each command reads its own file (#8028).
