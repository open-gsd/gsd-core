---
type: Fixed
pr: 7498
---
**An install keeps a copy of a broken `~/.gsd/defaults.json` before it writes a fresh one** — a file that is not a valid JSON object was not in effect, and a non-Claude install overwrote it. Its bytes are now kept as `defaults.json.bak` (`.bak.1`, …) and the install names the copy, so you can repair it and move the settings back. A file that cannot be read or copied is left as it is. (#7312)
