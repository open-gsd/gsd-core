---
type: Fixed
pr: 7388
---
**Codex executor dispatch no longer fails on large prompts** — on Linux, a plan whose executor prompt passed 131071 bytes stopped with `E2BIG` before Codex started. The prompt now travels through a file and reaches `codex exec -` on stdin. On Linux, hosts that only take an argument now refuse an oversized prompt with a reason. (#7147)
