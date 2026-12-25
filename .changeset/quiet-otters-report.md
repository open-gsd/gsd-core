---
type: Fixed
pr: 7507
---
**An inline `execute-phase` run (`--interactive`, or Copilot) no longer goes on to verification while plans of the phase are left** — plans that were not ready at the start, that you skipped, or that a stop left behind were passed over silently; the run now names each with its reason, ends with `Execution Stopped` and leaves the phase open, and the workflows that start `execute-phase` stop there too. (#7387)
