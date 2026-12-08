---
type: Fixed
pr: 7106
---
**`/gsd-surface` no longer rewrites the skill surface from an empty manifest** — `applySurface` now refuses a manifest with no skill entries before it stages, copies, prunes or writes state, and the command doc carries one runnable setup snippet that defines the manifest, layout, runtime and scope its later snippets pass. (#6689)
