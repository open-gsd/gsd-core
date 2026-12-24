---
type: Fixed
pr: 7442
---
**The secret-read guard reads bash 5.3 function substitutions** — `echo ${ cat .env; }` and `echo ${| cat .env; }` were allowed although bash 5.3 runs the read. They are now blocked, also inside double quotes, `$( )` and heredocs. Ordinary `${…}` expansions are not affected; a very long command holding `${ ` text can be blocked as too complex at about half its former length. (#5518)
