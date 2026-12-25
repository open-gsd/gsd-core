# Planner Anti-Patterns and Specificity Examples

> Reference file for gsd-planner agent. Referenced by an `@` line.
> Where the install does not copy this text into the agent, it can be read from here when needed.

## Checkpoint Anti-Patterns

### Writing guidelines

**DO:** Automate everything before checkpoint, be specific ("Visit https://myapp.vercel.app" not "check deployment"), number verification steps, state expected outcomes.

**DON'T:** Ask human to do work Claude can automate, mix multiple verifications, place checkpoints before automation completes.

### Bad — Asking human to automate

```xml
<task type="checkpoint:human-action">
  <action>Deploy to Vercel</action>
  <instructions>Visit vercel.com, import repo, click deploy...</instructions>
</task>
```

**Why bad:** Vercel has a CLI. Claude should run `vercel --yes`. Never ask the user to do what Claude can automate via CLI/API.

### Bad — Too many checkpoints

```xml
<task type="auto">Create schema</task>
<task type="checkpoint:human-verify">Check schema</task>
<task type="auto">Create API</task>
<task type="checkpoint:human-verify">Check API</task>
```

**Why bad:** Verification fatigue. Users should not be asked to verify every small step. Combine into one checkpoint at the end of meaningful work.

### Good — Single verification checkpoint

```xml
<task type="auto">Create schema</task>
<task type="auto">Create API</task>
<task type="auto">Create UI</task>
<task type="checkpoint:human-verify">
  <what-built>Complete auth flow (schema + API + UI)</what-built>
  <how-to-verify>Test full flow: register, login, access protected page</how-to-verify>
</task>
```

### Bad — Mixing checkpoints with implementation

A plan should not interleave multiple checkpoint types with implementation tasks. Checkpoints belong at natural verification boundaries, not scattered throughout.

## Specificity Examples

| TOO VAGUE | JUST RIGHT |
|-----------|------------|
| "Add authentication" | "Add JWT auth with refresh rotation using jose library, store in httpOnly cookie, 15min access / 7day refresh" |
| "Create the API" | "Create POST /api/projects endpoint accepting {name, description}, validates name length 3-50 chars, returns 201 with project object" |
| "Style the dashboard" | "Add Tailwind classes to Dashboard.tsx: grid layout (3 cols on lg, 1 on mobile), card shadows, hover states on action buttons" |
| "Handle errors" | "Wrap API calls in try/catch, return {error: string} on 4xx/5xx, show toast via sonner on client" |
| "Set up the database" | "Add User and Project models to schema.prisma with UUID ids, email unique constraint, createdAt/updatedAt timestamps, run prisma db push" |

**Specificity test:** Could a different Claude instance execute the task without asking clarifying questions? If not, add more detail.

## Context Section Anti-Patterns

### Bad — Reflexive SUMMARY chaining

```markdown
<context>
@.planning/phases/01-foundation/01-01-SUMMARY.md
@.planning/phases/01-foundation/01-02-SUMMARY.md  <!-- Does Plan 02 actually need Plan 01's output? -->
@.planning/phases/01-foundation/01-03-SUMMARY.md  <!-- Chain grows, context bloats -->
</context>
```

**Why bad:** Plans are often independent. Reflexive chaining (02 refs 01, 03 refs 02...) wastes context. Only reference prior SUMMARY files when the plan genuinely uses types/exports from that prior plan or a decision from it affects the current plan.

### Good — Selective context

```markdown
<context>
@.planning/PROJECT.md
@.planning/STATE.md
@.planning/phases/01-foundation/01-01-SUMMARY.md  <!-- Uses User type defined in Plan 01 -->
</context>
```

## Scope Reduction Anti-Patterns

**Prohibited language in task actions:**
- "v1", "v2", "simplified version", "static for now", "hardcoded for now"
- "future enhancement", "placeholder", "basic version", "minimal implementation"
- "will be wired later", "dynamic in future phase", "skip for now"

If a decision from CONTEXT.md says "display cost calculated from billing table in impulses", the plan must deliver exactly that. Not "static label /min" as a "v1". If the phase is too complex, recommend a phase split instead of silently reducing scope.

