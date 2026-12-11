# Stall-based liveness for the unit-test harness, in place of a fixed per-chunk budget

Date: 2026-12-07. Evidence: PR #7072 (figures below are as supplied in the research request; the run logs were not re-read for this note).

## Question

`scripts/run-tests.cjs` kills a chunk once 600000 ms of wall clock have elapsed. On PR #7072, shard 3/3 chunk 8/10 (the same 55 files) was killed at 600076 ms. The same chunk completed in 409517 ms (run 47769596347) and 404616 ms (run 47849519040) on passing runs of `next`. Runner speed varies, so a fixed total-elapsed budget produces false failures. How should the suite decide that a chunk is dead without a fixed "finish by X" budget?

Labels used below: **[fact]** read from a cited source; **[inference]** the author's reasoning from facts; **[unverified]** needs a check before it is relied on.

## 1. What exists today

### 1.1 The kill path [fact]

- `chunkTimeoutMs = positiveNumberEnv(process.env.RUN_TESTS_CHUNK_TIMEOUT_MS, 600000)` at `scripts/run-tests.cjs:2244`.
- `runChunk` (`scripts/run-tests.cjs:1606-1662`) arms one `setTimeout` at `:1642-1660`. On fire it sets `timedOut`, arms a 30000 ms kill-grace timer (`DEFAULT_CHUNK_KILL_GRACE_MS`, `:1531`), calls `killChunkTree` (`:1552`, `taskkill /T /F` on win32, SIGTERM elsewhere), and calls `onTimeout` (the diagnostic). The child is spawned with `stdio: 'inherit'` (`:1618`), so the parent never sees test output.
- The message "exceeded the per-chunk timeout of <N>ms and was killed" is at `scripts/run-tests.cjs:2356-2364`. It also prints "table last regenerated 2026-08-07" as a hard-coded string (`:2363`).
- After a timeout the runner aborts the remaining chunks (`:2478-2501`) so the job is not canceled with the diagnostic buried.
- Chunks run sequentially (`for` loop at `:2287`). Inside a chunk, `node --test --test-force-exit --test-concurrency=N` runs files in parallel; N is 4 on Linux/macOS and 2 on win32 (`:1966-1969`).

### 1.2 The in-flight tracker is already a liveness record [fact]

- `scripts/lib/ndjson-reporter.cjs:70-138` is a second `--test-reporter` that does `fs.appendFileSync` of one JSON line per event to `GSD_RUN_TESTS_EVENTS_FILE`. Each line carries `ts: Date.now()`. It records `test:enqueue`, `test:dequeue`, `test:start`, `test:pass`, `test:fail` (`:91-97`), and per-file `test:summary` (`:119-131`). It does not record `test:stdout`, `test:stderr`, `test:diagnostic`, `test:log` or `test:complete`.
- `analyzeChunkEvents` (`scripts/run-tests.cjs:1228-1294`) replays the file: `test:dequeue`/`test:start` marks a file in flight, `test:pass`/`test:fail` clears it. It returns `staleMs = Date.now() - lastTs`. The kill message already reads that value: "small = output kept flowing until the kill = slow; large = it stopped early = hang" (`:2316-2320`).
- Writes use `appendFileSync` because a hard kill cannot flush a buffered stream (`ndjson-reporter.cjs:16-33`).

So the stall signal is already computed. It is only read after the wall-clock kill, as a diagnostic.

### 1.3 Node's event model [fact, external]

Source: https://nodejs.org/api/test.html (event list and lifecycle section), https://nodejs.org/api/cli.html.

