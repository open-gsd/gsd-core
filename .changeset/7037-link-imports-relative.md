---
type: Fixed
pr: 7127
---
**Link-mode imports in the generated instruction file now resolve from the file's own directory** — they were written relative to the project root, so the imports of the default `.claude/CLAUDE.md` loaded nothing; they are now written from the real directory of the file, so they also load when `.claude` is a symbolic link. A file at the project root or outside the project keeps `@.planning/...`, and `--auto` regenerates link-mode sections that still hold the earlier import of the same source. (#7037)
