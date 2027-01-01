---
type: Fixed
pr: 7901
---
**The Slurm adapter stops a `submit`, `poll` or `show` call with a bad flag, and its default resume command matches your runtime** — a flag without a value, an unknown flag, a repeated flag or a stray word now stops the call before the job starts; before, the job could run with a wrong verify command or with the `/gsd:` form, which no runtime accepts. (#7892)
