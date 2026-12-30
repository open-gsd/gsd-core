---
type: Security
pr: 0
---
**Capability recovery stays in the capability store of its scope** — `gsd capability` commands run a recovery step for interrupted operations. That step now removes nothing and rolls nothing back when `.gsd`, `.gsd/capabilities` or `.gsd/capabilities/.staging` is a link. A warning names the link. (#7875)
