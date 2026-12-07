---
type: Fixed
pr: 7100
---
**Decision coverage counts a lettered citation such as `D-08a` as a citation of `D-08`** — a plan that cited every sub-rule (`D-08a`, `D-08b`) was reported as dropping the decision, so the plan gate blocked it until a bare `D-08` was added; the plan gate, the verify gate and the post-planning gap report now share one rule (one lowercase letter at most, and not when CONTEXT.md declares `D-08a` itself). (#6700)
