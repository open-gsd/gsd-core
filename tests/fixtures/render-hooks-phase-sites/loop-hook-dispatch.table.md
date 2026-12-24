  | Envelope | Phase argument | Template under the comment |
  | --- | --- | --- |
  | `context` present | `context.phase` | `context present` |
  | no `context`, no `phaseDrop` | the host's `${PHASE_NUMBER}` if it binds one, else none | `context absent, host binds PHASE_NUMBER` |
  | `phaseDrop` is `UNRESOLVED`, `ARCHIVED`, `AMBIGUOUS` or `CONFIG_FAULT` | the host's `${PHASE_NUMBER}` | `context absent, host binds PHASE_NUMBER` |
  | `phaseDrop` is `ESCAPES_ROOT`, `DIR_MISMATCH`, `PHASE_DIR_ALONE` or `INVALID_TOKEN` | none | `context absent, no PHASE_NUMBER` |

  Before splicing any phase value into a command, check it in-context against
  `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`; on a miss pass none. Never substitute an empty string
