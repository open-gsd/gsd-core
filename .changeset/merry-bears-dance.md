---
type: Fixed
pr: 0
---
**`gsd-tools` no longer takes `--cwd`, `--pick`, `--raw` or `-h` from after a bare `--`** — a command run through `run-with-timeout N -- <command>` whose own arguments held `-h` printed the gsd-tools usage instead of running, and a `--cwd` there moved gsd-tools' working directory. Global flags are now read only before `--`; everything after it is passed to the command unchanged. `--json-errors` and `--exit-contract` still apply wherever they appear.
