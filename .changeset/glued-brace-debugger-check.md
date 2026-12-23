---
type: Fixed
pr: 7348
---
**The secret-read guard now blocks a debugger launch wrapped in a brace group with no blank** — zsh runs `{claude --agent gsd-debugger}` as a command, but the debugger-spawn check read `{claude` as one word and allowed it. It also refuses `repeat 1 {cat .env}` as a secret read now, a glued brace after zsh's `repeat COUNT`. (#6138)