## Comment-Text Discipline (HARD GATE)

> Enforced at plan-write time by `verify.plan-structure` (the `validate_plan` step). Issue #429.

When an `<acceptance_criteria>` or `<verify>` block uses a **negative grep** — `grep -c 'LITERAL' file == 0`, meaning "this literal must NOT appear in the file" — that same `LITERAL` must not appear verbatim anywhere in an `<action>` body. Verbatim code blocks, JSDoc samples, head-comment references, and "what NOT to do" illustrations get echoed into the file the executor writes, so the executor's commit-time gate fails on the *comment text*, not on a real code regression. The work is correct; the gate output is semantically wrong; the executor wastes cycles and learns to distrust the gate.

**The gate:** plan creation FAILS (error, `valid: false`) when a confidently-extracted (quoted) negative-grep literal also appears in an `<action>` block. When the grep literal is unquoted and cannot be extracted unambiguously, the gate WARNS instead of failing (so you still get the plan, with the risk surfaced).

This count form is for one file. Over a directory write `test -e dir && ! grep -rq 'LITERAL' dir`; several paths need one `test -e` each, because it checks only one (R1, planner-guidance.md).

### Bad — JSDoc sample echoes the forbidden literal

```xml
<task>
  <action>
    Add a `?from=` query param to the share link. Do NOT reintroduce the old
    `?from=` referrer hack the JSDoc warned about.   <!-- echoes ?from= -->
  </action>
  <verify><automated>grep -c '?from=' src/animal-detail.tsx == 0</automated></verify>
</task>
```

### Good — rephrase the comment by concept

```xml
<task>
  <action>
    Add the share-link query param. Do NOT reintroduce the legacy referrer hack.
  </action>
  <verify><automated>grep -c '?from=' src/animal-detail.tsx == 0</automated></verify>
</task>
```

### Allowlist escape hatch

When the literal MUST appear in the plan body verbatim — e.g. the plan documents the test file that exercises the gate itself, or the literal is part of the verification command's own grep regex — add a marker on its own line so the gate skips that literal:

```
<!-- planner-discipline-allow: ?from= -->
```

One marker per literal. The marker exempts only the exact literal it names.

### Comment filter by language

A count gate on a source file must drop that file's comments and nothing else. `grep -v '^#'` only drops a `#` in column 0, so it is wrong for every file whose comments are not all flush-left `#`: it counts `//`, ` * ` and indented `#` comments, and in C/C++ it drops `#include`/`#define` lines, which are code.

Run every pattern in this section, rule 1 and rule 2, under `LC_ALL=C` (`LC_ALL=C grep -cE '<pattern>' file`): the patterns are byte-class patterns, and the locale changes what they match. Under `C` a non-ASCII byte is neither alphanumeric nor whitespace, so `import Tokené` counts as `Token` and a line led by a non-breaking space is not matched (rule 1) or not dropped (rule 2); under a UTF-8 locale both reverse. Non-ASCII identifiers are therefore not told apart from ASCII ones.

1. **Prefer the anchored code construct.** Gate on the shape that proves the code, anchored at line start, not on a bare word: `^[[:space:]]*(import[[:space:]]|from[[:space:]]+[[:alnum:]_.]+[[:space:]]+import[[:space:]])([^#]*[^[:alnum:]_$#])?Token([^[:alnum:]_$]|$)`, `^[[:space:]]*#[[:space:]]*(include|import)[[:space:]]*[<"]([^">]*/)?Token\.h[>"]`, `^[[:space:]]*((public|private|protected|internal|abstract|final|open|sealed|data|export|static|default|partial|enum|case|inner|value)[[:space:]]+)*class[[:space:]]+Token([^[:alnum:]_$]|$)`. An anchored construct match narrows the count but does not eliminate prose matches: a docstring line or a marker-less block-comment body line that itself starts with the construct still counts, and an unanchored one (`class Token`) also counts `// class Token`. When such prose can sit in the file, end the pattern on a code-only token the prose lacks (`{`, `;`, `(`) or gate on a different artifact. The class example matches only the listed modifiers: name the language's own modifiers in a gate (an annotation such as `@Entity class Token` is not matched). The import example stops at a `#`, so a trailing `#` comment (`import x # Token removed`, `from a import *  # Token`) is not counted; it cannot stop at a `//` comment, so in a `//` language a trailing `// Token` on an import line still counts: end that gate on `;` or `"`.
2. **When a filter is needed, use the file's own comment syntax** (`LC_ALL=C grep -vE '<pattern>' file | grep -c token`):

