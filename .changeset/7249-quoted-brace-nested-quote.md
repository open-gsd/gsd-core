---
type: Fixed
pr: 7313
---
**The secret-read guard now denies a read hidden behind a quote nested in a `${…}` inside double quotes** — `echo "${x#"'"}"; cat .env; : '"'` was allowed because the guard ended the outer string at the nested `"` and took the `'` after it for a string that hid `cat .env`, which every shell runs. A `${…}` inside `"…"` that holds a quote now sends the command through the bash, dash and zsh readings, which read those quotes as each shell does. The same holds for `%`, `:-`, `/` and the other operators, and for a nested `'"'`. (#7249)
