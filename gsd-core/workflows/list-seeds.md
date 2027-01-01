@~/.claude/gsd-core/references/response-language-directive.md

<purpose>
List captured seeds for browsing and audit, with an optional status filter. Read-only — never mutates seeds.
</purpose>

<required_reading>
Read all files referenced by the invoking prompt's execution_context before starting.
</required_reading>

<process>

<step name="load_seeds">
Load seed context. An optional status filter (`dormant`, `active`, `triggered`, or `closed` for seeds closed with `/gsd:capture --seed --close`) may follow `--list-seeds`.

```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
_GSD_TXT=$(printf '%s' "$GSD_ARGS" | tr '\r\n\t' '   ' | sed -E -e 's/(^|[[:space:]])--batch[[:space:]]+[0-9]+([[:space:]]|$)/\1--batch\2/g' -e 's/(^|[[:space:]])["'\'']?--((ws["'\'']?|wave|force-mvp-gate|prd|ingest|ingest-format|granularity|max-cycles|on-escalation)(=|[[:space:]]+)|[A-Za-z-]+=)("([^"\\]|\\.)*"|'\''[^'\'']*'\''|[^[:space:]]+)/ /g')
STATUS_FILTER=$(printf '%s\n' "$_GSD_TXT" | tr -s ' ' '\n' | grep -v -e '^-' -e '^$' | head -n 1)
case "$STATUS_FILTER" in \"*\"|\'*\') STATUS_FILTER=${STATUS_FILTER#?}; STATUS_FILTER=${STATUS_FILTER%?} ;; esac
[[ -z "$STATUS_FILTER" || "$STATUS_FILTER" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || { printf 'ERROR: not a status filter: %s\n' "$STATUS_FILTER" >&2; exit 1; }
SEEDS=$(gsd_run list-seeds ${STATUS_FILTER:+"$STATUS_FILTER"}) || exit
if [[ "$SEEDS" == @file:* ]]; then SEEDS=$(cat "${SEEDS#@file:}"); fi
```

The block reads the filter token from the arguments itself; with none, no filter is passed. Never write typed text into the block.

Extract from the JSON: `count`, `seeds[]` (each has `seed_id`, `status`, `scope`, `trigger_when`, `planted`, `title`, and the outcome fields `outcome_kind`, `outcome_ref`, `outcome`, which are empty strings unless the seed is closed), and `summary` (a `{ status: count }` map).
</step>

<step name="empty_case">
If `count` is 0:
```
No seeds found.

Plant one with /gsd:capture --seed "<forward-looking idea>".
```
(If a status filter was given and nothing matched, say so: `No seeds with status "<filter>".`) Exit.
</step>

<step name="render_table">
Render the seeds as a table, sorted by `seed_id` (already sorted by the tool). Truncate `trigger_when` and `title` to keep the table readable.

```
Seeds

---
ID        Status     Scope    Trigger                  Title
SEED-001  dormant    large    when websockets land     Real-time collaboration
SEED-006  triggered  medium   MILE-04 planning         Remove legacy auth crates
SEED-009  closed     small    when search lands        Fuzzy search  → promoted to PLAT-17

---
<count> seeds  (<summary rendered as "N status" pairs, e.g. "1 dormant, 1 triggered">)
```

Then offer next actions as plain text (no mutation here):
```
- /gsd:capture --seed --enrich <ID>   enrich a seed with trigger, why, and scope
- /gsd:capture --list-seeds <status>  filter by status
- /gsd:capture --seed --close <ID> --promoted <REQ-ID> | --built <PHASE> | --dropped "<why>"   close a seed whose idea was acted on
```
</step>

</process>

<success_criteria>
- [ ] Seeds listed with ID, status, scope, trigger, and title
- [ ] Status filter applied when provided
- [ ] Empty / no-match case handled with guidance
- [ ] Summary line shows total and per-status counts
- [ ] No seed files were modified (read-only)
</success_criteria>
