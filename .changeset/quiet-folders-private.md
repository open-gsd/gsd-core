---
type: Fixed
pr: 8009
---
**GSD uses a temporary folder only when it is private to you** — context files, large command output and session pointers go into private folders. Other users cannot write to these folders. On Linux and macOS, GSD stops with an error when all users can write to the temporary folder and it has no sticky bit. Set `TMPDIR` to a folder of your own in that case. Shipped workflows use private folders or random file names (#7975).
