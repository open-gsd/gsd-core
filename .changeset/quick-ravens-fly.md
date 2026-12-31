---
type: Fixed
pr: 8163
---
**`--default` now refuses a missing or `--`-prefixed value** — `gsd-tools` used to take the word after `--default` as its value even when that word was another flag such as `--dry-run`. The flag disappeared before the command could see it, and a command that writes data could run without its safety flag. The command now stops with `Missing value for --default`, like `--pick` and `--cwd` already do. (#5933)
