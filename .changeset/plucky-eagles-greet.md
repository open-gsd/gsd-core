---
type: Fixed
pr: 7647
---
**CodeRabbit reviewer lane now uses \--agent\ and surfaces non-zero exit codes** — replaces the removed \--prompt-only\ flag so current CodeRabbit CLIs run cleanly, and keeps findings printed before a non-zero exit while showing the exit status in the review file and result JSON. (#7644)
