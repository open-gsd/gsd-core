---
type: Fixed
pr: 7273
---
**The phase-boundary hook now fires for Windows backslash paths** — with `hooks.community: true`, writing `C:\repo\.planning\STATE.md`, `.planning\phases\01\PLAN.md` or a UNC `\\server\share\.planning\x.md` printed no "Should STATE.md be updated" reminder, because `gsd-phase-boundary.sh` only matched `.planning/` with a forward slash. The hook now matches either separator, and the reminder still shows the path with its original separators (not rewritten to forward slashes). It also stops decoding backslash escapes in the tool payload under `/bin/sh` and zsh, and no longer fails with `Argument list too long` on a path longer than the OS argument limit. (#6816)
