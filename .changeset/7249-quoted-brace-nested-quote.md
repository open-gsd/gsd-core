---
type: Fixed
pr: 7313
---
**The secret-read guard now denies a read hidden behind a quote nested in a `${…}` inside double quotes** — `echo "${x#"'"}"; cat .env; : '"'` was allowed because the guard ended the outer string at the nested `"` and took the `'` after it for a string that hid `cat .env`, which every shell runs. A `${…}` inside `"…"` that holds a quote now sends the command through the bash, dash and zsh readings, which read those quotes as each shell does. The same holds for `%`, `:-`, `/` and the other operators, for a nested `'"'`, and when an inner `${y}`, an escaped `\}` or a substitution comes before the nested quote. A very long command holding this form, such as a heredoc write of about 300,000 characters of JavaScript template literals, can now be denied as `command-too-complex`. (#7249)
