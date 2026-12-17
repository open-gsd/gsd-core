---
type: Fixed
pr: 7244
---
**audit-uat no longer reports a deferred item as open when its status reads "resolved" with a date or commit after it** — a status like `resolved 2026-11-27 — abc1234` was compared as a whole string and the item stayed open in audit-uat and the milestone-close audit; the leading word now decides (frontmatter `gaps:` statuses and table status cells follow the same rule), so `acknowledged (tracked in #99)` also counts as acknowledged, and a deferred-items file whose only heading is a title now reports each item bullet on its own status instead of hiding later open items behind the first one. (#7046)
