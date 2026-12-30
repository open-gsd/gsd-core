# Branch Protection Rollout

## Rulesets

Four ruleset specs live under `.github/rulesets/`. All are committed with
`enforcement: disabled` and activated in stages via the 4-PR rollout below.

### `main-protection`
Targets `~DEFAULT_BRANCH`, which is `next` (the default branch since ADR-230), despite the name. Enforces:
- No deletions or force pushes
- Required linear history (no merge commits)
- All changes via pull request (0 required approvals, stale-review dismissal, thread resolution required, squash/rebase only)
- Required status checks: the aggregate `Required tests` gate plus PR policy
  checks for size, branch name, changeset, docs, target branch, issue link, and
  PR template format
- One bypass actor, the repository Admin role, so the main → next back-merge can land as a merge commit despite the linear-history rule (#5894)

### `release-branches`
Targets `refs/heads/release/**` and `refs/heads/hotfix/**`. Same rules as
`main-protection` except `required_linear_history` is omitted (merge commits
are permitted on release/hotfix branches).

### `tag-immutability`
Targets all tags (`~ALL`). Blocks tag updates and deletions — tags are
immutable once created. Tag creation is unrestricted.

### `next-queue`
Targets `~DEFAULT_BRANCH`. A GitHub merge queue (#5605): approved, green PRs
join a queue, up to three are grouped (`ALLGREEN`: a PR with a failing
required check never joins a group), the full matrix runs once on the group's
merge commit, and each PR is **squash**-merged as its own commit
(`merge_method: SQUASH`, matching the one-commit-per-PR convention). The queue
waits up to 15 minutes to collect two PRs and up to 90 minutes for the checks
to respond. It carries no other rules and one bypass actor, the repository Admin role (#5894), used to land the main → next back-merge as a merge commit through `scripts/merge-commit-pr.cjs`.

Two things must be settled before it is enforced:
- **The auto back-merge.** Settled by #5894: `auto-backmerge.yml` lands the back-merge with `node scripts/merge-commit-pr.cjs <PR>` (REST merge as an admin, pinned to the head sha, verified to keep `main` an ancestor of `next`). `check-branch` fails on back-merge PRs so the queue refuses to enqueue one (a merge_group run cannot eject it: #5600 keeps every merge_group job skipped), and `release.yml` refuses to cut or finalize while `main` is not an ancestor of `next` (`scripts/release-ancestry.cjs`).
- **Rollout order (#5894).** The bypass actor only takes effect when the live `next-queue` ruleset is updated. Do not use `scripts/sync-rulesets.sh` for it (it forces one enforcement level onto every ruleset). After this change merges: `jq '{name,target,enforcement:"active",conditions,bypass_actors,rules}' .github/rulesets/next-queue.json | gh api -X PUT repos/open-gsd/gsd-core/rulesets/25600238 --input -` (the live `next-queue` id; confirm with `gh api repos/open-gsd/gsd-core/rulesets --jq '.[] | select(.name=="next-queue") | .id'`), then land the repair back-merge with `node scripts/merge-commit-pr.cjs <PR>`. Until then `release.yml` refuses to cut or finalize a release.
- **The Windows/macOS lane.** Moving it off PR runs is a separate switch, the
  repo variable `GSD_PR_LINUX_ONLY` (#5604). Set it only once the queue is
  enforced; until then Windows and macOS would first run after merge.

**Applied 2026-10-21.** The ruleset was created in `evaluate` mode (id
25600238) and GitHub accepted every `merge_queue` value as committed, so the
parameter names and ranges are no longer unverified.

**`sync-rulesets.sh` applies every file with one `ENFORCEMENT` value.** Its
default run (`ENFORCEMENT=evaluate`) creates `next-queue` in `evaluate` mode,
and running `ENFORCEMENT=active` to activate the other rulesets would activate
`next-queue` too. To activate only the others, PUT them one at a time with `gh api`, or
leave `next-queue` out until you intend to enforce it.

## Reviewed or maintainer (advisory check, #5607)

`.github/workflows/reviewed-or-maintainer.yml` reports a status context named
`Reviewed or maintainer`. A PR passes when **either**:

- its author is listed in [`.github/MAINTAINERS`](../.github/MAINTAINERS) (no
  second reviewer needed), **or**
- someone other than the author, with `write`, `maintain` or `admin`
  permission, has an `APPROVED` review as their latest standing review **on the
  PR's current head commit**.

A stale approval (older head), the author's own review, a read-only reviewer, a
later dismissal or change request by the same reviewer, an unreadable
maintainer file, and a failed review listing (the collect step errors, so the
job fails) all fail the check. A later plain comment does
not withdraw an approval. This is why it exists: a ruleset's review count is one
number for every author, so it cannot say "required unless the author is a
maintainer", and the sole maintainer cannot approve their own PR, which pushed
merges onto `--admin`.

The workflow checks out the **base** sha. It runs the policy script and reads
`MAINTAINERS` from there. Thus a PR cannot add its own author to the list. The
workflow *file* is loaded from the default branch, because the workflow runs on
`pull_request_target`. The check is **advisory**: it is not a required context
on any ruleset and `next`'s one-review classic protection is unchanged.

**One result for each commit (#7945).** GitHub keeps one check for each workflow
run. A second run for a review would add a second check, and the old result
would stay. Thus the workflow has no review trigger. A review or a dismissal
goes through two more workflows:

1. `reviewed-or-maintainer-review-event.yml` runs on `pull_request_review`. It
   has no permissions and checks out nothing. It skips a `commented` review.
2. `reviewed-or-maintainer-rerun.yml` runs on `workflow_run` from the default
   branch. It reruns the `pull_request_target` runs of that commit, one at a
   time. Each rerun replaces the check of its run.

A rerun uses the workflow file and base sha of the original run, with live
review data. GitHub refuses a rerun of a run that is more than 30 days old, or
that had 50 reruns. Then the rerun workflow fails and names the run. Push a
commit. A failed rerun workflow shows only in the Actions tab.

A PR to a branch that does not have these files yet (`main`, a release branch)
keeps the old review trigger. Such a PR can show two checks.

Apps and bots (for example `github-actions[bot]`) never count as approvers. The
head commit is read live, not from the event payload. **Before you make it
required:** a PR can add a job with the same name to a `pull_request` workflow.
Examine how the ruleset identifies the check.

## Self-test report (advisory check, #5612)

`.github/workflows/self-test-report.yml` reports a status context named
`Self-test report`. It applies to **fix PRs** (head ref `fix/…` or a `fix` title)
from anyone **not** listed in [`.github/MAINTAINERS`](../.github/MAINTAINERS);
other PRs, maintainer-authored PRs and bots pass outright.

Such a PR needs a `## Self-test report` section holding a fenced `json` block
(the fix PR template carries one to fill in):

| Field | Meaning |
|---|---|
| `schema` | `1` |
| `head_sha` | `git rev-parse HEAD` of your final commit; must equal the PR's current head, so update it after your last push |
| `tool` | `gsd-test`, `npm-test` or `manual` |
| `failing_first` | `{test, fails_on_base: true, passes_on_head: true}`, or `{not_applicable_reason}` with a real explanation |
| `commands` | the commands you ran |
| `full_suite` | `{command, result: "passed", passed, failed: 0}` |
| `environment` | `{os, node}` |
| `output_excerpt` | the end of the passing run, at most 2000 characters |

**Reading rules.** The first `json` block under the heading is the report. A
block inside an HTML comment is ignored (it would be invisible in the rendered
PR). A fence may carry trailing info (`json title="x"`). A value still written
as `<…>` is the template, not an answer, and fails. `full_suite.result:
"passed"` needs at least one passing test. `failing_first.not_applicable_reason`
is accepted for any real sentence, so it is a declaration, not something the
check can verify.

**What this is and is not.** It checks the report's shape and that it names the
current head. It does **not** and cannot prove the run happened: a local run
cannot be attested, and CI on the merge-group commit remains authoritative. The
report is a head start for the reviewer and a nudge on effort, nothing more. The
template as shipped does not validate, so leaving it untouched fails the check.

"Fix PR" is itself author-declared (a `fix/` branch or a `fix` title, and the
title can be edited), so an outsider can sidestep the check by not calling the
PR a fix. If this is ever required, derive "fix" from something the author does
not control, such as the linked issue or a label.

The workflow reads the maintainer list from the base sha, reads the body, title
and head live from the API (into files, so size is never an issue), passes the
other PR values through `env:`, and has a read-only token. The check is **advisory**: it is not a
required context on any ruleset. CI re-running the named failing-first test, and
generating the report from a `gsd-test` verdict, are possible later steps.

## Dependabot auto-merge needs the bot token (#7944)

`.github/workflows/dependabot-auto-merge.yml` approves a patch or minor
Dependabot PR and enables auto-merge. It enables auto-merge with the secret
`GSD_BOT_PR_TOKEN`, because `GITHUB_TOKEN` cannot add a PR to a merge queue.
Such a PR merges without a person when the required checks and the queue pass.
If the secret is empty, the step fails and names the secret. Then add the PR to
the queue by hand.

If Dependabot changes the PR and the update is no longer patch or minor, the
workflow disables the auto-merge that it enabled. A push by a person does not
disable auto-merge.

## `pull_request_target` needs an Actions event policy (#6253)

Ten workflows run on `pull_request_target`: `auto-close-unsolicited-prs`,
`close-draft-prs`, `dependabot-auto-merge`,
`fix-next-rerun`, `pr-target-validator`, `pr-template-format`,
`pr-title-validator`, `require-issue-link`, `reviewed-or-maintainer` and
`self-test-report`. Three of them produce required checks on `next`:
`validate-target`, `Issue link required` and `Pull request template format`.

The repository policies select workflows by file path. Add a new
`pull_request_target` workflow to the `workflow_path` list of a policy.
`dependabot-auto-merge.yml` must be in that list (#7944). If it is not, GitHub
blocks its runs, and no Dependabot PR gets an approval or auto-merge.

When a workflow changes its trigger to `pull_request_target`, add its path
immediately **after** the change is on `next`. A policy that names the path
before that blocks the old `pull_request` version. Do this for
`dependabot-auto-merge.yml`, and for each workflow that changes its trigger.

GitHub's default Actions event policy blocks `pull_request_target` in public
repositories. It has run in scheduled brownout windows (each blocked run ends
with a "Workflows are being blocked due to a scheduled brownout" error), and
GitHub enforces it permanently on **December 2, 2026**. A repository that has no
applicable Actions event policy gets the default one. Once it is enforced, none
of the three required checks can report, so no PR can enter the merge queue.

**Why the workflows are not changed.** Each one checks out only the base
branch or nothing. It passes PR data through `env:` and runs no pull-request
code. It does not use `allow-unsafe-pr-checkout`. GitHub describes this shape as
safe. They need `pull_request_target` for two reasons: a write token on fork PRs (closing,
commenting, labeling, posting statuses), and workflow code loaded from the
default branch. `dependabot-auto-merge.yml` uses it for a third reason: a run
that Dependabot starts on `pull_request` gets no Actions secrets. Under
`pull_request` a fork author could edit the workflow file and emit a passing
required check. Moving them would weaken the trust model, so the fix is an
event policy that explicitly allows the event.

**Symptom.** The runs finish as `startup_failure` with `jobs: 0` ("This run
likely failed because of a workflow file issue"), the three required checks show
as "expected, waiting for status to be reported" (they have no check run at
all), and `enqueuePullRequest` answers "3 of 7 required status checks are
expected". A run that never started has no jobs and no check run, and the
Actions UI showed no re-run button for it (observed 2026-11-16), so the stuck
run cannot be re-run in place; see "Recovering a PR" below.

**Policy.** An admin creates a repository policy (or an organization policy that
covers the repo). `restrict_action_events` is an allow-list: it must name every
event the workflows use, or an unlisted event stops running. The events in use
at the time of writing are `issue_comment`, `issues`, `merge_group`,
`pull_request`, `pull_request_review`, `pull_request_target`, `push`, `release`,
`schedule`, `workflow_call`, `workflow_dispatch` and `workflow_run`. Recompute
the list from `on:` in `.github/workflows/` before changing the policy.

```bash
gh api -X POST -H "X-GitHub-Api-Version: 2026-03-10" \
  repos/OWNER/REPO/actions/policies --input policy.json
```

```json
{
  "name": "Allow the events this repo's workflows use (including pull_request_target)",
  "enforcement": "evaluate",
  "rules": [
    {
      "type": "restrict_action_events",
      "parameters": {
        "allowed_events": [
          "issue_comment", "issues", "merge_group", "pull_request",
          "pull_request_review", "pull_request_target", "push", "release",
          "schedule", "workflow_call", "workflow_dispatch", "workflow_run"
        ]
      }
    }
  ]
}
```

Create it in `evaluate` mode, read the policy insights for runs it would block,
then set `enforcement` to `active`. (`evaluate` for a repository policy is the
mode GitHub documents for its default policy; the REST page's create example
only shows `active`. See
[REST API endpoints for GitHub Actions policies](https://docs.github.com/en/rest/actions/policies)
and
[Securely using pull_request_target](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target).)

**Adding a workflow.** A new workflow on an event that is not in the allow-list
is blocked by the policy until the list is updated. Add the event to the policy
in the same change that adds the workflow. A path in a `workflow_path` list is
different: see the trigger-change rule above.

**Recovering a PR after a blocked window.** The three required workflows listen
to `opened`, `edited`, `reopened` and `synchronize` (`Pull request template
format` also to `ready_for_review`). Any of those events starts them again. The
lightest one is editing the PR body (for example appending an HTML comment); a
push also works. Do not rely on re-running the stuck run.

## 4-PR Rollout Plan

| PR | Branch | Action |
|----|--------|--------|
| PR-1 | `chore/branch-protection-specs` | Check in spec files; `enforcement: disabled` — no effect on repo |
| PR-2 | `chore/tiered-ci-gate` | Add tiered test scope detection to `test.yml`; doc-only PRs satisfy `Required tests` without macOS/Windows noop queues |
| PR-3 | `chore/branch-protection-evaluate` | Run `sync-rulesets.sh` with `ENFORCEMENT=evaluate`; 1-week dry-run via rule-suite logs |
| PR-4 | `chore/branch-protection-active` | Run `sync-rulesets.sh` with `ENFORCEMENT=active`; protection live |

## Running `sync-rulesets.sh`

**Prerequisites:** `gh` authenticated with repo-admin scope, `jq` installed.

```bash
# Dry-run (evaluate mode — logs violations, does not block)
REPO=open-gsd/gsd-core ENFORCEMENT=evaluate bash scripts/sync-rulesets.sh

# Activate protection
REPO=open-gsd/gsd-core ENFORCEMENT=active bash scripts/sync-rulesets.sh

# Roll back to disabled
REPO=open-gsd/gsd-core ENFORCEMENT=disabled bash scripts/sync-rulesets.sh
```

The script is idempotent: running it twice with the same `ENFORCEMENT` value
is a no-op semantically (PUT with identical body).

**It applies the files in the working tree of the checkout you run it from.**
From a branch that does not contain a ruleset file it silently skips that
ruleset (running it on an old branch applied only `main-protection`,
`release-branches` and `tag-immutability`). Run it from a current checkout of
`next`, or create a single ruleset without the script:

```bash
git show origin/next:.github/rulesets/next-queue.json | jq '.enforcement = "evaluate"' | gh api --method POST repos/open-gsd/gsd-core/rulesets --input -
```

`POST` always creates, so run that once; use `PUT .../rulesets/<id>` to change
an existing ruleset.

## Reading evaluate-mode logs

After applying with `evaluate`, the repository's rule suites list what each
ruleset evaluated. The endpoint is repo-level (it is not under a ruleset id):

```bash
gh api "repos/open-gsd/gsd-core/rulesets/rule-suites?time_period=week&rule_suite_result=all" \
  --jq '.[] | {id, evaluation_result, ref, rules: [.rule_evaluations[]?.rule_source.name]}'
```

`time_period` is `hour`, `day`, `week` or `month`; `rule_suite_result` is `pass`,
`fail`, `bypass` or `all`; `ref` and `actor_name` narrow it. The same data is under
Settings > Rules > Insights in the web UI.

**An empty result does not mean nothing would be blocked.** On 2026-10-21 this
returned an empty list for a day, a week and a month even though the three
older rulesets had been in `evaluate` mode for weeks and many PRs had merged
into `next`. Either this repository does not record evaluations for these
rulesets, or they are not visible to the API caller. Do not treat the log as
the only evidence before flipping a ruleset to `active`: check the Insights page
too, and plan to observe the first enforced merges directly.


## Test scope detection

The `test.yml` workflow always runs, but its `changes` job classifies the PR
with `scripts/ci-test-scope.cjs` before starting expensive runners. The required
branch-protection context is the single aggregate `Required tests` job.

Doc-only PRs run the lightweight lint and aggregate jobs only. Code-touching PRs
run the default required matrix:

- Ubuntu / Node 24 scoped tests
- Ubuntu / Node 24 unit, integration, and security suites
- Windows / Node 24 scoped Windows/path/shell tests
- Ubuntu / Node 24 coverage

PRs that touch ruleset, package, test-runner, install, release, or Windows
sensitive surfaces also run install/slow on the primary Ubuntu lane and the full
parity matrix:

- Windows / Node 24
- macOS / Node 24

### Canonical code-paths list

The `changes` job treats these paths as product code (`code_changed` and
`product_changed` are both true):

```
bin/**
src/**
gsd-core/**
agents/**
commands/**
hooks/**
skills/**
tests/**
scripts/**
eslint-rules/**
package.json
package-lock.json
tsconfig*.json
.github/rulesets/**
```

The one exception is the data log `tests/ci-timeout-budget-history.jsonl`, which
counts as neither.

CI YAML outside `.github/rulesets/` is a separate class: `code_changed` is true
but `product_changed` is false, so a PR that changes only these files runs the
workflow-lint and workflow-contract tests and not the matrix:

```
.github/**/*.yml
.github/**/*.yaml
```

The product list should stay aligned with changeset/docs policy where those gates care
about the same user-facing surfaces.

### Adding a new code path

When adding a directory or file that should trigger real tests:

1. Add the path classifier to `scripts/ci-test-scope.cjs`.
2. Add targeted tests for that surface in the same classifier.
3. If it requires macOS/extra-Windows coverage, mark the classifier rule
   `fullMatrix: true`.
4. Add the path to `USER_FACING_PREFIXES` in `scripts/changeset/lint.cjs` if
   changesets should be required for it

The old `test-skip.yml` inverse-path workflow was removed. Do not add required
checks for individual matrix jobs; require the aggregate `Required tests` context
instead.

## Phase-2 TODO

Enable the `required_signatures` rule (signed commits) once agent commits sign
uniformly. As of PR-1 this rule is intentionally omitted — unsigned agent
commits would be blocked by it. Track readiness in the issue linked to PR-3.
