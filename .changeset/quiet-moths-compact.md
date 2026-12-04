---
type: Deprecated
pr: 6973
---
**`hostBehaviors.skipCompactAgents` is deprecated** — Claude's `artifactLayout` agents entries now declare `excludeSuffixes: [".compact.md"]`, as pi's already do, so the compact-agent skip lives in one place and no shipped runtime descriptor sets the flag. A descriptor that still sets it keeps working for one release, without a warning, and the key is then removed; to migrate, add `".compact.md"` to `excludeSuffixes` on each agents entry and drop the flag. Install output is unchanged. (#6973)
