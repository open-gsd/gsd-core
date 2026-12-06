---
type: Security
pr: 7073
---
**The debugger-spawn check reads a launch behind `env -`** — `env - PATH="$PATH" claude --agent gsd-debugger -p x` was allowed because the wrapper walk took env's lone `-` (GNU env: implies `-i`) as the command word and never saw `claude`; the walk now skips it for `env`, so the launch is denied like the `env -i` form, and `env - cat .env` stays denied by the secret-read scan (#6749).