- shell, Python, Ruby, Perl, R, YAML, TOML: `^[[:space:]]*#`
- C, C++, Objective-C: `^[[:space:]]*(//|/\*|\*([[:space:]]|/|$))`. Never strip `#` lines: preprocessor directives are code.
- Java, Kotlin, Scala, Swift, C#, PHP, Dart, JavaScript, TypeScript, Go, Rust: `^[[:space:]]*(//|/\*|\*([[:space:]]|/|$))`
- SQL, Lua, Haskell: `^[[:space:]]*--`

The `*` alternative drops only a `*` followed by whitespace, `/` or end of line (a block-comment continuation or close), so a pointer-dereference line such as `*Token = 0;` stays counted. Limitations, stated literally:

- A trailing comment (`x = 1  # Token`) is not removed.
- A block-comment line with no leading `*` is not removed, and neither is a multi-line comment of any other shape: Lua `--[[ ]]`, Haskell `{- -}`, SQL `/* */` bodies, Ruby `=begin`/`=end`, Perl POD, HTML/XML `<!-- -->`. HTML and XML have no line filter; use rule 1. In a Lua block comment the opening `--[[` line is dropped (it begins `--`) and every line inside the block is counted.
- A Python docstring or any multi-line string is code to a line filter, so its text is counted, except a string line that itself begins with the comment marker (`# Token` inside the string), which is dropped.
- A dereference written with a space after the star (`* Token = 0;`) is dropped as a comment continuation, and so is a line that begins `*/`. For the same reason any line that starts with `*` followed by whitespace (`    * Token`, a multiplication continued on the next line) is dropped, and so is a line that starts with a block comment followed by code (`/* x */ Token();`): both are false passes.
- The SQL/Lua/Haskell row drops only `--` lines; `/* */` and `{- -}` comments are counted, on one line or many.
- PHP also accepts `#` comments, but `#[...]` is an attribute (code); this filter does not strip `#` in PHP.

When the token can appear in one of these, use rule 1, which narrows the match to a construct but still counts a docstring or block-comment body line that starts with the same words; there, end the pattern on a code-only token or gate on a different artifact.

## Region-Scoped Negative Gates

> Surfaced at plan-write time by `verify.plan-structure` (the `validate_plan` step), WARN-level. Issue #968.

A **negative grep** — `! grep -Eq 'PAT' file` or `grep -c 'PAT' file == 0` — asserts a construct is absent. `grep` is file-scoped by nature: it has no notion of function or region. This breaks down when a phase splits one file across parallel tasks with legitimately opposite needs for the same construct in different regions:

- **Task A** bans the construct file-wide — a synchronous factory must not block on a refresh: `! grep -Eq 'await .*refresh' app/page.py`.
- **Task B** legitimately requires it elsewhere in the same file — a post-reindex handler must `await bridge.refresh()` to repopulate state.