- `test:dequeue`: "Emitted when a test is dequeued, right before it is executed. This event is not guaranteed to be emitted in the same order as the tests are defined." `test:enqueue`: "Emitted when a test is enqueued for execution."
- `test:start` "marks when a test begins reporting its own and its subtests' status, not when its body begins executing; that moment is `test:dequeue`" (Event lifecycle).
- Declaration-ordered events (`test:pass`, `test:fail`, `test:diagnostic`) are "buffered so that events are emitted in the same order as the tests are defined". Their execution-ordered twins are "emitted immediately, when the work actually happens". The docs name `test:complete` as the execution-ordered twin of `test:pass`/`test:fail` ("not emitted in the same order as the tests are defined").
- `test:stdout` / `test:stderr`: "Emitted when a running test writes to stdout/stderr. This event is only emitted if `--test` flag is passed. This event is not guaranteed to be emitted in the same order..."
- `test:summary`: emitted per file under process isolation, plus a final cumulative one.
- "File scoped and global events are always emitted immediately, in execution order."
- `--test-timeout`: "A number of milliseconds the test execution will fail after ... default value is Infinity" (cli.html). It bounds a single test's duration; it is not a liveness check.
- `--test-force-exit`: "exit the process once all known tests have finished executing even if the event loop would otherwise remain active" (cli.html).
- `--test-shard=<index>/<total>`: "divide all tests files into `total` equal parts" (cli.html). That is by file count, not by weight.
- `--test-concurrency`: "maximum number of test files that the test runner CLI will execute concurrently" (cli.html).
- Each file runs "in a separate child process" under process isolation (test.html, execution model).
- I found no Node option for a heartbeat or a stall timeout. The two pages were fetched in pieces by a summarising tool, so the absence is not confirmed against the full text. [unverified]

### 1.4 Which events are usable as heartbeats [inference from 1.2 and 1.3]

| Event | Use as heartbeat | Why |
|---|---|---|
| `test:dequeue` | yes | execution-ordered, fires when a file starts |
| `test:complete` | yes, preferred | execution-ordered, fires the moment a test finishes |
| `test:stdout`, `test:stderr` | yes | fires on any child output; covers a chatty test that has no finished sub-test |
| `test:summary` (file) | yes | end of a file |
| `test:pass`, `test:fail` | weak | declaration-ordered and buffered: a slow early sub-test can hold back later results, so a healthy file can look silent |
| `test:enqueue` | no | queueing only |

The current reporter records only the weak ones (`test:pass`/`test:fail`) plus `dequeue`. Whether `test:complete` exists in every Node the repo supports (`engines.node >= 24.0.0`, per `ndjson-reporter.cjs:50-51`) is **[unverified]**; the docs page fetched shows it, but the "Added in" version was not visible.

## 2. The job-level backstop

### 2.1 Facts

