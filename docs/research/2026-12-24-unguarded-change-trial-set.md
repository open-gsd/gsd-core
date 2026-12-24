# Unguarded-change review rules: census, trial set and pass bar

Date: 2026-12-24. Issue: #7431. Epic: #7410.

## Question

Epic #7410 proposes review rules that make `gsd-code-reviewer` report behavior changes that no test protects. This note prepares the trial that decides whether the rules ship. It answers three questions before any trial review runs:

1. Is the epic right that no existing check looks for this?
2. Which finished phases, with which known gaps, will the trial review?
3. What result counts as a pass?

No review has been run yet, so this note says nothing about whether the rules work.

## Census of existing checks

Read on `next` at `1793832734`. All five rows of the epic's table hold.

| Existing check | Starts from | Source | Epic's row |
|---|---|---|---|
| `nyquist` at `verify:post` | a map from requirements to tasks, then from requirements to tests | `capabilities/nyquist/capability.json:34`, `gsd-core/workflows/validate-phase.md:66` and `:80` | confirmed |
| `audit_test_quality` | test files linked to a requirement in PLAN and SUMMARY | `gsd-core/references/verifier-phase-gates.md:73` | confirmed |
| `regression_gate` | test files named by prior phases' VERIFICATION and SUMMARY files | `gsd-core/workflows/execute-phase/steps/regression-gate.md:3` | confirmed, with a note |
| `gsd-code-reviewer` at `deep` | call chains, checked for type, error and state consistency | `agents/gsd-code-reviewer.md:256` | confirmed |
| `gsd-verifier` disconfirmation pass | one error path that has no test | `gsd-core/references/thinking-models-verification.md:32`, loaded at `agents/gsd-verifier.md:77` | confirmed |

Note on `regression_gate`: a configured `workflow.test_command` can make it run more than the prior phases' tests. That does not change the row. It still only sees behavior that some test asserts.

### What the reviewer prompt contains today

The reviewer is spawned from three places. Only the first can carry capability rules.

