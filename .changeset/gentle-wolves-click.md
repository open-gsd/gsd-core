---
type: Changed
pr: 0
---
**The add, insert, edit, remove, backlog and MVP phase commands read their arguments with one verb and refuse what they do not take** — an unknown flag such as `--froce`, a second word after a phase number, or an empty backlog description now stops with a usage line, where it was ignored or made an empty folder; `/gsd:mvp-phase` refuses a started phase without `--force`, and an interrupted run can be continued with `--run <id>` (#7877, #7705, #7708, #6914).
