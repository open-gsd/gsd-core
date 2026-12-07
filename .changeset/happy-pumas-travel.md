---
type: Fixed
pr: 6952
---
**The TDD RED-commit gate now recognizes nested test paths** — `TDD GATE TRIPPED: missing RED commit` halted a Cargo task whose test sat in `crates/core/tests/`; `tests/`, `__tests__/` and `test_*.py` now match at any depth. (#5181)
