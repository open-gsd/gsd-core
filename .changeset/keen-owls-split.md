---
type: Fixed
pr: 7060
---
**The force-add guard now examines the statement after a glued shell operator** — `echo hi; git add -f x`, `true&&git add -f x` and `a|git add -f x` slipped past the agent-branch block because the tokenizer only split on whitespace. (#6242)
