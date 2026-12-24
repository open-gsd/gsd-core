---
type: Fixed
pr: 7426
---
**A decision ID cited in prose no longer blocks plan-phase** — a CONTEXT.md whose bullets only mention an ID such as `D-G-03` mid-sentence was reported as could-not-parse. Inside a decisions block or section, an ID now counts as an unreadable decision only when it leads a line or table cell, sits in the bold run that opens a bullet, or is in a heading line; a CONTEXT.md with neither a decisions block nor a decisions heading is unchanged. (#6993)
