---
type: Security
pr: 7062
---
**The secret-read, commit-message and workflow guards now check shell commands run through lean-ctx's `ctx_shell`, `ctx_execute` and `ctx_call`** — the guards were registered for the `Bash` tool only, so `cat .env` through another shell tool ran unchecked; their registrations (settings and plugin hooks) now name those tools and a shared mapping turns their payloads into the `Bash` shape before each guard judges them (#6982).
