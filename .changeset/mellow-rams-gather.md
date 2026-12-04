---
type: Fixed
pr: 6948
---
**`tdd.review-checkpoint` no longer fails a sealed TDD plan after a squash merge** — a squash merge made a passing TDD plan fail the review checkpoint. Now `--record` seals the evidence and `ship` commits the seal. A committed seal credits the plan after the squash when git knows its commits and the tip tree and the plan file match the record; a hash git does not know, in the seal or in a SUMMARY, fails the plan. `--record` refuses a phase directory that leaves the project. `ship` commits only when `commit_docs` resolves true for the phase and the seal is not gitignored. When that commit fails, `ship` stops before the push. A plan shows as `NotEvaluable` in two cases: a sealed plan in a shallow clone, and an unsealed plan whose SUMMARY task commits are all unreachable in a full clone. The gate outcome then becomes advisory (was pass). Details are in `docs/CLI-TOOLS.md`. (#5354)
