---
type: Security
pr: 7055
---
**The secret-read guard denies `cat .env` on a line that starts with a heredoc delimiter inside `$( )` or `<( )`** — bash 5.2 and 5.3 end such a heredoc body at a line that merely starts with the delimiter and run the rest of that line, while the guard ended the body only at a line equal to it, so the read was taken as body text and allowed; the guard now also reads substitution bodies under that rule, and a heredoc outside a substitution is judged as before (#6584).
