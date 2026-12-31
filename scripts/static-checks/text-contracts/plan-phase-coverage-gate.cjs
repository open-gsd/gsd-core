'use strict';

// #6814: plan-phase step 13 (Requirements Coverage Gate) reads the IDs each live plan claims from its `requirements`
// frontmatter field. The plan set has one owner, src/plan-scan.cts `scanPhasePlans`, reached through phase.list-plans;
// each plan's field is read through frontmatter.get. The step used to grep raw lines of root `*-PLAN.md` files, which
// missed block-list, nested and bare plans and counted body text and superseded plans. What the documented line
// captures is tested in tests/plan-phase-coverage-gate.process.test.cjs; this contract holds the step's text: the skip
// rule, the two verbs, the `tr -d '\r'` after each jq (a native Windows jq.exe ends each line with CR, and a path or
// an ID that ends in CR matches no plan or requirement; jq 1.7's -b avoids it, but jq 1.6 has no -b), no doubled
// backslash (Git Bash started from a native Windows process, as Node starts it, halves `\\` in a quoted argument, so
// a jq filter written `"\\s"` reaches jq as `"\s"`, an invalid escape), the stop when a read fails (the list is read
// first and the loop has no pipe, so a failed list-plans, frontmatter.get or jq is never read as a plan that claims
// nothing, #7876), the plan path printed to stderr when frontmatter.get answers with an error, and the exact-match
// rule of step 2.

const PLAN = 'gsd-core/workflows/plan-phase.md';
// #7290: the gate lives in a step file that plan-phase.md loads at step 13.
const STEP = 'gsd-core/workflows/plan-phase/steps/requirements-coverage-gate.md';

module.exports = {
  id: 'plan-phase-coverage-gate',
  issue: '#6814',
  check(ctx) {
    ctx.doc(PLAN)
      .slice('## 13. Requirements Coverage Gate', '## 13a.')
      .has('plan-phase/steps/requirements-coverage-gate.md` (sets `PLAN_REQS`); if it exits 1, surface the error and stop', 'step 13 must load the gate and stop when it could not read the plans');
    ctx.doc(STEP)
      .slice('## 13. Requirements Coverage Gate')
      .has('**Skip if:** `phase_req_ids` is null or TBD', 'step 13 must still skip a phase with no mapped requirements')
      .has('gsd_run query phase.list-plans', 'step 13 must read the live plan set from phase.list-plans (scanPhasePlans owns it)')
      .has(/gsd_run query frontmatter\.get "[^"\n]{1,80}" --field requirements/, "step 13 must read each plan's `requirements` field through frontmatter.get")
      .has('while IFS= read -r p;', 'step 13 must read each plan path verbatim (an empty IFS and -r keep its edge blanks and backslashes)')
      .has(`PLAN_LIST=$(printf '%s\\n' "$PLAN_LIST" | tr -d '\\r')`, 'step 13 must strip the CR a native Windows jq.exe ends each plan path with')
      .has(`"$CLAIMS" | tr -d '\\r' |`, 'step 13 must strip the CR a native Windows jq.exe ends each ID with')
      .has(/^PLANS_JSON=\$\(gsd_run query phase\.list-plans [^\n]*\) \|\| \{ echo "[^"\n]+" >&2; exit 1; \}$/m, 'step 13 must stop when it could not read the plans, not report a gap')
      .has(/^PLAN_LIST=\$\(printf [^\n]*"\$PLANS_JSON" \| jq -r '\.plans\[\]'\) \|\| \{ echo "[^"\n]+" >&2; exit 1; \}$/m, 'step 13 must stop when the plan list does not parse')
      .has(/^ *FM=\$\(gsd_run query frontmatter\.get [^\n]*--raw\) \|\| \{ echo "[^"\n]+" >&2; exit 1; \}$/m, "step 13 must stop when a plan's field is not read")
      .has(/^ *IDS=\$\(jq [^\n]*<<<"\$FM"\) \|\| \{ echo "[^"\n]+" >&2; exit 1; \}$/m, "step 13 must stop when a plan's answer does not parse")
      .has('done <<<"$PLAN_LIST"', 'step 13 must loop over the list that it read first')
      .lacks(/\| *while\b/, 'step 13 must not loop in a pipe, where exit ends the subshell only')
      .has(`(*'"error":'*) echo "$p" >&2;`, 'step 13 must name on stderr a plan whose frontmatter.get answers with an error')
      .lacks(/\bjq -[a-z]*b/, 'step 13 must not pass jq -b (jq 1.6 has no such option and exits 2)')
      .lacks('\\\\', 'step 13 must not carry a doubled backslash (Git Bash from a native Windows process halves it)')
      .lacks('requirements_addressed', 'step 13 must not read a field the plan format does not have')
      .lacks(/\bgrep\b/, "step 13 must not grep plan files' raw lines")
      .lacks('*-PLAN.md', 'step 13 must not glob root plan files (the live plan set comes from phase.list-plans)')
      .has('only if it equals a `PLAN_REQS` line exactly', 'step 2 must count a requirement as covered only on an exact line match')
      // #7290: step 14 would skip 13a-13e (decision coverage, STATE.md, ROADMAP, commit, post-planning gates).
      .has('→ Proceed to step 13a.', 'a fully covered phase must go on with step 13a');
  },
};
