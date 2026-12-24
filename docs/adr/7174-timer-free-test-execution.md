# ADR-7174: Timer-free test execution — prevent hangs by construction, name them with an in-flight ledger

- **Status:** Proposed — design lock for epic [#7174](https://github.com/open-gsd/gsd-core/issues/7174). Ratified to `Accepted` when the epic's *Done when* list holds.
- **Date:** 2026-12-11
- **Issue:** [#7174](https://github.com/open-gsd/gsd-core/issues/7174)
- **Supersedes:** no ADR. When ratified, it replaces the "hang backstop" rule in `TESTING-STANDARDS.md`, `DEFECT.UNBOUNDED-SUBPROCESS` as it applies to tests, the lint rules `local/no-unbounded-spawn` and `local/spawn-timeout-below-backstop`, and epic #7152 (closed as superseded).
- **Owner rulings (2026-12-11):**
  - Adopt the design.
  - No repo-defined bound anywhere in the test path, including the test jobs' `timeout-minutes`.
  - Scope is tests and the runner only.
## Context

The test suite stacks three wall-clock layers, and each one has turned a slow but healthy run into a red build:

| Layer | Where | Value | Recorded false failures |
|---|---|---|---|
| Per-spawn timeout | `tests/helpers/process-seam.cjs` `DEFAULT_TIMEOUT_MS`, plus constants in `tests/helpers/timeouts.cjs` | 60000 ms default; #7152 measured 1219 sites below it in 337 files | #7148 (8240 ms vs 8000 ms), #7158, #7167 (30 s), #7170 (15 s), #7171 (120 s) |
| Per-chunk kill | `scripts/run-tests.cjs` (600000 ms ceiling, `CHUNK_WORKING_BUDGET_MS` 400000) | 600 s | Windows shards 2/3 chunk 4/6 and 3/3 chunk 6/8, killed at ~600 s with zero failing tests (comments at `scripts/run-tests.cjs:604-647`) |
| Job cap | `.github/workflows/test.yml` `timeout-minutes` | 45 min (conformance lane) | #5029 (shard runs 30–37 min against 45 min) |

The timers exist for one stated reason, quoted from `CONTEXT.md` (Review Lane module): "a frozen synchronous spawn cannot be interrupted and hangs a whole CI chunk to its kill". They answer two needs: **a hang must not run forever**, and **a hang must say which child hung**.

A clock cannot tell a hung child from a slow one. #7171 shows this directly: on one Windows runner, during a four-minute stall, a Kimi install was killed at 120179 ms, and the next install (a different runtime) took 98923 ms and passed. Every bound so far has been a guess at runner speed, and each guess has been wrong on some runner. Around every guess the repo has built machinery to manage it: timing tables, Windows cost multipliers, chunk isolation, `TIMEOUT_EVIDENCE`, budget tests and baseline ratchets.

## Decision

No test-side wall clock decides whether a child or a test has failed. A test fails because of what its code did, never because a timer fired. The two needs are met as follows.

### 1. Prevent hangs by construction

A child spawned by a test can block on only a few things, and the seam removes each one, so a test spawn has nothing to wait for:

| Blocks on | Removed by (all in the seam, the only spawn path tests may use) |
|---|---|
| stdin | Already true: with no `input`, `spawnSync`'s pipe stdin closes at once (`process-seam.cjs:434-437`). The async path stops holding stdin open (`holdStdin`); the tests that need held stdin get a dedicated fixture that writes and then ends it. |
| A prompt (git credentials, npm confirm, SSH, an update notifier) | Non-interactive environment defaults that a caller's `env` can override: `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, `GIT_SSH_COMMAND='ssh -o BatchMode=yes'`, `npm_config_yes=true`, `NO_UPDATE_NOTIFIER=1`, `npm_config_update_notifier=false`. `runGit` also adds `-c credential.interactive=false`. `CI` is not a default: it is a mode switch that tests clear on purpose to mean "off CI" (`tests/bash-probe.test.cjs`), and the variables above already keep a child from prompting. |
| The network | Tests run offline: `HTTP_PROXY`/`HTTPS_PROXY` point at a closed local port, `NO_PROXY` exempts loopback and `npm_config_offline=true`, so a git, npm or curl network call fails at once with a connection error instead of waiting. A Node child's own `http`/`fetch` does not read these variables: the seam does not set `NODE_USE_ENV_PROXY`, because together with a proxy URL it makes Node load `os` at startup, before a test child can spoof `process.platform`, which leaves `os.tmpdir()`, `os.EOL` and `os.devNull` on their POSIX values (#7184). A test whose Node child could reach the network stubs it or supplies its own local server. |
| Its own output pipe filling up | Unchanged: `maxBuffer` yields `BUFFER_OVERFLOW`. That is a size limit, not a clock. |

The repo already handles product-code subprocesses this way (CLAUDE.md "Subprocesses": close stdin, `GIT_TERMINAL_PROMPT=0`, private index). This decision applies the same rule to the test seam and removes its timer.

### 2. Name a hang by evidence: the in-flight ledger

The ledger is a directory, named by `GSD_SEAM_INFLIGHT_DIR`. Before each seam spawn, the seam writes one marker file there: test file, command, argv head, cwd and start time, keyed by the test process's pid and a per-process counter. When the child has exited, the seam deletes the marker. When the variable is unset (local runs), nothing is written. The size stays constant: at any moment the directory holds only what is running. A hang inside test code that spawns nothing is already named at file level: since #3889 `scripts/run-tests.cjs` runs an ndjson companion reporter per chunk, and `analyzeChunkEvents` reports each file with a `test:dequeue` but no `test:pass`/`test:fail`. The runner reports that analysis and the remaining spawn markers together whenever a chunk ends without finishing, not only when a timer kills it.

A marker that is still present is a hang, wherever the run stops: a cancelled job, a developer's Ctrl-C or a bench container stop. The time in a marker is evidence only; nothing reads it to make a decision. A final CI step that runs even after cancellation prints every marker left. The failure then reads "`node bin/install.js --kimi …` (tests/install-minimal-hooks.test.cjs) never exited", not "killed at 120 s". The existing `GSD_SEAM_SPAWN_LOG_FILE` stall records (#5473) stay as they are.

### 3. No repo-defined bound anywhere in the test path

Neither the tests, the runner nor the CI test jobs set a bound. A run that really is hung ends only when its runner does: GitHub's platform maximum for a hosted job, someone cancelling the run, or the person running it locally. With prevention in place, only a real bug (a deadlock, an infinite loop) gets there, and the ledger names it. Nothing is sized, measured or ratcheted against a clock.

- `scripts/run-tests.cjs` drops its 600 s chunk kill. Chunks remain only for parallelism, so the timing tables, the Windows multiplier and isolation are kept only as far as they improve balance. None of them protects against a kill any more.
- The test jobs in `.github/workflows/test.yml` drop `timeout-minutes`. `tests/ci-test-job-timeout-budget.test.cjs` and the `LANE_COSTS` entries go away. *Confirm on the PR that removes them:* which jobs are test jobs, and which non-test jobs (bot workflows, gates) keep their own caps, since those are outside this decision.

### 4. Enforcement

- A new ESLint rule, `local/no-test-spawn-timer`, replaces `no-unbounded-spawn` and `spawn-timeout-below-backstop`. In `tests/**`, a spawn call may not carry `timeout`, `timeoutMs` or `killSignal`, and a test helper may not kill a child from a `setTimeout`. Raw `child_process` imports in tests are an error: the seam is the only spawn path. Existing sites go into a ratchet baseline that a codemod drives to zero.
- `requireExited` stays. With no timer, a non-exited outcome can only be `KILLED` (an outside signal), `SPAWN_FAILED` or `BUFFER_OVERFLOW`, and each still names itself.
- Removed: `DEFAULT_TIMEOUT_MS`, `resolveTimeoutMs`, `OUTCOME.TIMED_OUT`, the spawn constants in `tests/helpers/timeouts.cjs`, `TIMEOUT_EVIDENCE` with `tests/timeout-evidence.test.cjs`, and both lint baselines.
- Tests whose subject is a product timer (for example a hook's stdin timer) control time with `node:test` `mock.timers`, as `CLAUDE.md` already requires. They never wait in real time.

## Consequences

- **Gained:** no false kills on slow runners. The machinery that kept runs under a clock goes away. A hang reports which child and which test.
- **Cost:** a genuine hang now holds its CI lane until someone cancels the run or the platform ends the job, instead of failing at 60 s. That costs runner minutes and queue time on the rare real bug. Prevention exists to keep it rare, the ledger keeps it diagnosable, and the open-record step tells whoever cancels the run which child hung.
- **Risk:** the default environment changes what some children see (offline, no prompts). A test that relied on network access or interactive behaviour shows up as a failure in the migration PR, which is where it should show up.

## Migration

1. Seam and runner: in-flight spawn markers (`GSD_SEAM_INFLIGHT_DIR`, created per run by `scripts/run-tests.cjs` and listed beside the #3889 in-flight-file analysis) and the non-interactive, offline environment defaults, with the timer still in place. This starts collecting evidence. The environment defaults are the only behaviour change.
2. A CI step that prints every marker left after any outcome, including cancellation. *To verify on that PR: an `if: always()` step still runs after a manual cancel, or it needs `if: cancelled()`.*
3. Remove the seam default timer and `TIMED_OUT`, and add `local/no-test-spawn-timer` with its baseline.
4. Codemod the baseline to zero in slices (#7152's plan, retargeted from "at most the backstop" to "none"). #7170 already lands in that form.
5. Remove the 600 s chunk kill, the budget tests, `LANE_COSTS`, and `timeout-minutes` on the test jobs.
6. Docs: `CONTEXT.md` (`DEFECT.UNBOUNDED-SUBPROCESS`, the lint-rule entries), `TESTING-STANDARDS.md`, `CONTRIBUTING.md`.

## Out of scope unless the owner extends it

- **Product-code subprocesses** (installer git and npm, review lanes, hook stdin timers). They already follow the prevention rule, and some still carry a bound.
- **The owner's local harness:** the timeout guard hook and `gsd-test`'s own bounds.
