---
type: Changed
pr: 0
---
**`quick-batch`, `claude-orchestration`, `refactor`, `graphify` and `check` commands now refuse flags and words they do not declare** — an undeclared flag or a stray word is a usage error instead of being ignored. `quick-batch parse-args -- --stdin` treats `--stdin` as user text and no longer reads standard input. `graphify query two words` is refused instead of searching for the first word only, so quote the term. `graphify build` refuses any word but `snapshot` instead of starting a normal build. `check verify-command-paths --dir=<value>` is an unknown flag; write `--dir <value>`. (#6089)
