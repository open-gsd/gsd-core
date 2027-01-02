---
type: Fixed
pr: 7127
---
**Link-mode imports in the generated instruction file now resolve from the directory of the file** — before, the imports of the default `.claude/CLAUDE.md` loaded nothing. The imports also load when `.claude` is a symbolic link. A file at the project root keeps `@.planning/...`. So does a file whose path and real directory are both outside the project. `--auto` regenerates a link-mode section that still holds the earlier import of the same source. (#7037)
