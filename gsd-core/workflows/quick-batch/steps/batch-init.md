**Step 2b: Create a new batch (only when `$RESUME_BATCH_ID` is empty)**

Skip this step entirely if `$RESUME_BATCH_ID` is set (resume-mode.md owns
that path instead).

From the caller: `quick_dir`. Write its value into each block that reads it.

**Get the task list.** It has to lie in `.planning/`. `quick-batch create` reads
a relative path from there, so each block makes a path seen from the project root
absolute first, unless `.planning/` holds a file of that name.

Without a `--file <path>` or `--file=<path>` flag in `$ARGUMENTS` (those words
inside a list item are task text), the remaining, non-flag text IS the
inline task list (a bulleted/numbered list, ≥2 items — the same grammar
`parseTaskList` enforces). `quick-batch create` only accepts `--file`
(path-confined, same as `/gsd:quick-batch`'s own security posture), so first
make a file in the parent directory of `{quick_dir}` with this block:
```bash
TASK_FILE=$(mktemp "${quick_dir%/quick}/.quick-batch-task-list-XXXXXX") && echo "TASK_FILE=$TASK_FILE"
```

Write that text, verbatim, into the printed path with the Write tool (never into
shell code) and set `TASK_FILE` to the path. Then create the batch. A
`TASK_FILE` that is already set wins; with the flag, leave it unset and the block
takes the path from the arguments:

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
FILE_ARG=$(printf '%s' "$GSD_ARGS" | tr '\n' ' ' | sed -nE 's/(^|.*[[:space:]])--file([[:space:]]+|=)("([^"]*)"|'\''([^'\'']*)'\''|([^[:space:]]+)).*/\4\5\6/p')
TMP_LIST=""
# Only the list file made by the mktemp above is removed afterwards, never a file of the user's.
if [ -z "${TASK_FILE:-}" ]; then TASK_FILE=$FILE_ARG
elif [ "${TASK_FILE%/*}" = "${quick_dir%/quick}" ]; then case "${TASK_FILE##*/}" in .quick-batch-task-list-??????) TMP_LIST=$TASK_FILE ;; esac; fi
case "$quick_dir" in */.planning/*) ROOT_DIR=${quick_dir%/.planning/*} ;; *) ROOT_DIR=$PWD ;; esac
case "$TASK_FILE" in /* | [A-Za-z]:*) ;; *) if [ ! -f "$ROOT_DIR/.planning/$TASK_FILE" ] && [ -f "$ROOT_DIR/$TASK_FILE" ]; then TASK_FILE="$ROOT_DIR/$TASK_FILE"; fi ;; esac
: "${GSD_WS?}"
QB_CREATE_JSON=$(gsd_run quick-batch create --file "$TASK_FILE" --base-revision "$(git rev-parse HEAD)" --raw ${GSD_WS:+--ws=${GSD_WS##* }}) && QB_CREATE_RC=0 || QB_CREATE_RC=$?
if [ -n "$TMP_LIST" ]; then rm -f -- "$TMP_LIST"; fi
```

```bash
if [[ "$QB_CREATE_JSON" == @file:* ]]; then QB_CREATE_JSON=$(cat "${QB_CREATE_JSON#@file:}"); fi
```

**If `$QB_CREATE_RC` is non-zero:** the task list failed to parse (fewer than
2 items — row 2/12) or the dependency DAG was invalid. Print the CLI's error
message verbatim and STOP. Do not dispatch anything.

**Otherwise:** parse `$QB_CREATE_JSON` for `batchId` and `manifest` (every
item starts `pending`, wave `0` — no dependency/file-overlap signal exists
yet before planning; this is expected, not a bug, per the design's negative-
space note).

```bash
BATCH_ID=$(printf '%s' "$QB_CREATE_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).batchId??""))}catch{process.stdout.write("")}})')
BATCH_MANIFEST_JSON=$(printf '%s' "$QB_CREATE_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(JSON.stringify(j.manifest))}catch{process.stdout.write("")}})')
ITEM_COUNT=$(printf '%s' "$BATCH_MANIFEST_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(String(j.items.length))}catch{process.stdout.write("0")}})')
```

Report to user:
```
Creating quick batch ${BATCH_ID}: ${ITEM_COUNT} item(s).
Manifest: .planning/quick-batches/${BATCH_ID}/BATCH.json
```

Continue to Step 3 in `quick-batch.md`.
