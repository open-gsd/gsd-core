---
id: 115
title: Configurable CLAUDE.md Path
group: v1.36.0 Features
---

**Purpose:** Allow projects to store their CLAUDE.md in a non-root location. The `claude_md_path` config key controls where `/gsd-profile-user` and related commands write the generated CLAUDE.md file.

**Requirements:**
- REQ-CMDPATH-01: `claude_md_path` defaults to `./.claude/CLAUDE.md` (a valid project-scoped memory location; changed from `./CLAUDE.md` in v1.5 per [#1098](https://github.com/open-gsd/gsd-core/issues/1098) so generated content does not pollute a hand-crafted repo-root `CLAUDE.md`)
- REQ-CMDPATH-02: Profile generation commands read the path from config and write to the specified location
- REQ-CMDPATH-03: Relative paths are resolved from the project root
- REQ-CMDPATH-04: `generate-claude-md` never overwrites an existing instruction file that lacks GSD section markers (a hand-crafted file) unless `--force` is passed
- REQ-CMDPATH-05: The generated file states that the text between its `GSD:` start and end marker comments is generated and gets replaced, so project text goes outside them
- REQ-CMDPATH-06: `gsd_run` accepts an `.md` file of a project with a `.planning` folder. Inside a runtime configuration folder it accepts only the instruction file. A different place needs `gsd_exec`
- REQ-CMDPATH-07: In link mode, `generate-claude-md` writes each `@` import relative to the real directory of the instruction file (a `.claude` that is a symbolic link counts as its target; on Windows, a target on another drive gets an absolute path), so it resolves from a `claude_md_path` or `--output` inside the project, while an output outside the project keeps `@.planning/...`; `--auto` regenerates a link-mode section that still holds the project-root-relative import earlier versions wrote for the same source

**Configuration:** `claude_md_path`
