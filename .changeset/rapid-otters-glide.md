---
type: Fixed
pr: 7267
---
**The secret-read guard now denies a `cat .env` passed to `bash -c` behind `--`, behind option words, or behind an expansion** — `bash -c -- 'cat .env'` was allowed because the guard took `--` as the script, and the same gap let the script through behind `-c -x`, `-c -e --`, `-c -o pipefail`, `+e`, a lone `+` or `-`, ksh's `-T 1`, bash's `-O extglob`, zsh's `-O`, clusters such as `-cx` and `-cs --`, fish's `--command`, and `bash "$X" 'cat .env'`, directly or through busybox, `find -exec` and `xargs`; the same gaps let a gsd-debugger CLI launch through when the shell is run directly (`sh -c -- 'claude --agent gsd-debugger …'`, also through busybox), and a launch under `find -exec` or `xargs` is not covered here. The guard now scans every word the shell may run as the `-c` script, and the stdin that dash reads as a script under `-s` (or an expansion that may hold it). A benign script stays allowed in every one of these shapes.
