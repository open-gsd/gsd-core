---
type: Fixed
pr: 7099
---
**The secret-read guard scans the script a shell hides behind its `-c` options** — one shared mode-c lookup now takes the first operand after the `-c` cluster that is not an option, for every reader of it (the secret-read scan, the debugger-spawn check, the xargs sub-shell scan and the xargs-side script reads). A script behind `--` (`bash -c -- 'cat .env'`), behind option words (`bash -c -x`, `-c -e`, `-c -o pipefail`, `-c -O extglob`, `-c +e`), behind both (`-c -e --`, `-lc -x --`, `-ec -x --`), or behind a cluster with `c` in any position (`-cx`, `-cs --`) is scanned exactly like a plain `-c` script — for bash, sh, dash, zsh, ksh and the #6397 interpreters (ash, fish, csh, tcsh), through launchers (busybox, find -exec, xargs) too. A quoted `'--'` is read as the separator (the conservative direction), and a benign script keeps every one of these shapes allowed.
