---
type: Removed
pr: 7194
---
**`hostBehaviors.skipCompactAgents` has been removed** — the alias deprecated in 1.25.0 (#6973) is gone from the host-behavior vocabulary, and agent staging no longer reads it: each `artifactLayout` agents entry's own `excludeSuffixes` decides which agent variants stage. No shipped runtime descriptor set it, so install output is unchanged. A descriptor that still sets it draws the non-fatal unknown-host-behavior warning and the key is ignored, so that runtime stages the `*.compact.md` agent variants again; to migrate, add `".compact.md"` to `excludeSuffixes` on each agents entry and drop the flag. (#6997)
