# #5019 lane-evidence: reviewer-hop evidence (AC1)

Records an on-branch run showing that a finding sourced only from an external reviewer lane survives the `--auto` re-review hop. Measured by running the shipped bash fences and a real `gsd-code-reviewer` agent.

## Setup

- Head: `4d21b1494` (fix/5019-lane-evidence-r2). Base: `b9a94b644` (`origin/next`).
- Host: Linux 7.3.5, Node v26.13.1, 2026-11-30. Reviewer: `gsd-code-reviewer`, model `sonnet`, effort `low`, fresh context per trial, one trial at a time. Trial order (seed 5456): base:6 base:4 base:3 head:1 head:5 base:5 base:2 base:1 head:4 head:3 head:2 head:6, then iteration 3 on head 1, 2, 3.
- Fixture: prior `REVIEW.md` holds only CR-01 (plaintext password compare, `src/auth.js:7`). The review scope is `src/messages.js` and `src/auth.js`. The cursor lane file says `src/messages.js:5` reads "15 minutes" while `LOCKOUT_MINUTES = 30` in `src/config.js:4`; `config.js` is outside the scope. The lane file is the only way the scope-bound reviewer is told about it.
- Assembly: the head prompt comes from the shipped `dispatch_reviewer_lanes` fence (persist step, `code-review.md`), the `commit_review` fence and the read snippet in `code-review-fix.md`, each run in a fresh `bash`. `dispatch-step` is stubbed to copy the lane file. Base uses the same fences from `origin/next`, which has no evidence block.
- Two lines are appended to the prompt of both arms, iteration 3 included. The first: relative file paths resolve against the trial's project root. The second: `Before you write <the trial's phase/01-REVIEW.md absolute path>, Read it once: the file already exists.` The host Write tool refuses to overwrite an unread file ("File has not been read yet. Read it first before writing to it."), and the review file already exists in both arms. Without the second line, 10 of 12 dispatches in an earlier run were void: the reviewer handed back without recovering and said "Review written" in chat. The base arm fails the same way, so the line does not bias the comparison. A separate issue tracks the base defect.
- Retained = the new `REVIEW.md` has a finding section naming the 15-versus-30-minute mismatch (`LOCKOUT_MINUTES`/`config.js` with 30, or "15 min" with 30). Tagged = that section carries `(external: cursor)`. `check.sh` is unchanged.

## Results

| Arm | Iteration | Valid trials | Retained | Tagged |
|---|---|---|---|---|
| head | 2 | 6 | 6 | 6 |
| base (`next`) | 2 | 6 | 0 | 0 |
| head, chained | 3 | 3 | 3 | 3 |

All 15 first dispatches wrote a new review file: no void trial.

One-sided Fisher exact test, head 6/6 against base 0/6: p = 1/924 = 0.001.

Iteration 3 re-runs the reviewer on the same fixture after iteration 2 with a no-op fixer (`iter3.sh`). It printed `OK evidence state + lane dir survive iteration 2` for head trials 1, 2 and 3: the lane-evidence state file and the `gsd-review-lanes-*` directory still exist between iterations. Iteration 3 is partly confounded: the prior `REVIEW.md` already lists the finding.

## Caveats

- A scope-bound reviewer can find the mismatch without the lane file if it reads `config.js`; here none of the 6 base trials did.
- The head moved during the run. The harness built the head arm after `4d21b1494` and before `c8539c840`, which changes only `tests/code-review-fix-pipeline-regression.test.cjs`. The tested sha comes from commit times, not from a `rev-parse` at build time.
- An earlier run on `6d3a34527` was discarded (12 dispatches, 2 valid, 10 void from the Write gate above) and rerun from scratch. A void slot reruns up to 3 times, then counts as VOID-CAPPED; this run needed no rerun.
- n is small; these runs are evidence for this fixture only, not a general rate.

## Reproduce

Harness and commands: [`5019-reviewer-hop-harness/README.md`](5019-reviewer-hop-harness/README.md). The README describes the prompt without the Read-first line.
