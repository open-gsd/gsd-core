---
type: Fixed
pr: 7016
---
**The secret-read guard scans the `$( )`, backtick, `<( )` and `>( )` commands in a `${…}` word** — `echo ${x-$(cat .env)}`, ``echo ${x-`cat .env`}`` and `echo ${x-<(cat .env)}` were allowed: the guard's plain reading took such a `${…}` as text up to its first `}`. A command holding a `${…}` whose text before that `}` holds a quote, a backslash, a backtick, a `$(`, a `<(`, a `>(` or another `${` is now also checked under the bash, zsh and dash readings, and a `hooks.secret_read_exempt` exemption no longer holds on a line whose `${…}` word holds a `$( )`, backtick, `<( )` or `>( )` command or an arithmetic `$((…))`. A command those readings now check can be denied as `command-too-complex` at a smaller size than before, and a `$( )`, backtick span, `<( )`, `>( )` or arithmetic `$((…))` in such a `${…}` word counts toward the three-level `nesting-too-deep` limit: `echo $(echo $(echo $(echo ${x:-$((1+1))})))` is now denied. (#6115)
