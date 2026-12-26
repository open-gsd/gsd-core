# ADR-7650: A release promotes a commit that already has a green Tests run; it does not run the suite

- **Status:** Proposed. Ratified to `Accepted` once one `finalize` has published through the gate.
- **Date:** 2026-12-26
- **Issue:** [#7650](https://github.com/open-gsd/gsd-core/issues/7650)
- **Supersedes:** no ADR. It replaces the sharded release test jobs of #4335 and the job-cap floor of #5421.
- **Related:** [ADR-660](660-release-from-next-head.md) (what a release is cut from), [ADR-7174](7174-timer-free-test-execution.md) (no wall clock decides whether tests failed), [ADR-6315](6315-ci-redesign.md) (the Tests pipeline this relies on)
- **Owner ruling (2026-12-26):** the release promotes a tested commit and runs no unit suite.

## Context

`release.yml` ran the whole unit suite again before every `rc` and `finalize`. Its duration therefore grew with the suite, under a fixed job cap:

| When | What was done | What happened next |
|---|---|---|
| #2280 | Cap raised from 10 to 30 minutes | Outgrown |
| #4335 | Split into three shards, cap 20 | Outgrown |
| #5421 | Cap raised to 30 | Outgrown |
| 2026-12-26, run [51902288250](https://github.com/open-gsd/gsd-core/actions/runs/51902288250) | | Shard 2/3 cancelled at 30 minutes, two minutes after its last test. All 80,003 tests had passed |

The repeated run also added no evidence. A release branch is cut from `next`, where the same code has already passed the full Tests run: the same unit suite and coverage gate, plus the integration, security, install and slow suites and the Windows and macOS conformance lanes, which the release did not run. The commit that `create` adds changes version strings only. Every minor release from 1.19.0 to 1.26.0 was cut from a commit with a green push-triggered Tests run.

## Decision

**Tests run in one place, `test.yml`. The release reads the verdict and promotes the commit.**

### 1. The gate

`release-gate` runs `scripts/release-verdict.cjs`, which answers one question: does the release head equal a commit with a green Tests run, apart from release bookkeeping?

It starts at the release head and follows first parents. Before it looks at an ancestor, it requires the difference between that ancestor and the head to be bookkeeping only. The first commit that has a Tests run decides.

| Verdict | Meaning | Release |
|---|---|---|
| `GREEN` | The newest run on that commit succeeded | Continues |
| `RED` | The newest run ended any other way, cancelled included | Stops and links the run |
| `IN_FLIGHT` | The newest run has not finished | Stops and links the run |
| `NO_EVIDENCE` | The walk reached a real change, or the start of history, with no run found | Stops, names the change and gives the command that starts a run |
| `UNREADABLE` | git or the GitHub API failed | Stops |

Only `push`, `merge_group` and `workflow_dispatch` runs count. A `pull_request` run tests a merge ref and may run a reduced matrix.

A cancelled run stops the release even when an older run on the same commit passed. GitHub reports `cancelled` for a whole run whose lanes failed (run 33826707493 has three failed shards), so ignoring it could hide a failure. `next` does have commits whose merge-queue run passed and whose later push run was cancelled (for example 706cef8fb4). The operator then finds out why, and starts a Tests run on the release branch. That run is on the release head itself, so it decides.

### 2. What counts as bookkeeping

- The version stamp. The gate sets the version fields of the older manifests to the new version and requires the result to equal the release's manifests. In `package-lock.json` only the package's own two version fields may differ, so a dependency change is never mistaken for a stamp.
- An edit to `CHANGELOG.md` and the deletion of `.changeset/*.md` fragments. `finalize` pushes that commit with the tag, so a `finalize` that is run again after a partial publish must still pass.

Anything else, including a file mode change, is a real change and needs its own Tests run.

### 3. The gate never waits

It reads the state once and decides. If a run is still going, the operator dispatches the release again when it is green. There is no poll, so there is no limit to choose and none to outgrow.

### 4. Nothing slips in after the gate

`rc` and `finalize` check out the branch, because they push to it. Their next step fails if the branch no longer points at the commit the gate approved. The branch and its tags are pushed atomically, so a branch refused at that point leaves no tags behind. After stamping the version they run `sync-manifest-versions.cjs --check`, which catches a manifest the stamp missed. The install smoke test still runs on the release commit, and the dependency integrity check still runs before publishing.

### 5. Hotfixes

A hotfix is a new combination of commits, so it needs its own Tests run. A push made with `GITHUB_TOKEN` does not start workflows, so a separate job starts the run after `create`. It alone holds the permission to start workflows, and it installs no packages. A person's push to `release/**` or `hotfix/**` starts one through the existing `push` trigger.

### 6. No job cap in `release.yml`

The remaining jobs do not grow with the suite. A cap that fires between `npm publish` and the GitHub Release leaves a version half published, which is worse than a slow job. A text contract fails if a `timeout-minutes`, a test shard or a suite run is added to `release.yml`.

## Consequences

- **Gained:** the time a release takes no longer depends on the number of tests. The evidence is stronger, because it includes the Windows and macOS lanes. `next` CI is the only test pipeline to maintain.
- **Cost:** a release cannot be cut from a commit whose Tests run is red or missing. For a red run the operator pushes the fix to the release branch, which starts a run there, and sends the same fix to `next`. For a missing or cancelled run they start one on the release branch. For a run in progress they wait.
- **Cost:** a dependency advisory published after the Tests run no longer stops a release. The integrity step in `rc` and `finalize` compares the lockfile with the declared ranges and looks up no advisories. The old release suite did look them up, but only failed on one that its baseline commit did not have.
- **Risk:** a test that behaves differently at the new version string is no longer run at that version before publishing. The stamp check and the install smoke test cover the version-dependent surfaces known today: the manifests, the packed tarball and the installed CLI.
- **Limit:** the gate stops mistakes, not a person with write access. They can edit `release.yml`, `test.yml`, the tests or the gate on a branch and dispatch from it, or run Tests again until a flaky failure passes. A push to `release/**` or `hotfix/**` needs no review. They could do the same when the release ran the suite. Protection against that belongs in the rules of the `npm-publish` environment and of `release/**`, which are repository settings.
- **Limit:** any edit to `CHANGELOG.md` counts as bookkeeping, so its text reaches the GitHub Release, and later `main` and the update notes, without a test.
- **Limit:** GitHub's "Re-run failed jobs" keeps the gate's first answer. A Tests run that turned red in between is not seen; a new dispatch reads the state again.
- **Limit:** a hotfix is judged by the `test.yml` and the tests on its own branch, which come from its base tag. An old base has the lanes it had then.
- **Limit:** without a job cap, a step that hangs holds its job, its publishing permission and the release concurrency group until GitHub's own six-hour limit, or until someone cancels it. A cap would end it sooner, but could also cut off a publish half way.

## Alternatives considered

- **Raise the cap or add shards again.** Tried three times. The suite outgrows each number.
- **Keep the suite in the release and drop the caps.** Nothing would cancel it, but every release would keep getting slower to prove what is already known.
- **Call `test.yml` from the release as a reusable workflow.** One test definition, but the release would still wait for a full run every time.
- **Wait in the gate until a running Tests run finishes.** That needs a limit on the wait, which is the defect this decision removes.

## Out of scope

- The caps on the `test.yml` lanes: phase 5 of [ADR-7174](7174-timer-free-test-execution.md).
- The caps in `install-smoke.yml`, which pull requests also use.