- `jobs.<job_id>.timeout-minutes`: "The maximum number of minutes to let a job run before GitHub automatically cancels it. Default: 360" (https://docs.github.com/en/actions/writing-workflows/workflow-syntax-for-github-actions).
- `jobs.<job_id>.steps[*].timeout-minutes` sets a step limit, maximum 360 (same page).
- GitHub-hosted jobs have a 6 hour ceiling: "If a job reaches this limit, the job is terminated and fails" (https://docs.github.com/en/actions/reference/limits).
- `strategy.fail-fast` defaults to true and "will cancel all in-progress and queued jobs in the matrix if any job in the matrix fails" (workflow syntax page). `test.yml` has `fail-fast: false` for both shard matrices (`.github/workflows/test.yml:338`, `:704`).
- Repo job caps: `test` lane 32 min (`test.yml:293`), conformance lane 45 min (`test.yml:697`), other jobs 1-15 min. Shard steps: `test.yml:470` (scoped/full unit), `:873` (conformance).
- `tests/ci-test-job-timeout-budget.test.cjs:51` holds each lane to `HEADROOM_FACTOR` 1.5 over a measured cost in `LANE_COSTS` (`:59`).
- `scripts/ci-check-job-near-cap.cjs:7-42` reads `CI_JOB_LABEL`, `CI_JOB_START_EPOCH_MS`, `CI_JOB_TIMEOUT_MINUTES` and prints a `::warning` when elapsed reaches 90% of the cap (`THRESHOLD_PCT` 0.9, `scripts/lib/ci-job-timing.cjs:12`). It always exits 0 (`:46-49`), and both call sites are `continue-on-error: true` (`test.yml:567-571`, `:903-907`). `CI_JOB_START_EPOCH_MS` is written to `GITHUB_ENV` at `test.yml:406` and `:800`; `CI_JOB_TIMEOUT_MINUTES` appears only in the near-cap step's env (`test.yml:~570`, `:~906`).

### 2.2 Inference

- `timeout-minutes` is the right place for a pure backstop: it needs no harness code and cancels a wedged runner even if the harness itself hangs (the #4936 case, `run-tests.cjs:1585-1603`).
- `ci-check-job-near-cap.cjs` is advisory. It can stay as is; it becomes the early-warning signal for the backstop instead of a signal about a per-chunk limit. It does not measure per-chunk time, so it is unaffected by this change.
- A job-level cancel yields an opaque "The operation was canceled." with no harness diagnostic (`run-tests.cjs:2478-2491`, citing run 29749380190). If the per-chunk bound goes away, this becomes the only elapsed bound and the diagnostic is lost on a slow-but-alive run. The harness can derive a soft deadline from `CI_JOB_START_EPOCH_MS` and the job cap a few minutes before the cap, print the in-flight state, and exit. That is still wall-clock, but it is derived from the job cap, not an independent number. Whether that is acceptable is an ADR question (section 6.5).

## 3. Chunking and weights

### 3.1 Facts

- Weights: `tests/test-timings.json` (1203 files) and `tests/test-timings.win32.json` (351 files). `git log` shows both last committed 2026-12-02. The kill message still says "table last regenerated 2026-08-07" (`run-tests.cjs:2363`), so that string is stale against the file history.
- Shard split: `selectShard` (`run-tests.cjs:281`) uses LPT on measured weight. Node's `--test-shard` is not used.
- Chunk packing: `packChunks` (`:828`) uses LPT; chunk count is `max(ceil(totalWeight / maxWeight), ceil(files / maxWeight))` (`:874-877`). `defaultMaxFilesPerChunk` is 22 on win32 and 60 elsewhere (`:355-357`). `defaultMaxUnmeasuredPerChunk` is 2 on win32 and unbounded elsewhere (`:369-371`). `CHUNK_WORKING_BUDGET_MS` is 400000 and `ISOLATION_BUDGET_FRACTION` is 0.3 (`:987-988`).
- The win32 cap of 22 was derived to keep a chunk under the 600000 ms backstop: 400000 / 18122 ms-per-file gives 22 (`:1994-2007`). A harness test pins it (`tests/run-tests-harness.test.cjs:3623-3660`).
- Per-file wall-clock events are exported from CI as `test-timings-*.jsonl` artifacts (`test.yml:873-891`, retention 14 days) via `RUN_TESTS_TIMING_EVENTS_FILE`, and `scripts/gen-test-timings.cjs` regenerates the tables.
- `docs/research/2026-11-20-win32-shard-balance-offline-scoring.md` measured the win32 shard balance offline and fitted a fixed per-chunk cost of 3.0-3.3 s.

### 3.2 Drift [inference]

The weights are advisory by design (`run-tests.cjs:2079-2082`: "Timings are ADVISORY, never gated"). The 400000/600000 split was sized as "roughly 4x the >=14% run-to-run variance" (`:2002-2007`). The evidence in this request is a swing of about 47% on one chunk (600076 vs about 407000 ms), which is outside that sizing. A tighter table does not fix this, because the variance is runner speed, not table error.

### 3.3 Options

| Option | What it does | Cost |
|---|---|---|
| A. Keep static LPT, drop the per-chunk wall clock | Packing stays deterministic; only the kill rule changes | Smallest change; keeps the `sig` cross-job fingerprint contract (`run-tests.cjs:1940-1941`) |
| B. Smaller chunks | More chunks, each shorter, so a stall costs less before detection | Per-chunk overhead (3.0-3.3 s on win32 per the study above); no effect once the kill is stall-based |
| C. Dynamic work queue per shard | Shard workers pull the next chunk by measured runtime | Breaks the "every shard recomputes the same partition independently" invariant that `RUN_TESTS_SHARD_RESERVE` and the `sig` fingerprint rely on (`test.yml:486-495`). Large change |
| D. Refresh the tables on a schedule | Reduces the unmeasured-file guesses | Already partly in place (`gen-test-timings --platform`); does not address runner-speed variance |

Recommendation: A. Chunk size stops being a timeout-safety mechanism and becomes a memory and argv-length mechanism only (`MAX_CMDLINE_CHARS`, `:1977`; per-process memory, `:1990`).

## 4. How this squares with the repo's rules

### 4.1 The maintainer's agent rules [fact]

These rules live in the maintainer's local agent instructions, which are not committed; no file in this repository states them, so they are quoted here rather than linked.

- "Prevent hangs; do not add wall-clock timeouts (the timeout guard blocks new values)." The same rules say for network git calls to "use stall detection (`-c http.lowSpeedLimit=<B/s> -c http.lowSpeedTime=<s>`)". So the maintainer already prefers rate/liveness-based detection over a fixed elapsed budget.
- A stall rule replaces an elapsed rule rather than adding one. The stall window is still a number of seconds, so it is "timeout-shaped" and falls under the guard.
- The guard is `~/.claude/hooks/block-timeout-increase-guard.cjs` (outside the repo). It blocks an edit that introduces or raises a numeric value on a timeout-shaped identifier unless the human confirms that identifier and value [fact, read from the hook header, before the owner's later change to Markdown handling]. Renaming the constant to dodge the pattern would be circumvention; the owner confirms the identifier and value. [inference]
- Raising the 600000 ms value is not the fix for this request.

### 4.2 TESTING-STANDARDS.md and `tests/helpers/timeouts.cjs` [fact]

- "Every new or changed timeout constant states its evidence" (`TESTING-STANDARDS.md:205-222`). In `tests/helpers/timeouts.cjs` the evidence is data: every export has a `TIMEOUT_EVIDENCE` entry checked by `tests/timeout-evidence.test.cjs`.
- `timeouts.cjs` holds class norms for test subprocess spawns (`PROBE_TIMEOUT_MS` 15000, `HOOK_FANOUT_TIMEOUT_MS` 60000, `BUILD_TIMEOUT_MS` 30000, `INSTALL_TIMEOUT_MS` 120000, and so on), not the harness chunk budget. The chunk budget is not in that file.
- A stall window is a harness constant, not a test spawn bound. It needs its own evidence in the same shape (observed maximum inter-event gap, platform, samples, margin of at least 2x per `CONTRIBUTING.md:548-550`). No such data exists today because the events file is deleted on a chunk's success path (`run-tests.cjs:2434-2438`). The window is therefore left unvalued in this note. [inference]
- The `no-unbounded-spawn` lint caps test spawn timeouts at 600000 ms unless marked `// allow-spawn-timeout-ceiling: <reason>` (`CONTRIBUTING.md:624-657`). That is a different 600000 from the chunk budget and does not change.

### 4.3 A hazard for the stall window [inference]

A test that calls `spawnSync` blocks the child's event loop, so it can emit no events while the spawn runs. The longest legitimate silent period is therefore the longest bounded spawn in a single test: `CHILD_TIMEOUT_MS` is 600_000 in `scripts/release-tarball-smoke.cjs:74`, and `REGEN_DERIVED_TIMEOUT_MS` is 900000 in `tests/fragment-single-edit-propagation.install.test.cjs:242` (skipped on win32 at `:1231-1234`). A stall window shorter than the longest legitimate silence would reproduce false kills. The window must come from measured gaps, or those tests must move to a non-blocking spawn that lets events flow. Either way the choice needs the measurement below.

## 5. Every site that encodes the 600000 ms chunk budget

Sites that must change if the budget goes (paths relative to the repo root):

| Site | What it encodes |
|---|---|
| `scripts/run-tests.cjs:2244` | the default for `RUN_TESTS_CHUNK_TIMEOUT_MS` (600000) |
| `scripts/run-tests.cjs:1642-1660` (`runChunk`) | the elapsed timer itself |
| `scripts/run-tests.cjs:2356-2364` | the kill message text (matched by tests) |
| `scripts/run-tests.cjs:2478-2500` | comment and abort logic that cites the budget as half a 20 min cap |
| `scripts/run-tests.cjs:2233-2243` | comment justifying the 600 s cap |
| `scripts/run-tests.cjs:1981-2031` | the 22-file per-chunk cap derivation, the 400000 ms target, and a pointer to the harness test |
| `scripts/run-tests.cjs:987-988` | `CHUNK_WORKING_BUDGET_MS` / `ISOLATION_BUDGET_FRACTION`, same "healthy chunk" basis |
| `scripts/run-tests.cjs:362, 608, 642, 786, 805, 814, 954, 999` | comments citing 600 s |
| `scripts/run-tests.cjs:2363` | hard-coded "table last regenerated 2026-08-07" |
| `docs/TESTING-SUITES.md:348` | documents the `RUN_TESTS_CHUNK_TIMEOUT_MS` default 600000 |
| `tests/run-tests-harness.test.cjs:32-33` | header comment on the timeout default |
| `tests/run-tests-harness.test.cjs:823-1003, 1218` | the "per-chunk timeout + force-exit" describe block; overrides `RUN_TESTS_CHUNK_TIMEOUT_MS` with 2000 and 30000 and matches `/exceeded the per-chunk timeout/` at `:853`, `:900`, `:1218` |
| `tests/run-tests-harness.test.cjs:861` | comment on the 600000 ms default vs a 20 min job cap |
| `tests/run-tests-harness.test.cjs:3612-3660` | local `CHUNK_TIMEOUT_MS` (600000); pins the win32 cap (22) times 18122 ms/file against the 400000 ms target |
| `tests/run-tests-harness.test.cjs:3702` | #4936 comment citing 600000 ms |
| `tests/helpers/emitted-runtime.cjs:757-770` | `CHUNK_TIMEOUT_CEILING_MS` (600_000), a mirror of the harness value that bounds `PER_TEST_TIMEOUT_MS` |
| `tests/emitted-attribution.test.cjs:3329-3356` | asserts the ladder 60_000 < 180_000 < 360_000 < `CHUNK_TIMEOUT_CEILING_MS` (600_000, asserted at `:3356`); its message cites `scripts/run-tests.cjs:973` |
| `tests/fragment-single-edit-propagation.install.test.cjs:240, 1233` | comments and a win32 skip reason: the 900000 ms regen bound "exceeds the 600000ms per-chunk CI budget" |
| `tests/ci-timeout-report.test.cjs:1077` | `elapsedMs: 600000` in a property-test generator (a data value, not a coupling) |
| `.changeset/rapid-ravens-click.md` | mentions the figure (read before editing) |

Related but not coupled: `scripts/ci-check-job-near-cap.cjs`, `scripts/lib/ci-job-timing.cjs`, `tests/ci-test-job-timeout-budget.test.cjs` track the job cap, not the chunk. `tests/timeout-evidence.test.cjs` covers `tests/helpers/timeouts.cjs` only.

The search behind this table covered `tests`, `scripts`, `docs`, `TESTING-STANDARDS.md`, `CONTRIBUTING.md`, `.github` and `.changeset`. It did not cover `src/`, `gsd-core/` or `bin/`. [unverified for those trees]

## 6. Recommended design

### 6.1 Rule

Kill a chunk when no heartbeat has been recorded for a stall window, or when the child has exited. Do not kill on total elapsed. Keep `timeout-minutes` on each job as the only elapsed bound, and add a soft deadline derived from it so the harness prints its diagnostic before GitHub cancels. The stall window is deliberately unvalued here, pending the shadow-mode evidence in 6.4.

### 6.2 Mechanism

1. Reporter: also record `test:complete`, `test:stdout`, `test:stderr`, `test:diagnostic` and the file `test:summary` (extend `ndjson-reporter.cjs:91-97`). To avoid writing a large file for chatty tests, a heartbeat may be a rate-limited touch instead of a full JSON line.
2. Watchdog: in `runChunk`, replace the single `setTimeout` at `:1642` with an unref'd `setInterval` that `fs.statSync`es the chunk's events file (`mtimeMs`) every few seconds. The events path is already known to the parent (`eventsPathFor`, `:2164`). No pipes are needed, which keeps the `stdio: 'inherit'` decision from #3597/#1051.
3. On a stall, reuse the existing kill, grace, diagnostic and abort flow unchanged. Reword the message to report the silent duration and keep `analyzeChunkEvents`'s in-flight list.
4. Soft deadline: derive it from `CI_JOB_START_EPOCH_MS` and `CI_JOB_TIMEOUT_MINUTES` minus a margin, and treat reaching it as a stall so the log shows the in-flight files. Local runs have neither variable and get no soft deadline. `CI_JOB_TIMEOUT_MINUTES` is currently present only on the near-cap step, so the shard step would need it. [inference]
5. Keep `timeout-minutes` as is (32, 45). Keep `ci-check-job-near-cap` as the early warning.
6. Per-chunk packing stays LPT (option A in 3.3). `CHUNK_WORKING_BUDGET_MS` and the 22-file win32 cap stay, but their stated purpose changes from "fit the timeout" to "bound memory, argv length and the cost of a stall".

### 6.3 Failure modes

| Case | Behavior | Mitigation |
|---|---|---|
| A test spins the CPU and emits nothing | No heartbeat; killed once the stall window passes | This is the intended catch. `--test-timeout` (per-test, default Infinity) can add a per-test bound if wanted, but that is another timeout number and needs the same evidence |
| A test holds events open (output every few seconds, never finishes) | Heartbeats keep arriving; never killed by the stall rule | Only the job `timeout-minutes` and the soft deadline end it. This is the cost of removing the elapsed budget. Option: flag a single file in flight across a multiple of its weight, as a diagnostic only |
| A legitimate test blocks the loop in `spawnSync` for up to its own bounded timeout | Silent for the whole spawn | Size the window from the measured maximum gap, or above the longest bounded spawn in a single test (600000-900000 ms, section 4.3). Prefer measuring first |
| Windows runs slower (about 2.2x per `run-tests.cjs:2363`) | Slower, not silent; heartbeats still arrive | A per-platform window if the measurement shows a gap difference; a slow runner no longer fails a healthy chunk |
| Reporter fails to load or the events dir vanishes | No heartbeat file; would look like a stall | The existing `reporter:init` marker (`ndjson-reporter.cjs:81-88`) distinguishes "never loaded"; treat a missing file at first poll as "grace until the first event", never as an instant kill |
| `--test-force-exit` drops results (nodejs/node#64833, `run-tests.cjs:1296-1303`) | Not a liveness issue; accounting already covers it | Unchanged |
| Kill is not observed (#4936) | Grace timer path already handles it | Unchanged |
| Clock skew | `mtimeMs` and `Date.now()` come from one host | Compare file mtime to `Date.now()` of the same process only |

### 6.4 Migration plan

1. Shadow mode: keep the current kill. Add the extended reporter events and a watchdog that only records the maximum inter-event gap per chunk (per platform) into the existing timing export (`RUN_TESTS_TIMING_EVENTS_FILE`, 14 day artifacts). Run for enough CI runs to see the maximum gap on win32, macOS and Linux, including the files with long bounded spawns. This produces the evidence `TESTING-STANDARDS.md:205-222` requires.
2. Verify the open items: `test:complete` availability on the oldest supported Node, and that `test:stdout` arrives during a running file without waiting for the child's pipe to drain (`run-tests.cjs:1296-1303` notes a non-blocking stdout pipe in the child).
3. The owner confirms the stall-window identifier and value to the timeout guard, citing the step 1 data.
4. Flip: stall kill active, elapsed kill removed, soft deadline added. Update every site in section 5 in one change, with the harness tests rewritten as behavioral tests (a fake child that emits then goes silent, run under `mock.timers` and a clock seam per `TESTING-STANDARDS.md:142`).
5. Reword the kill message and the 2026-08-07 string in the same change; update `docs/TESTING-SUITES.md:348` and add a changeset.
6. Leave `timeout-minutes` and `ci-check-job-near-cap` alone, and re-check `LANE_COSTS` (`ci-test-job-timeout-budget.test.cjs:59`).

### 6.5 What needs an ADR

This changes a stated CI invariant (the per-chunk backstop is "the BINDING constraint", `run-tests.cjs:2233-2243`) and which layer owns the elapsed bound. `docs/adr/` has 115 entries including `6315-ci-redesign.md` and `456-test-rigor-architecture.md`. An ADR should record: (a) liveness replaces elapsed as the per-chunk kill rule; (b) the job cap plus a derived soft deadline is the only elapsed bound; (c) the stall window's evidence and owner confirmation; (d) option A over a dynamic queue (C), and why the cross-shard `sig` fingerprint forbids C without a separate design. Precedence is `CONTRIBUTING.md` > `docs/adr/*` > `CONTEXT.md`, so the ADR must extend, not contradict, `CONTRIBUTING.md:539-551` (timeout evidence). [inference]

## Sources

- Node.js test runner: https://nodejs.org/api/test.html (events, lifecycle, execution model, `run()` options)
- Node.js CLI: https://nodejs.org/api/cli.html (`--test-force-exit`, `--test-timeout`, `--test-shard`, `--test-concurrency`, `--test-isolation`, `--test-reporter`)
- GitHub Actions workflow syntax: https://docs.github.com/en/actions/writing-workflows/workflow-syntax-for-github-actions (`timeout-minutes`, `fail-fast`, `continue-on-error`)
- GitHub Actions limits: https://docs.github.com/en/actions/reference/limits
- Repo: `scripts/run-tests.cjs`, `scripts/lib/ndjson-reporter.cjs`, `scripts/ci-check-job-near-cap.cjs`, `scripts/lib/ci-job-timing.cjs`, `.github/workflows/test.yml`, `tests/helpers/timeouts.cjs`, `tests/run-tests-harness.test.cjs`, `tests/ci-test-job-timeout-budget.test.cjs`, `TESTING-STANDARDS.md`, `CONTRIBUTING.md`, `docs/research/2026-11-20-win32-shard-balance-offline-scoring.md`
