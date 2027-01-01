# Semantic Knowledge-Base Recall via MemPalace

Loaded by `gsd-debugger` via `@-include` from the `knowledge_base_protocol`
Matching Logic. Replaces keyword-overlap matching with **semantic recall** so a
prior session that resolved "requests hang under load" surfaces for a new "API
times out when many users connect" — same root cause, no shared keywords.

## Why this exists

The knowledge base's self-noted limitation was explicit: *"Matching is keyword
overlap, not semantic similarity."* Keyword overlap only fires on lexical
coincidence — the highest-value recalls (same root cause, different wording)
are exactly the ones it misses, and its value decays as the corpus grows.

## The approach — reuse MemPalace, add no new infrastructure

Layer semantic recall on top of the existing knowledge base by **reusing
MemPalace** (the semantic-memory capability already in this environment) —
**without adding new embedding or vector infrastructure** (Choose Boring /
Zawinski: spend no new "innovation token" on a bespoke vector store the
debugger would own).

`.planning/debug/knowledge-base.md` remains the **durable plain-text source of
truth**; semantic recall is an additive layer over it, not a replacement.

## Write — index resolved sessions at archive

At `archive_session`, after appending the entry to `knowledge-base.md` (the KB
append + commit MUST succeed first — `knowledge-base.md` is the durable source
of truth; skip indexing on KB-write failure), **index the resolved session into
MemPalace**.

**Index the agent-authored `Resolution` summary — `root_cause(s)` + `fix` + the
Prevention `recurrence_guard` — NOT the raw user-supplied `Symptoms`.** The
Resolution is the post-investigation, agent-synthesized signal; indexing it
(rather than raw symptoms) excludes attacker-controlled prose from the
cross-session index and reduces secret/PII leakage. Even so, **redact
secret-shaped values** (API keys, bearer tokens, JWTs, passwords, credentials)
from the summary before indexing — a bug report's error string can echo a
secret, and MemPalace is a cross-session, cross-project store.

## Invocation (the agent has no MCP tools — use the CLI)

The `gsd-debugger` `tools:` frontmatter grants no MCP tools. Query and index
through the **Bash CLI** (the headless or autonomous path). Use `mempalace search`
to recall, and the matching index command on archive. If an
`mempalace_search(query, wing)` MCP tool is registered in the runtime, prefer it.
**Resolve the wing** from `config.mempalace.wing`. If it is not set, use the
`project_code` of the project. If that is not set, use the name of the project
folder. In a linked worktree, this is the folder in the main checkout. Each other
MemPalace integration uses the same order. The block reads the wing into a
variable.

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

```bash
: "${GSD_WS?}"
# The search text is data: nothing in this quoted heredoc runs. A line equal to the marker would end it early; an
# install gives the marker a random suffix, a plugin, Pi or source copy does not (ADR-4780).
IFS= read -rd '' GSD_TERM <<'GSD_TERM_END' || true
<symptoms>
GSD_TERM_END
GSD_TERM=${GSD_TERM%$'\n'}
WING=$(gsd_run query config-get mempalace.wing --raw --default "" ${GSD_WS:+--ws=${GSD_WS##* }}) || exit
case "$WING" in ''|null) WING=$(gsd_run query config-get project_code --raw --default "" ${GSD_WS:+--ws=${GSD_WS##* }}) || exit ;; esac
case "$WING" in ''|null) WING=$(gsd_run query init.resume --pick project_folder_name ${GSD_WS:+--ws=${GSD_WS##* }}) || exit ;; esac
case "$WING" in ''|null) echo "ERROR: the project folder is not known, so there is no MemPalace wing." >&2; exit 1 ;; esac
# After `--`, a text that starts with `-` is not read as an option.
[ -z "$GSD_TERM" ] || mempalace search --wing "$WING" -- "$GSD_TERM"
```

If the block stops, report the error and use keyword-overlap matching.

To index on archive, write the redacted `Resolution` summary into a Markdown file
in `.planning/.mempalace-stage/debug/`. Then run this block. It reads the wing
again, because each block runs in its own shell.

```bash
: "${GSD_WS?}"
WING=$(gsd_run query config-get mempalace.wing --raw --default "" ${GSD_WS:+--ws=${GSD_WS##* }}) || exit
case "$WING" in ''|null) WING=$(gsd_run query config-get project_code --raw --default "" ${GSD_WS:+--ws=${GSD_WS##* }}) || exit ;; esac
case "$WING" in ''|null) WING=$(gsd_run query init.resume --pick project_folder_name ${GSD_WS:+--ws=${GSD_WS##* }}) || exit ;; esac
case "$WING" in ''|null) echo "ERROR: the project folder is not known, so there is no MemPalace wing." >&2; exit 1 ;; esac
# #6266, #4700: the same route as the capture in commands/gsd/mempalace-capture.md.
STAGE=".planning/.mempalace-stage/debug"
mempalace daemon status >/dev/null 2>&1; PROBE=$?
if [ "$PROBE" = 0 ]; then
  mempalace mine "$STAGE" --wing "$WING" --daemon --background
else
  DIRECT=1; [ "$PROBE" = 2 ] && DIRECT=
  MINED=0
  for DELAY in 1 2 4; do
    mempalace mine "$STAGE" --wing "$WING" ${DIRECT:+--direct} && { MINED=1; break; }
    MRC=$?
    [ "$MRC" = 1 ] || break
    [ "$DELAY" = 4 ] || sleep "$DELAY"
  done
  [ "$MINED" = 1 ] || { [ "$MRC" = 1 ] && echo "MemPalace capture skipped — palace locked" || echo "MemPalace capture skipped — mine failed (exit $MRC)"; }
fi
```

If this block stops, report the error. The knowledge-base file on disk stays the source of truth.

## Read — query MemPalace at Phase 0

At Phase 0, **query MemPalace semantically with the current symptoms** and
surface the **top-k meaning-similar prior resolutions** as candidate
hypotheses. Each surfaced candidate flows into Evidence exactly as a
keyword-match candidate would — a hypothesis to test first, not a confirmed
diagnosis.

This catches the **same-root-cause / different-wording** case: a prior
"requests hang under load" resolution surfaces for "API times out when many
users connect" even though no keywords overlap.

## Graceful degradation — MemPalace absent

When MemPalace is unavailable (not installed, not configured, or the query
errors), **fall back to keyword-overlap matching** against
`knowledge-base.md`: extract nouns, error substrings, and **identifiers**
(function/variable names — often the highest-signal token) from
`Symptoms.errors` and `Symptoms.actual`, and scan each entry's `Error patterns`
field for **2+ token overlap (case-insensitive)**. The fallback is logged
(Kernighan — never a silent skip), and `knowledge-base.md` continues to be
written regardless, so no session is lost to a missing palace.

## Scope boundary (Zawinski's Law)

An additive recall layer over the existing knowledge base, reusing an existing
semantic-memory capability. Not a new command, not a vector database, not an
embedding pipeline the debugger owns. Where MemPalace is absent the debugger
behaves exactly as it did before this layer — keyword matching against the
plain-text knowledge base.
