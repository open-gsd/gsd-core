---
type: Security
pr: 7066
---
**The secret-read guard scans the shell string given to `flock FILE -c` / `--command`** — `flock /tmp/x -c "cat .env"` was allowed because the guard took `-c` as the command word and never read the string flock runs with `sh -c`; each spelling (`-c`, `-nc`, `--com…--command`, attached `--command=STR` / `-cSTR`, options or `-c` before the file) is now read as `sh -c STRING`, and `flock FILE cmd` is judged as before (#6565).
