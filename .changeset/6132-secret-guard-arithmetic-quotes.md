---
type: Fixed
pr: 7439
---
**The secret-read guard blocks nine more ways a shell can read `.env`** — it missed a `$( )` or backtick inside single quotes in shell arithmetic (`if((' $(cat .env) '))`), a read on the line after an unclosed `${` in `$[…]`, a read after a heredoc whose end word holds a quoted `}`, and a read piped after `"${x"+}"` in dash. Ordinary arithmetic, heredocs and `${…}` are not affected. (#6132)
