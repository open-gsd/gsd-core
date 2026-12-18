---
type: Changed
pr: 7218
---
**Plan, execute and debug runs on Claude Code now say when a session advisor is in play** — an advisor set with `/advisor` is inherited by every agent a run spawns, and each advisor call re-sends that agent's full transcript, uncached, which nothing in GSD mentioned. `/gsd-plan-phase`, `/gsd-execute-phase` and `/gsd-debug` now print one line that names the advisor, states that cost and names the off switches (`/advisor off`, `CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1`). With no advisor under the `budget` or `balanced` profile, `/gsd-execute-phase` and `/gsd-debug` point to the model-profiles guidance on when one is worth enabling. `gsd-tools resolve-model` reports an active advisor as `host_modifiers.advisor`. Other runtimes print nothing, and nothing is ever set or blocked.
