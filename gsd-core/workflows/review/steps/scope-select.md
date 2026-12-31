# Plan selection (#4863)

Read by `review.md` step `gather_context` on every run, right after its argument-parsing block; `{run_dir}`
is the run directory that block created.

Select the plans this run reviews. `review-scope select` reads only `--plans`, `--gaps` and
`--unexecuted` from the arguments and writes the selection to `{run_dir}/.review-scope.json`:
`scope` (`full`, `plans`, `gaps`, `unexecuted` or `gaps+unexecuted`), `total` (live plans in the
phase), `plans` (the selected plans in phase order, each with `id`, `file`, absolute `path`, `rel` (the repo-relative POSIX path a prompt shows),
`gap_closure`, `executed`) and `excluded` (each skipped plan's `id` and `reason`). The candidate set
is the phase's live plans: root `*-PLAN.md` files and nested `plans/PLAN-NN.md` files, minus plans
marked superseded.

Paths from init and the review arguments reach the shell as data. The init JSON that `gather_context`
saved is read back here into small files in the run directory (`.phase-dir`, `.reviews-file`, `.phase-num`);
every later block reads those files, so no path from init is ever pasted into shell text.

```bash
RUN_DIR="{run_dir}"     # from the block above
node -e 'const fs=require("fs"),i=(()=>{try{return JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch(e){return null}})(),ph=(()=>{try{return JSON.stringify(fs.readFileSync(process.argv[2]+"/.phase-arg","utf8").slice(0,64))}catch(e){return "\"\""}})(),no=(m)=>{process.stderr.write("REVIEW_SCOPE_REFUSED: "+m+" No reviewer was dispatched.\n");process.exit(1)},ok=(v)=>typeof v==="string"&&v!==""&&!/[\u0000-\u001f\u007f]/.test(v);if(!i||typeof i!=="object")no("init.review returned no phase data (it failed, or --phase names no phase): check the --phase value and the init error above.");if(i.phase_dir==null||i.phase_dir==="")no("no phase directory exists for phase "+ph+" (an empty value means the current phase): check the --phase value.");if(!ok(i.phase_dir)||!ok(i.padded_phase)||!ok(i.phase_number))no("the phase directory or number from init is empty or holds a control character.");const w=(n,v)=>fs.writeFileSync(process.argv[2]+"/."+n,v);w("phase-dir",i.phase_dir);w("reviews-file",i.phase_dir+"/"+i.padded_phase+"-REVIEWS.md");w("phase-num",i.phase_number)' "${RUN_DIR}/.init.json" "$RUN_DIR" || exit 1
PHASE_DIR=$(cat "${RUN_DIR}/.phase-dir")
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
GSD_ARGS=$(printf '%s' "$GSD_ARGS" | tr '\t\r\n' '   ')
# Split the argument string into words with globbing off, so a `*` stays a literal word under bash
# and zsh alike (bash globs an unquoted command substitution; zsh does not).
set -o noglob
# shellcheck disable=SC2046 # splitting the argument string into words is the point; globbing is off
set -- $(printf '%s' "$GSD_ARGS")
set +o noglob
if ! gsd_run review-scope select --phase-dir "$PHASE_DIR" --raw -- "$@" > "${RUN_DIR}/.review-scope.json"; then
  rm -f "${RUN_DIR}/.review-scope.json"
  echo "REVIEW_SCOPE_REFUSED: the plan selection above cannot be honored; no reviewer was dispatched. Fix the --plans/--gaps/--unexecuted arguments and run again." >&2
  false
else
  node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const ids=s.plans.map((p)=>p.id);process.stdout.write("REVIEW_SCOPE: "+s.scope+", "+ids.length+" of "+s.total+" plans: "+(ids.join(", ")||"(none)")+"\n")' "${RUN_DIR}/.review-scope.json"
fi
```

**If this block prints `REVIEW_SCOPE_REFUSED`, stop the run here.** Relay the error above it
verbatim (it lists the valid plan ids) and do not continue to `build_prompt`: a review of a
different set of plans than the user named is not a review of what was asked for. A phase with no
plans at all and no scope flag is not refused: it continues as before, with no plan content and a
manifest that reads `Total plans in this review: 0`.