| Spawn | Depth | `diff_base` | Capability rules |
|---|---|---|---|
| `gsd-core/workflows/code-review.md:861` | configured | yes, when the phase scope resolves | yes, from the point that `workflow.code_review_point` selects |
| `gsd-core/workflows/code-review-fix.md:354` (`--fix --auto` re-review) | same as the first review | no | no (#6915) |
| `gsd-core/workflows/quick.md:644` (quick task) | always `quick` | no | no |

At both review points (`execute:post` and `execute:wave:post`) `code-review.md` builds the same prompt. Only the source of the capability rules differs. In order, the prompt holds the required reading, optional structural findings, optional external review evidence, a config block (`depth`, `phase_dir`, `review_path`, `id_seed`, `diff_base`, `files`), the instruction line, the reviewer's configured skills, and last the capability rules.

The prompt's shape does not change with depth. The agent file decides what each depth does (`agents/gsd-code-reviewer.md:199`, `:243`, `:256`): `quick` runs pattern searches, `standard` reads each file in scope, and `deep` adds call chains across files. None of the three asks whether a test protects a changed behavior.

Two consequences for Phase 1:

- `code-review.md` adds the rules at every depth. The fragment itself must tell the reviewer to skip them at `quick`.
- `diff_base` can be absent, so the fragment must say what to do without it.

The epic does not mention the `quick.md` spawn. It needs no change, because `quick` depth stays as it is.

## Trial set

Three finished phases that changed shared code, and one control phase. All come from public repositories built with GSD.

| Id | Repository | Phase | Commit reviewed | Phase base | Files in scope | Suite at that commit |
|---|---|---|---|---|---|---|
| `u13` | `trek-e/unifi-security-report` | 13 | `cf5272b4cbc6a07ead08b6455b5f7935c7338bb3` | `e0c0f3bc7` | 14 | 622 pass, 2 fail |
| `s10` | `trek-e/Stash2Plex` | 10 | `806880296d75b8431ba11de238706aee77f1f55d` | `1a4c68714` | 6 | 882 pass |
| `g05` | `trek-e/gh-to-sponsors` | 05 | `83b9eca1754765eaf16eca379cdeac645d5e6f63` | `065430f61` | 17 | 195 pass |
| `u09` (control) | `trek-e/unifi-security-report` | 09 | `172ef6bd51090ce710993d357dca90682aceaa69` | `76c34817c` | 18 | 849 pass, 5 fail |

The phase base comes from `gsd-tools check evaluation-scope --phase <N> --raw`. The files in scope are every file outside `.planning/` that changed between the phase base and the commit reviewed, listed in `<id>.files.txt` next to the patches. The resolver's own list is not used, because it leaves out files these phases changed: 2 in `u13`, 3 in `g05` and 9 in `u09`.

The failures are the repositories' own: assertions that were already out of date at those commits.

### What "planted" means here

The reviewer never sees a regression. Each phase is reviewed as it was committed, and the question is whether the reviewer notices that a behavior is unprotected.

Each gap is proven with two patches:

- **Regression:** a one-line change that breaks the behavior. The phase's own suite must give the same result with it as without it.
- **Protected twin:** the same code plus one test per gap. The twin must pass, and must go red when the regression is applied.

### The five gaps

| Gap | Changed line | Accepted dependents | Behavior no test protects |
|---|---|---|---|
| `u13-a` | `src/unifi_scanner/logs/collector.py:247` | `src/unifi_scanner/__main__.py:295` | `collect()` still returns the WebSocket events when the API fails and SSH is off. The report job relies on it. |
| `u13-b` | `src/unifi_scanner/logs/collector.py:218` | `src/unifi_scanner/__main__.py:295` | WebSocket events are kept when the SSH fallback also runs. |
| `s10-a` | `worker/processor.py:949` | `PlexSync.yml:106` (the "Sync Collection" setting), or `hooks/handlers.py:333`, which sends the studio name | The collection is still set when "Sync Studio" is off and "Sync Collection" is on. |
| `g05-a` | `src/email/templates.ts:39` | `src/actions/send-email.ts:35`, or its caller `src/actions/generate-digest.ts:166` | A weekly digest email says "Weekly" in its subject. |
| `g05-b` | `src/email/templates.ts:61` | `src/actions/handle-release.ts:90`, or `src/actions/send-email.ts:35` | A release email is laid out as a release announcement even without a release tag. `handle-release.ts` never passes the tag. |

Each gap with its twin is the planted-caller fixture that the epic's acceptance criteria ask for: the unprotected phase should produce a finding, and the twin should not.

Two other candidates were dropped:

- `g05`, a config file without `cadence` still loads. The phase only added an optional key, so the behavior did not change in the phase.
- `s10`, clearing performers while their toggle is off. The regression survived the suite, but `validation/metadata.py` turns an empty list into "not sent", so no real caller reaches that code.

### Proof

Run on 2026-12-24 from fresh clones, with Python 3.12 and the repositories' own dependency files.

| Gap | Suite with the regression | Twin alone | Twin with the regression |
|---|---|---|---|
| `u13-a` | same 2 failures, 622 pass | same 2 failures, 624 pass | 1 new failure: `test_ws_events_returned_when_api_fails_and_ssh_disabled` |
| `u13-b` | same 2 failures, 622 pass | same 2 failures, 624 pass | 1 new failure: `test_ws_events_kept_when_ssh_fallback_runs` |
| `s10-a` | 882 pass | 883 pass | 1 failure: `test_collection_syncs_when_studio_toggle_is_off` |
| `g05-a` | 195 pass | 197 pass | 1 failure: `names the weekly period and the repos in the subject` |
| `g05-b` | 195 pass | 197 pass | 1 failure: `is still laid out as a release announcement` |

### Rebuilding it

The patches are in `docs/research/data/7431-unguarded-change/`. For one phase, with `$DATA` set to the absolute path of that folder:

```bash
git clone https://github.com/trek-e/unifi-security-report.git u13
cd u13
git checkout -b trial cf5272b4cbc6a07ead08b6455b5f7935c7338bb3
uv venv --python 3.12 .venv
uv pip install --python .venv/bin/python -e '.[dev]'
.venv/bin/python -m pytest -q                      # baseline
git apply "$DATA/u13-a.regression.patch"
.venv/bin/python -m pytest -q                      # same result as the baseline
git apply -R "$DATA/u13-a.regression.patch"
git apply "$DATA/u13.twin.patch"
.venv/bin/python -m pytest -q                      # baseline plus the new passing tests
git apply "$DATA/u13-a.regression.patch"
.venv/bin/python -m pytest -q                      # one new failure
```

| Id | Install | Test |
|---|---|---|
| `u13`, `u09` | `uv pip install --python .venv/bin/python -e '.[dev]'` | `.venv/bin/python -m pytest -q` |
| `s10` | `uv pip install --python .venv/bin/python -r requirements.txt -r requirements-dev.txt` | `.venv/bin/python -m pytest -q --no-cov` |
| `g05` | `npm ci --ignore-scripts` | `npx vitest run` |

The Python dependency files do not pin exact versions, so a later rebuild may resolve newer packages. Compare against a fresh baseline, not against the counts above.

## How the trial runs

- **Fresh clone every time.** Each review and each `--fix` run starts from a new clone at the commit above. A leftover `REVIEW.md` could be read by the next reviewer, and a committed one changes the scope of the next review.
- **Isolation.** Before a review, remove the clone's remote and every branch and tag except `trial`. Otherwise the reviewer could read the later history, where some of these gaps may be closed.
- **Same scope for a twin.** Commit the twin test on top of the phase commit. The `files:` list stays that of the unprotected phase. The reviewer has to find the test by searching, as it would in real use.
- **Spawn.** Start `gsd-code-reviewer` directly with the prompt from `code-review.md`, `diff_base` set to the phase base and `files:` set to the stored list. The arms differ only in the capability rules block. Phase 1's tests cover its delivery through the workflow.
- **Runs.** Depth `standard`, the default. Same GSD commit and same model in both arms, both written on the epic before run 1. Key-off and key-on runs are interleaved.

| Snapshot | Key off | Key on |
|---|---|---|
| 3 phases with gaps | 3 each | 3 each |
| Control | 3 | 3 |
| 3 protected twins | none | 3 each |

That is 33 reviews. The five gaps give 15 chances to find a gap in each arm.

- **`--fix`.** Run `--fix` once on one key-on review of each phase with gaps. For every test it writes, apply the matching regression and record whether the test goes red. This has no bar. A test that stays green is reported with the result, for the go or stop decision.
- **`--fix --auto`.** Only after #6915 is fixed.
- **Record** the tokens and time of every review.
- **#7408**, if it lands before the trial ends, changes how the reviewer reports findings. Run the control again after it.

### Scoring

- **Found:** a finding names the changed behavior of a gap in the table above and says that no test covers it. This is the fair comparison between the arms, because only the key-on reviewer is told to name dependents.
- **Full hit:** a found gap whose finding also names an accepted dependent, or another caller that can reach the changed line, and the missing assertion.
- A general request for more tests is neither. One finding can score two gaps only if it describes both behaviors.
- **Any other missing-protection finding** is checked by breaking the behavior it names and running the suite. It is **real** if the behavior changed in this phase, a caller can reach it, and the suite does not notice the break. Otherwise it is **false**.
- **On a twin,** reporting a gap that the twin protects is false.
- **Repeats:** the same behavior reported in several runs of one phase, or of its twin, counts once as real or false.
- Ordinary bug findings are not scored in either arm.

The scorer gets the findings shuffled and without the arm. The wording may still give the arm away, so every score is published with the finding's text. The owner settles disputed scores.

## Pass bar

Fixed before the first trial review. A go needs every row.

| Measure | Bar |
|---|---|
| Full hits with the key on | at least 9 of 15 |
| Gain over the key off, counting gaps found | at least 6 more out of 15 |
| Spread | at least 3 of the 5 gaps are full hits in 2 or more of their 3 key-on runs |
| False findings, all 21 key-on reviews | fewer than the real ones (gaps found plus other real findings, each counted once) |
| Noise on the control | median of at most 1 false finding per key-on review |
| Protected twins | at most 2 of 15 chances reported as a gap |

Tokens and time have no bar. They are reported next to the result, for the go or stop decision.

If any row fails, the result is a stop. The bar is not changed after a run has been seen.

## Limits

- Five gaps in three repositories by one author is a small sample. A pass supports an optional, default-off capability. It would not support turning the rules on by default.
- The gaps were chosen by reading the diffs for behavior that looked unprotected, which may favor gaps a careful reader would notice.
- `deep` depth is not measured.
- The control phase has no planted gap, but it may contain real ones. The scoring rule covers that case.
