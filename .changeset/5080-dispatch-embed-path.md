---
type: Added
pr: 7169
---
**`/gsd-execute-phase` can send smaller executor prompts with `workflow.dispatch_embed: "path"`** — execute-phase's own plan dispatches list the executor's procedure files by path for it to read instead of carrying their full text, and a sequential dispatch's root-pin block carries one line in place of the full guard. GSD-managed worktree dispatch keeps the full text, and the default, `"inline"`, keeps copying both into the prompts. (#5080)
