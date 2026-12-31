---
type: Changed
pr: 8085
---
**Six phase commands now refuse arguments that they do not take** — they are add, insert, edit, remove, backlog and MVP phase. An unknown flag such as `--froce` now stops with a usage line. A second word after a phase number also stops. An empty backlog description stops too, where it made an empty folder before. `/gsd:mvp-phase` refuses a started phase without `--force`. You can continue an interrupted run with `--run <id>`. `/gsd:import` and `/gsd:plan-phase` now use the existing phase folder, or make the missing one, also for a title without Latin letters. On Windows, `/gsd:import`, `/gsd:code-review` and `/gsd:update --reapply` no longer fail where they read their own results. Node no longer crashes when a `gsd-core` program reads a large input through a pipe. (#7877, #7705, #7708, #6914)
