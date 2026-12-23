---
type: Fixed
pr: 7340
---
**`verify plan-structure` no longer warns about a piped `git` that is only quoted text** — a search such as `rg -F 'git am' f | wc -l` raised the R4 swallowed-failure warning although no stage ran `git`. A quoted `||` ahead of a real pipe no longer hides the warning, a `git` named as another program's argument (`grep git log f`) no longer warns, and `git -C <dir>` forms now warn. A finished earlier command (`git fetch; ls | wc -l`) no longer warns either. These hold for `<automated>` commands and backticked criteria; plain criteria prose has no command word to read and can still warn. (#7113)
