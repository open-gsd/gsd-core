---
type: Fixed
pr: 6952
---
**The TDD RED-commit gate now recognizes nested test paths** — `TDD GATE TRIPPED: missing RED commit` halted a Cargo task; a `test/` directory now counts, and no basename glob matches across `/` anymore, so a path such as `src/a.test.d/impl.js` or `test_utils/foo.py` no longer satisfies the gate. (#5181)
