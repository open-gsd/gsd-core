---
type: Fixed
pr: 6986
---
**Agents no longer hang by sourcing the `gsd_run` resolver reference** — an installed agent keeps the `@…/gsd-run-resolver.md` include as a literal line, and subagents often ran `source` on it; the Markdown's code fence then started a bare `bash` that waited on stdin, so the call hung until the runtime moved it to the background, and `gsd_run` was never defined. Every include site now says to `source` the shipped `_runtime-launcher.snippet.sh` instead, the reference says never to source it and now stops before its fence if sourced anyway, and a static check fails when an include loses its guard. To keep `gsd-planner` under its 49,152-character cap with the new guard line, its init step drops five init keys it never reads (`planner_model`, `researcher_model`, `checker_model`, `research_enabled`, `phase_number`) and a stale "use `node`, not `npx`" note on a call that is now `gsd_run`. (#6905)
