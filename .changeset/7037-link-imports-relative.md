---
type: Fixed
pr: 7127
---
**Link-mode imports in the generated instruction file now resolve from the file's own directory** — they were written relative to the project root, so the default `.claude/CLAUDE.md` loaded nothing; they are now written from the real directory of the file, so they also load when `.claude` is a symbolic link. A file at the project root keeps `@.planning/...`, and `--auto` regenerates link-mode sections that still hold the earlier import. (#7037)
