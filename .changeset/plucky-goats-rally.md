---
type: Fixed
pr: 7775
---
**CLI last-resort errors no longer print raw terminal control bytes** — when `runMain` writes a plain-text error or stack trace, C0/C1 control bytes other than newline and tab now appear as visible `\uXXXX` text, so a crafted folder name cannot colour or rewrite terminal output. The `--json-errors` envelope and exit codes are unchanged. (#7559)
