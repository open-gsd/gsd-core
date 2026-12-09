---
type: Fixed
pr: 7127
---
**Link-mode imports in the generated instruction file now resolve from the file's own directory**, so they load from the default `.claude/CLAUDE.md`. A file at the project root keeps `@.planning/...`, and `--auto` regenerates sections that still hold the earlier import (in a file with CRLF line endings only after #7040 is fixed). (#7037)
