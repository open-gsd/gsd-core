**Step 4.5: Discussion phase (only when `$DISCUSS_MODE`)**

Skip this step entirely if NOT `$DISCUSS_MODE`.

From the caller: `quick_id`. Write its value into each block that reads it. Write the parent command's original argument string in place of `$ARGUMENTS` (#4772).

**Annotated `discuss:pre` (ADR-6178 D2):** runs before the first question. A resumed run skips these hooks.
<!-- gsd:quick-cell host=quick point=discuss:pre kinds=step,gate mode=discuss -->
<!-- gsd:quick-cell host=quick point=discuss:pre kinds=contribution into=orchestrator mode=discuss -->
```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
QUICK_RESUMED=""; case "$GSD_ARGS" in resume[[:space:]]*) QUICK_RESUMED=true;; esac # ADR-6178 D2: a resumed run dispatches no annotated hook
QUICK_MODES=""; for _m in discuss research validate; do case " $GSD_ARGS " in *[[:space:]]--"$_m"[[:space:]]*|*[[:space:]]--full[[:space:]]*) QUICK_MODES="${QUICK_MODES:+$QUICK_MODES,}$_m";; esac; done; QUICK_MODES="${QUICK_MODES:-none}" # ADR-6178 D3: the resolved mode set
QUICK_DISCUSS_PRE_JSON=""; [ -n "$QUICK_RESUMED" ] || QUICK_DISCUSS_PRE_JSON=$(gsd_run loop render-hooks discuss:pre ${GSD_WS:+--ws=${GSD_WS##* }} --context quick --quick "${quick_id}" --quick-modes "$QUICK_MODES" --raw) || { echo "ERROR: annotated discuss:pre hooks cannot be given task ${quick_id}; stop per Gate stop (ADR-6178 D3)." >&2; exit 1; }
printf 'QUICK_MODES=%s\n%s\n' "$QUICK_MODES" "$QUICK_DISCUSS_PRE_JSON"
```

Read `QUICK_DISCUSS_PRE_JSON` (empty when skipped). First take each active entry with `kind == "contribution"` and `into == "orchestrator"` into your own context, behind one `<quick_context>` block holding `quickContext` as JSON. Use its `fragment.inline` verbatim plus its resolved `configValues`. Then, in registry order and before you identify the gray areas, dispatch every `kind == "step"` hook and evaluate every `kind == "gate"` hook per @~/.claude/gsd-core/references/loop-hook-dispatch.md "Quick tasks". Give a command step or query gate `--quick "${quick_id}" --quick-modes "${QUICK_MODES}"` in place of `--phase`. Give a skill, agent or agent-verdict gate the envelope's `quickContext`. A gate that stops the task, or a failed render above, follows **Gate stop (ADR-6178 D2):** in Step 6 of `quick.md`.

Display banner:
```
### GSD ► DISCUSSING QUICK TASK

◆ Surfacing gray areas for: ${DESCRIPTION}
```

**4.5a. Identify gray areas**

Analyze `$DESCRIPTION` to identify 2-4 gray areas — implementation decisions that would change the outcome and that the user should weigh in on.

Use the domain-aware heuristic to generate phase-specific (not generic) gray areas:
- Something users **SEE** → layout, density, interactions, states
- Something users **CALL** → responses, errors, auth, versioning
- Something users **RUN** → output format, flags, modes, error handling
- Something users **READ** → structure, tone, depth, flow
- Something being **ORGANIZED** → criteria, grouping, naming, exceptions

Each gray area should be a concrete decision point, not a vague category. Example: "Loading behavior" not "UX".

**4.5b. Present gray areas**

```
AskUserQuestion(
  header: "Gray Areas",
  question: "Which areas need clarification before planning?",
  options: [
    { label: "${area_1}", description: "${why_it_matters_1}" },
    { label: "${area_2}", description: "${why_it_matters_2}" },
    { label: "${area_3}", description: "${why_it_matters_3}" },
    { label: "All clear", description: "Skip discussion — I know what I want" }
  ],
  multiSelect: true
)
```

If the user selects "All clear", skip 4.5c and 4.5d and go to 4.5e. No CONTEXT.md is written.

**4.5c. Discuss selected areas**

For each selected area, ask 1-2 focused questions via AskUserQuestion:

