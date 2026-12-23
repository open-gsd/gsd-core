---
type: Fixed
pr: 7270
---
**The planner's grep-gate comment filter now matches the file's own comment syntax** — the old `grep -v '^#' | grep -c token` advice counted `//`, ` * ` and indented `#` comments (a correct change failed its `== 0` gate) and dropped C/C++ `#include`/`#define` lines (a gate meant to prove an include gone passed while it remained). The planner now points at a per-language filter list in `planner-antipatterns.md`, never strips `#` lines in C/C++, and prefers matching the code construct.
