---
type: Fixed
pr: 7640
---
**An unreadable SUMMARY file no longer counts as a finished plan** — a `*-SUMMARY.md` that cannot be read (no read permission, a dangling link, a directory of that name) counted as a completion record in `phase-plan-index`, `init execute-phase`, `verify phase-completeness`, `roadmap update-plan-progress`, progress counts and `requirements ready-ids`, and `phase complete` closed the phase. Its plan now stays incomplete everywhere: `phase complete` refuses and names the SUMMARY file and the remedy (restore read access, or remove it), and `verify phase-completeness` reports it beside the blocked plans. A readable SUMMARY with no `status` key still counts, and `status: halted` still counts. (#7520)
