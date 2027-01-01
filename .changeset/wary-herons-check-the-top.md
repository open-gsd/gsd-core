---
type: Fixed
pr: 8151
---
**A line break in a project path no longer makes GSD write elsewhere** — git prints one path on a line. GSD took a cut path. It could write into another project there. GSD now reads the path whole, and also keeps a final space. With git before 2.36, GSD can stay in a linked worktree of such a checkout. GSD no longer uses a listed worktree folder that now holds something else, or is gone. Cleanup also keeps ignored files in every `.planning` folder. GSD no longer reads the `.planning` of another worktree through a link or a nested repository. (#7888)
