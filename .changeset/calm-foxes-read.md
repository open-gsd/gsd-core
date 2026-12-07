---
type: Fixed
pr: 7044
---
**code-review reads the space-separated `--files` and `--depth` forms the command documents** — `--files a.py,b.py` and `--depth deep` were dropped silently, so a narrowed review ran at the fallback scope and reported success; both spellings now yield the same flags. (#6235, #6240)
