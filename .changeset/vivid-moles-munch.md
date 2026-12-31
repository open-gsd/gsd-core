---
type: Changed
pr: 0
---
**`/gsd-execute-phase` keeps its values from one shell block to the next** — It could lose the count of failed waves (#6520). It could take a blocked SUMMARY of this run for an old one (#7580). A continue command could drop flags (#7603). `--tdd` and `--no-transition` now have an effect. An unknown flag now stops the command with the usage line. Limit for #6520: the run record now holds the count, but some gate blocks after a wave still make several calls in one shell block. That changes with #7881. (#7879)