Both occurrences are real, correct production code in different functions of one file. A file-wide negative grep cannot say "absent in function X, present in function Y", so the two gates are mutually unsatisfiable with a direct call — the executor is pushed into an indirection whose only purpose is to relocate the matched string out of the file (pure gate-appeasement, zero behaviour change). This is distinct from Comment-Text Discipline (#429): there is no comment echo and no allowlist helps — the construct must genuinely be present in one region and absent in another.

**The fix:** region-scope the negative gate so "absent in region X" stops implying "absent file-wide."

### Bad — file-wide ban unsatisfiable against a sibling's real code

```xml
<!-- Task A -->
<verify><automated>! grep -Eq 'await .*refresh' app/page.py</automated></verify>
<!-- Task B (same file, different function) -->
<action>Add a post-reindex handler in app/page.py that awaits bridge.refresh().</action>
<files>app/page.py</files>
```

Task B writing `await bridge.refresh()` trips Task A's file-wide gate, though both are correct.

### Good — scope the gate to the factory region

```xml
<!-- Task A: ban only inside the synchronous factory, not the whole file -->
<verify><automated>! awk '/^def make_page/,/^def /' app/page.py | grep -Eq 'await .*refresh'</automated></verify>
<!-- or a fixed line range -->
<verify><automated>! sed -n '12,40p' app/page.py | grep -Eq 'await .*refresh'</automated></verify>
```

The factory region is asserted clean; the reindex handler elsewhere in the same file keeps its required `await bridge.refresh()`. Both gates pass with no code restructuring. Prefer an AST/structural check or a focused unit test where region extraction is fragile.

### When the split is intentional and unavoidable

If region-scoping is genuinely impractical and the file split is intentional, suppress the warning with a marker naming the pattern:

```
<!-- planner-region-allow: await .*refresh -->
```

One marker per pattern. The marker exempts only the exact pattern it names. Prefer region-scoping over suppression.

## CLI Output Format Anchor Mismatch (#1478)

`pnpm ls vite | grep -E '^vite@7\.'` looks correct but silently fails. `pnpm ls` uses tree characters as line prefixes:
```
my-project@1.0.0
└── vite@7.3.5
```
Lines begin with `└──`, not `vite`. The `^` anchor matches line start, which is a tree character — the grep finds nothing.

**Bad:** `pnpm ls vite | grep -E '^vite@7\.'`
**Good:** `out=$(pnpm ls vite) && grep -E 'vite@7\.' <<<"$out"`
**Good (strict):** `out=$(pnpm ls vite) && grep -E '(└|├)── vite@7\.' <<<"$out"`

Same trap: `npm ls`, `yarn list`, `docker ps` column output, `kubectl get` table output.

## Fabricated Numeric Baselines (#1478)

Never emit `grep '714 tests'` or `grep '52 test files'` unless you ran the count command in this session. Model-recalled counts are stale from training.

**Bad:** `npm test 2>&1 | grep '714 passed'`
**Good:** `npm test`

## Error-Suppressing Fallbacks in Verify Gates (#1479)

`2>/dev/null || echo "0"` in an assignment that feeds a comparison converts any failure into a passing gate that measures nothing.

**Bad — both sides default to "0" when files are missing:**
```bash
EN_KEYS=$(jq 'keys | length' i18n/en.json 2>/dev/null || echo "0")
DE_KEYS=$(jq 'keys | length' i18n/de.json 2>/dev/null || echo "0")
[ "$EN_KEYS" = "$DE_KEYS" ] && echo "ok"
```
If files don't exist (wrong path, etc.), both sides become `"0"`. Comparison passes. Gate certifies parity while measuring nothing.

**Good — let failure propagate:**
```bash
EN_KEYS=$(jq 'keys | length' src/i18n/en.json)
DE_KEYS=$(jq 'keys | length' src/i18n/de.json)
[ "$EN_KEYS" = "$DE_KEYS" ] && echo "ok"
```

**Good — explicit guard:**
```bash
test -f src/i18n/en.json && test -f src/i18n/de.json || { echo "missing input files"; exit 1; }
```

**When `|| echo "default"` is acceptable:** only when absence is semantically the default AND the result is NOT used in a comparison that should detect absence.

## External Review Before PR Open (#4107)

Apply this ordering only when opening the PR is known to trigger automatic external review and the plan also has internal review lanes.

**Bad:**

```text
Wave 1: Open PR; automatic external review starts
Wave 2: Run internal review
Wave 3: Apply accepted fixes
```

The external reviewer spends its first pass on a diff the plan already expects to change.

**Good:**

```text
Wave 1: Run internal review
Wave 2: Apply accepted fixes
Wave 3: If applicable, re-check the open-time property; then immediately open PR
Wave 4+: Run post-open CI, external review, and tracking work
```

Nothing may intervene between an applicable re-check and the open. Post-open work may follow; "immediately" constrains only that gap. Opening-time properties do not justify an early PR.
