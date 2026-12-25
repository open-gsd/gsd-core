---
type: Fixed
pr: 7470
---
**A phase whose verification finds gaps no longer stays marked Nyquist-compliant** — VALIDATION.md kept `nyquist_compliant: true` after a `gaps_found` verdict because it was set before the verifier ran; the verifier now sets it to `false` and the corrected file is committed. (#7233)
