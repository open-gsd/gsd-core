---
type: Fixed
pr: 0
---
**The audit trail now follows the project of the command, and `GSD_AUDIT_ARGS=1` records the arguments** — with `--cwd` or from a subfolder, the `eval`, `init`, `phases`, `planning`, `roadmap`, `validate`, `verification` and `verify` commands used the audit setting of the folder where the process started. They wrote the trail there or did not write it at all. They now use the setting and the file of the project of the command. `GSD_AUDIT_ARGS=1` had no effect on any command; it now stores the words after the subcommand as typed, a secret included. Git no longer picks up a new trail or a trail that holds arguments, GSD does not write a trail that is a symbolic link, and each record names the command. (#7891)
