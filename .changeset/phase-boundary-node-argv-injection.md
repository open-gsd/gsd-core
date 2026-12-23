---
type: Security
pr: 7273
---
**The phase-boundary hook no longer lets a tool-supplied path run as a node option, and the session-state hook no longer fails on large or slash-led file content** — with `hooks.community: true`, a path that starts with a dash, such as `--require=./.planning/x.cjs`, was passed to `node` as an argument by `gsd-phase-boundary.sh` and read as an option that could run a script. That hook now hands the path to node on stdin. `gsd-session-state.sh` hands the STATE.md head and the config `mode` to node on stdin too, so a `/`-led value is no longer rewritten to a Windows path under Git Bash and a STATE.md head above the OS argument limit no longer fails the hook with E2BIG. (#6816)
