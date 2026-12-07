---
type: Fixed
pr: 7076
---
**The secret-read guard no longer lets `cat <exempt> <<${x #}; mv /tmp/a <exempt>; cat <exempt>` through** — the first reading's read-only verdict for a `secret_read_exempt` path was kept across the heredoc readings, so the reading that sees the `mv` never withdrew the exemption; each reading now judges the line itself. (#6560)