```
AskUserQuestion(
  header: "${area_name}",
  question: "${specific_question_about_this_area}",
  options: [
    { label: "${concrete_choice_1}", description: "${what_this_means}" },
    { label: "${concrete_choice_2}", description: "${what_this_means}" },
    { label: "${concrete_choice_3}", description: "${what_this_means}" },
    { label: "You decide", description: "Claude's discretion" }
  ],
  multiSelect: false
)
```

Rules:
- Options must be concrete choices, not abstract categories
- Highlight recommended choice where you have a clear opinion
- If user selects "Other" with freeform text, switch to plain text follow-up (per questioning.md freeform rule)
- If user selects "You decide", capture as Claude's Discretion in CONTEXT.md
- Max 2 questions per area — this is lightweight, not a deep dive

Collect all decisions into `$DECISIONS`.

**4.5d. Write CONTEXT.md**

Write `${QUICK_DIR}/${quick_id}-CONTEXT.md` using the standard context template structure:

```markdown
# Quick Task ${quick_id}: ${DESCRIPTION} - Context

**Gathered:** ${date}
**Status:** Ready for planning

<domain>
## Task Boundary

${DESCRIPTION}

</domain>

<decisions>
## Implementation Decisions

### ${area_1_name}
- ${decision_from_discussion}

### ${area_2_name}
- ${decision_from_discussion}

### Claude's Discretion
${areas_where_user_said_you_decide_or_areas_not_discussed}

</decisions>

<specifics>
## Specific Ideas

${any_specific_references_or_examples_from_discussion}

[If none: "No specific requirements — open to standard approaches"]

</specifics>

<canonical_refs>
## Canonical References

${any_specs_adrs_or_docs_referenced_during_discussion}

[If none: "No external specs — requirements fully captured in decisions above"]

</canonical_refs>
```

Note: Quick task CONTEXT.md omits `<code_context>` and `<deferred>` sections (no codebase scouting, no phase scope to defer to). Keep it lean. The `<canonical_refs>` section is included when external docs were referenced — omit it only if no external docs apply.

Report: `Context captured: ${QUICK_DIR}/${quick_id}-CONTEXT.md`

**4.5e. Close the discussion**

**Annotated `discuss:post` (ADR-6178 D2):** runs once after the discussion, also after "All clear", when no CONTEXT.md exists. A resumed run skips these hooks.
<!-- gsd:quick-cell host=quick point=discuss:post kinds=step,gate mode=discuss -->
```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
QUICK_RESUMED=""; case "$GSD_ARGS" in resume[[:space:]]*) QUICK_RESUMED=true;; esac # ADR-6178 D2: a resumed run dispatches no annotated hook
QUICK_MODES=""; for _m in discuss research validate; do case " $GSD_ARGS " in *[[:space:]]--"$_m"[[:space:]]*|*[[:space:]]--full[[:space:]]*) QUICK_MODES="${QUICK_MODES:+$QUICK_MODES,}$_m";; esac; done; QUICK_MODES="${QUICK_MODES:-none}" # ADR-6178 D3: the resolved mode set
QUICK_DISCUSS_POST_JSON=""; [ -n "$QUICK_RESUMED" ] || QUICK_DISCUSS_POST_JSON=$(gsd_run loop render-hooks discuss:post ${GSD_WS:+--ws=${GSD_WS##* }} --context quick --quick "${quick_id}" --quick-modes "$QUICK_MODES" --raw) || { echo "ERROR: annotated discuss:post hooks cannot be given task ${quick_id}; stop per Gate stop (ADR-6178 D3)." >&2; exit 1; }
printf 'QUICK_MODES=%s\n%s\n' "$QUICK_MODES" "$QUICK_DISCUSS_POST_JSON"
```

In registry order, dispatch every `kind == "step"` hook and evaluate every `kind == "gate"` hook from `QUICK_DISCUSS_POST_JSON` per @~/.claude/gsd-core/references/loop-hook-dispatch.md "Quick tasks". Give a command step or query gate `--quick "${quick_id}" --quick-modes "${QUICK_MODES}"` in place of `--phase`. Give a skill, agent or agent-verdict gate the envelope's `quickContext`. A gate that stops the task, or a failed render above, follows **Gate stop (ADR-6178 D2):** in Step 6 of `quick.md`.

After "All clear", continue with Step 5. Otherwise continue with the next stage.
