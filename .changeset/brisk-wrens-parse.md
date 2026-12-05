---
type: Security
pr: 5968
---
**The secret-read guard reads more shell constructs the way the shell does** — a carriage return before `#` or as a heredoc tag, an escaped backtick in a heredoc body, a `#` inside `$((…))`, a heredoc line joined to the next by a backslash-newline, and zsh's `x (#…` and `{cat .env}` each hid a `cat .env` that bash, dash or zsh runs, and the guard allowed it. A command holding one of them is now also scanned under the shell's reading of it. The readings draw on the guard's one scan budget, so a long command they apply to is scanned more often: a heredoc commit message the guard scanned to the 1,048,576-character limit before can now be denied as too complex (measured: from about 699,000 characters for plain lines, and from about 420,000 for `{a, b}` lines that hold a backslash or end in CRLF), one holding `$'…'` from about 49,400 rather than 52,400, and a single-quoted message holding `$((…))` from about 762,600 to 932,000. (#5523)
