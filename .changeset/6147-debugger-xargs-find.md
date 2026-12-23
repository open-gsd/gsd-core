---
type: Fixed
pr: 7377
---
**A `gsd-debugger` launch behind `xargs` or `find -exec` is now blocked** — the check read only the outer command, so `echo x | xargs claude --agent gsd-debugger -p x` and `find . -exec claude --agent gsd-debugger -p x \;` went through. (#6147)
