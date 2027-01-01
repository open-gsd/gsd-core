---
type: Fixed
pr: 8151
---
**A line break in a project path no longer makes GSD write elsewhere** — git prints one path on a line. GSD took a cut path. It could write into another project there. GSD now reads the path whole, and also keeps a final space. With git before 2.36, GSD can stay in a linked worktree of such a checkout. (#7888)
