@~/.claude/gsd-core/references/response-language-directive.md

# Reapply Local Patches Workflow

Invoked by `/gsd:update --reapply` (`commands/gsd/update.md`).

After a GSD update wipes and reinstalls files, this workflow merges user's previously saved local modifications back into the new version. Uses three-way comparison (pristine baseline, user-modified backup, newly installed version) to reliably distinguish user customizations from version drift.

**Critical invariant:** Every file in `gsd-local-patches/` was backed up because the installer's hash comparison detected it was modified. The workflow must NEVER conclude "no custom content" for any backed-up file — that is a logical contradiction. When in doubt, classify as CONFLICT requiring user review, not SKIP.

<process>

## Step 0: Parse interactive mode (#4435)

Read the arguments passed after `--reapply`:

- no `--interactive` → `INTERACTIVE_MODE=off` (the default; Step 4 runs exactly as before)
- bare `--interactive` or `--interactive=exceptions` → `INTERACTIVE_MODE=exceptions`
- `--interactive=all` → `INTERACTIVE_MODE=all`
- any other `--interactive=<value>` → STOP with: `unknown --interactive value '<value>' (expected exceptions or all)`. Do not reapply anything.

When the mode is not `off`, tell the user once, before the first prompt: on the first interactive run
for this install, `--interactive=all` is recommended, because the recommendations have not yet been
checked against this install's customizations.

**Text mode (`workflow.text_mode: true` in config or `--text` flag):** Set `TEXT_MODE=true` if `--text` is present in the arguments OR `workflow.text_mode` is `true`. When TEXT_MODE is active, replace every `AskUserQuestion` call with a plain-text numbered list and ask the user to type their choice number. This is required for non-Claude runtimes where `AskUserQuestion` is not available.

## Step 1: Detect backed-up patches

Check for local patches directory:

```bash
expand_home() {
  case "$1" in
    "~/"*) printf '%s/%s\n' "$HOME" "${1#~/}" ;;
    *) printf '%s\n' "$1" ;;
  esac
}

PATCHES_DIR=""

# Env overrides first — covers custom config directories used with --config-dir
if [ -n "$KILO_CONFIG_DIR" ]; then
  candidate="$(expand_home "$KILO_CONFIG_DIR")/gsd-local-patches"
  if [ -d "$candidate" ]; then
    PATCHES_DIR="$candidate"
  fi
elif [ -n "$KILO_CONFIG" ]; then
  candidate="$(dirname "$(expand_home "$KILO_CONFIG")")/gsd-local-patches"
  if [ -d "$candidate" ]; then
    PATCHES_DIR="$candidate"
  fi
elif [ -n "$XDG_CONFIG_HOME" ]; then
  candidate="$(expand_home "$XDG_CONFIG_HOME")/kilo/gsd-local-patches"
  if [ -d "$candidate" ]; then
    PATCHES_DIR="$candidate"
  fi
fi

if [ -z "$PATCHES_DIR" ] && [ -n "$OPENCODE_CONFIG_DIR" ]; then
  candidate="$(expand_home "$OPENCODE_CONFIG_DIR")/gsd-local-patches"
  if [ -d "$candidate" ]; then
    PATCHES_DIR="$candidate"
  fi
elif [ -z "$PATCHES_DIR" ] && [ -n "$XDG_CONFIG_HOME" ]; then
  candidate="$(expand_home "$XDG_CONFIG_HOME")/opencode/gsd-local-patches"
  if [ -d "$candidate" ]; then
    PATCHES_DIR="$candidate"
  fi
fi
# Installs made before #7019 sit beside this file; OpenCode's home is checked first.
if [ -z "$PATCHES_DIR" ] && [ -z "$OPENCODE_CONFIG_DIR" ] && [ -n "$OPENCODE_CONFIG" ]; then
  for candidate in "$HOME/.config/opencode/gsd-local-patches" "$(dirname "$(expand_home "$OPENCODE_CONFIG")")/gsd-local-patches"; do
    if [ -d "$candidate" ]; then
      PATCHES_DIR="$candidate"
      break
    fi
  done
fi

if [ -z "$PATCHES_DIR" ] && [ -n "$ANTIGRAVITY_CONFIG_DIR" ]; then
  candidate="$(expand_home "$ANTIGRAVITY_CONFIG_DIR")/gsd-local-patches"
  if [ -d "$candidate" ]; then
    PATCHES_DIR="$candidate"
  fi
fi

if [ -z "$PATCHES_DIR" ] && [ -n "$CODEX_HOME" ]; then
  candidate="$(expand_home "$CODEX_HOME")/gsd-local-patches"
  if [ -d "$candidate" ]; then
    PATCHES_DIR="$candidate"
  fi
fi

if [ -z "$PATCHES_DIR" ] && [ -n "$CLAUDE_CONFIG_DIR" ]; then
  candidate="$(expand_home "$CLAUDE_CONFIG_DIR")/gsd-local-patches"
  if [ -d "$candidate" ]; then
    PATCHES_DIR="$candidate"
  fi
fi

# Global install — detect runtime config directory defaults
if [ -z "$PATCHES_DIR" ]; then
  if [ -d "$HOME/.config/kilo/gsd-local-patches" ]; then
    PATCHES_DIR="$HOME/.config/kilo/gsd-local-patches"
  elif [ -d "$HOME/.config/opencode/gsd-local-patches" ]; then
    PATCHES_DIR="$HOME/.config/opencode/gsd-local-patches"
  elif [ -d "$HOME/.opencode/gsd-local-patches" ]; then
    PATCHES_DIR="$HOME/.opencode/gsd-local-patches"
  elif [ -d "$HOME/.gemini/antigravity/gsd-local-patches" ]; then
    PATCHES_DIR="$HOME/.gemini/antigravity/gsd-local-patches"
  # Legacy: a pre-#1928 Gemini CLI install put patches at ~/.gemini/gsd-local-patches.
  # That runtime is retired, but a stranded patches dir is still the user's work — probed
  # AFTER Antigravity so a live install always wins. This is a directory probe, not a
  # runtime home: nothing here assigns the retired runtime id.
  elif [ -d "$HOME/.gemini/gsd-local-patches" ]; then
    PATCHES_DIR="$HOME/.gemini/gsd-local-patches"
  elif [ -d "$HOME/.codex/gsd-local-patches" ]; then
    PATCHES_DIR="$HOME/.codex/gsd-local-patches"
  else
    PATCHES_DIR="$HOME/.claude/gsd-local-patches"
  fi
fi
# Local install fallback — check all runtime directories
if [ ! -d "$PATCHES_DIR" ]; then
  for dir in .config/kilo .kilo .config/opencode .opencode .agents .codex .claude; do
    if [ -d "./$dir/gsd-local-patches" ]; then
      PATCHES_DIR="./$dir/gsd-local-patches"
      break
    fi
  done
fi
```

Read `backup-meta.json` from the patches directory.

**If no patches found:**
```
No local patches found. Nothing to reapply.

Local patches are automatically saved when you run /gsd:update
after modifying any GSD workflow, command, or agent files.
```
Exit.

When patches were found, write the `PATCHES_DIR` value Step 1 settled on into this block and run it:

```bash
_GSD_SHIM_NAME="gsd-tools.cjs"; _GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"; GSD_TOOLS="${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"; _gsd_at() { for _p; do if [ -f "$_p" ]; then GSD_TOOLS="$_p"; return 0; fi; done; return 1; }; _gsd_main() { _G="$(git -C "$_GSD_RUNTIME_ROOT" worktree list --porcelain 2>/dev/null | LC_ALL=C sed -n '1s/^worktree //p')"; [ -n "$_G" ] || return 1; for _h in "" /.claude /.codex; do _gsd_at "$_G$_h/gsd-core/bin/$_GSD_SHIM_NAME" && return 0; done; return 1; }; _gsd_id_ok() { case "$("$1" runtime-identity --raw 2>/dev/null || true)" in '{"packageName":"@opengsd/gsd-core"'*'}') return 0;; *) return 1;; esac; }; _gsd_homes() { set -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/antigravity}" "$HOME/.gemini/antigravity-ide" "$HOME/.gemini/antigravity-cli" "${AUGMENT_CONFIG_DIR:-$HOME/.augment}" "${CLINE_CONFIG_DIR:-$HOME/.cline}" "${CODEBUDDY_CONFIG_DIR:-$HOME/.codebuddy}" "${CODEX_HOME:-$HOME/.codex}" "${COPILOT_CONFIG_DIR:-${COPILOT_HOME:-$HOME/.copilot}}" "${CURSOR_CONFIG_DIR:-$HOME/.cursor}" "${HERMES_HOME:-$HOME/.hermes}" "${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}" "${KIMI_CONFIG_DIR:-$HOME/.config/agents}" "$HOME/.agents" "${KIMI_CODE_HOME:-$HOME/.kimi-code}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${QWEN_CONFIG_DIR:-$HOME/.qwen}" "${TRAE_CONFIG_DIR:-$HOME/.trae}" "${WINDSURF_CONFIG_DIR:-$HOME/.codeium/windsurf}" "${ZCODE_CONFIG_DIR:-$HOME/.zcode}" "${GROK_AGENTS_HOME:-$HOME/.agents}"; for _h; do _gsd_at "$_h/gsd-core/bin/${_GSD_SHIM_NAME}" && return 0; done; return 1; }; if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.claude/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.codex/gsd-core/bin/${_GSD_SHIM_NAME}" || _gsd_main; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif _gsd_homes; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif unset -f gsd_run; _G="$(command -v gsd_run)"; [ -n "$_G" ] && _gsd_id_ok "$_G"; then GSD_TOOLS="$_G"; gsd_run() { "$GSD_TOOLS" "$@"; }; else echo "ERROR: gsd-tools.cjs not found at $GSD_TOOLS and no identity-proving gsd_run is on PATH. Run: npx -y @opengsd/gsd-core@latest --claude --local" >&2; exit 1; fi; GSD_IDENTITY_STATUS=unverified; _gsd_id_ok gsd_run && GSD_IDENTITY_STATUS=ok; export GSD_IDENTITY_STATUS; [ "$GSD_IDENTITY_STATUS" = ok ] || echo "WARNING: \"$GSD_TOOLS\" did not prove it is @opengsd/gsd-core - it is either a different package or an @opengsd/gsd-core older than the runtime-identity verb. See docs/how-to/diagnose-a-foreign-gsd-tools.md" >&2; if [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -n "${GSD_TOOLS:-}" ]; then printf "export PATH='%s':\"\$PATH\"\n" "${GSD_TOOLS%/*}" >> "$CLAUDE_ENV_FILE" 2>/dev/null || true; fi
CONFIG_DIR=$(dirname "$PATCHES_DIR")
gsd_run runtime-identity --raw >/dev/null 2>&1 || true
# The verifier is the one that ships beside the gsd-tools the resolver found (symlinks followed).
VERIFIER=""
if [ -n "${GSD_TOOLS:-}" ]; then VERIFIER=$(node -e 'const p=require("path");process.stdout.write(p.join(p.dirname(require("fs").realpathSync(process.argv[1])),"verify-reapply-patches.cjs"))' "$GSD_TOOLS"); fi
if [ -z "$VERIFIER" ] || [ ! -f "$VERIFIER" ]; then
  echo "ERROR: verify-reapply-patches.cjs not found beside ${GSD_TOOLS:-gsd-tools.cjs}. Run: npx -y @opengsd/gsd-core@latest" >&2
  exit 1
fi
echo "CONFIG_DIR=$CONFIG_DIR"
echo "VERIFIER=$VERIFIER"
```

Shell variables do not survive between blocks: write the printed `CONFIG_DIR` and `VERIFIER` values, and `PATCHES_DIR`, into each later block that reads them.

## Step 2: Determine baseline for three-way comparison

The quality of the merge depends on having a **pristine baseline** — the original unmodified version of each file from the pre-update GSD release. This enables three-way comparison:
- **Pristine baseline** (original GSD file before any user edits)
- **User's version** (backed up in `gsd-local-patches/`)
- **New version** (freshly installed after update)

Check for baseline sources in priority order:

### Option A: Pristine hash from backup-meta.json + git history (most reliable)
If the config directory is a git repository:
```bash
if git -C "$CONFIG_DIR" rev-parse --git-dir >/dev/null 2>&1; then
  HAS_GIT=true
fi
```
Set `file_path` to each backed-up file's relative path in turn, single-quoted, each `'` written `'\''`.

When `HAS_GIT=true`, use the `pristine_hashes` recorded in `backup-meta.json` to locate the correct baseline commit. For each file, iterate commits that touched it and find the one whose blob SHA-256 matches the recorded pristine hash:
```bash
# Get the expected pristine SHA-256 from backup-meta.json
PRISTINE_HASH=$(jq -r --arg f "${file_path}" '.pristine_hashes[$f] // empty' "$PATCHES_DIR/backup-meta.json")

BASELINE_COMMIT=""
if [ -n "$PRISTINE_HASH" ]; then
  # Walk commits that touched this file, pick the one matching the pristine hash
  while IFS= read -r commit_hash; do
    blob_hash=$(git -C "$CONFIG_DIR" show "${commit_hash}:${file_path}" 2>/dev/null | sha256sum | cut -d' ' -f1)
    if [ "$blob_hash" = "$PRISTINE_HASH" ]; then
      BASELINE_COMMIT="$commit_hash"
      break
    fi
  done < <(git -C "$CONFIG_DIR" log --format="%H" -- "${file_path}")
fi

# Fallback: if no pristine hash in backup-meta (older installer), use first-add commit
if [ -z "$BASELINE_COMMIT" ]; then
  BASELINE_COMMIT=$(git -C "$CONFIG_DIR" log --diff-filter=A --format="%H" -- "${file_path}" | tail -1)
fi
```
Extract the pristine version from the matched commit:
```bash
git -C "$CONFIG_DIR" show "${BASELINE_COMMIT}:${file_path}"
```

**Why this matters:** `git log --diff-filter=A` returns the commit that *first added* the file, which is the wrong baseline on repos that have been through multiple GSD update cycles. The `pristine_hashes` field in `backup-meta.json` records the SHA-256 of the file as it existed in the pre-update GSD release — matching against it finds the correct baseline regardless of how many updates have occurred.

### Option B: Pristine snapshot directory
Check if a `gsd-pristine/` directory exists alongside `gsd-local-patches/`:
```bash
PRISTINE_DIR="$CONFIG_DIR/gsd-pristine"
```
If it exists, the installer saved pristine copies at install time. Use these as the baseline. Both the deterministic verifier and the installer's preserve-check resolve each file's snapshot at its canonical path first and, when that misses, by the SHA-256 recorded in `pristine_hashes` — so a snapshot stored at a legacy path (for example, without the `gsd-core/` prefix an earlier release dropped) is still found and, on the next update, relocated to its canonical path (#4145). When no snapshot resolves under `gsd-pristine/`, the deterministic verifier additionally falls back to Option A's git-history walk itself (read-only, same recorded-hash match), which is what keeps Step 5a coverage non-zero on multi-version updates where the hash-validated regeneration had nothing it could promote (#4135).

### Option C: No baseline available (two-way fallback)
If neither git history nor pristine snapshots are available, fall back to two-way comparison — but with **strengthened heuristics** (see Step 3).

## Step 3: Show patch summary

```
## Local Patches to Reapply

**Backed up from:** v{from_version}
**Current version:** {read VERSION file}
**Files modified:** {count}
**Merge strategy:** {three-way (git) | three-way (pristine) | two-way (enhanced)}

| # | File | Status |
|---|------|--------|
| 1 | {file_path} | Pending |
| 2 | {file_path} | Pending |
```

## Step 4: Merge each file

### Step 4 pre-flight: classify superseded customizations (#4136)

Before merging anything, run the deterministic classifier. It computes, per backed-up file,
whether the user's added lines (diff of the backup against the hash-validated pristine
baseline) are ALREADY present verbatim in the newly installed version — i.e. upstream
adopted the customization. That is the only ground on which the `Incorporated` status
below is valid. Never conclude `Incorporated` from a signature line, a heading, or general
resemblance: the classifier excludes structural/trivial lines and requires every
significant user-added line to be present, because a false `Incorporated` silently retires
a live customization.

```bash
PRISTINE_DIR="${CONFIG_DIR}/gsd-pristine"

# Build args as a bash array so paths with spaces survive expansion intact.
CLASSIFY_ARGS=(
  --patches-dir "$PATCHES_DIR"
  --config-dir  "$CONFIG_DIR"
)
if [ -d "$PRISTINE_DIR" ]; then
  CLASSIFY_ARGS+=(--pristine-dir "$PRISTINE_DIR")
fi
CLASSIFY_ARGS+=(--classify --json)

# Informational: exits 0. The binding gate is Step 5a's post-merge verification run.
CLASSIFY_OUTPUT="$(node "$VERIFIER" "${CLASSIFY_ARGS[@]}")"
INCORPORATED_FILES="$(echo "$CLASSIFY_OUTPUT" | node -e "const d=JSON.parse(require('fs').readFileSync('/dev/stdin','utf8'));(d.incorporated_files||[]).forEach(f=>process.stdout.write(f+'\n'))")"
```

**For every file in `INCORPORATED_FILES`:**

- **Do NOT merge it. Do NOT re-apply its diff.** Leave the newly installed file exactly as
  shipped — the user's customization is already in it. Re-grafting the diff onto a version
  that already contains it duplicates the content (both copies run; a stale graft can
  contradict a richer native upstream step that replaced it).
- Report the per-file status `Incorporated` — "Already in upstream v{version}" — in the
  Step 3 summary and the Step 7 report.
- No Hunk Verification Table rows are required for these files (nothing was merged); the
  classifier's structured output is the evidence. If EVERY backed-up file is Incorporated,
  still emit the table with a header row and a single note line naming the incorporated
  files, so the Step 5b absent-table halt is not tripped. Step 5a passes these files
  without special-casing — every user-added line is present in the untouched install.
- This is what ends the re-graft cycle: because the installed file stays identical to what
  the release ships, the next update's hash comparison no longer flags it as modified, and
  the file drops out of `gsd-local-patches/` on the next cycle.

Files NOT in `INCORPORATED_FILES` — reported `needs_merge` (with the lines still missing
from the new version) or `unknown` (no confirmable pristine baseline) — take the normal
merge paths below, unchanged. If the classifier cannot run at all (e.g. it exits
non-zero), fall back to merging every file as before; never report `Incorporated` without the
classifier's structured confirmation.

### Step 4 interactive review (#4435) — only when `INTERACTIVE_MODE` is not `off`

Verbatim matching cannot see an edit that upstream adopted in different words, an edit whose
surrounding stock text upstream rewrote, or an edit whose anchor lines upstream deleted. Interactive
mode shows each user edit (hunk) and lets the USER decide. Present and gate: the tool recommends,
the user decides, and nothing is retired without the user's answer.

```bash
DECISIONS_FILE="$(mktemp "${TMPDIR:-/tmp}/gsd-reapply-decisions.XXXXXX")"
HUNKS_ARGS=(
  --patches-dir "$PATCHES_DIR"
  --config-dir  "$CONFIG_DIR"
)
if [ -d "$PRISTINE_DIR" ]; then
  HUNKS_ARGS+=(--pristine-dir "$PRISTINE_DIR")
fi
HUNKS_ARGS+=(--hunks --json)

# Informational: exits 0. Each hunk carries hunk_hash, kind, stock_lines, user_lines,
# recommendation (keep | retire | review), reasons, and exception (true/false).
HUNKS_OUTPUT="$(node "$VERIFIER" "${HUNKS_ARGS[@]}")"
```

The decisions file lives in a temp directory, never inside `gsd-local-patches/`, because the
Step 5a gate treats every file in that directory as a backed-up patch.

For each file in `HUNKS_OUTPUT.files`, for each hunk:

- `INTERACTIVE_MODE=all`: present EVERY hunk.
- `INTERACTIVE_MODE=exceptions`: present only hunks with `exception: true`. Every other hunk is kept
  without asking. Print one summary line for each:
  `kept without review: {file} hunk {hunk_id}: "{first user line, truncated to 60 chars}"`.

Presenting a hunk means asking the user one question (`AskUserQuestion`, or under TEXT_MODE a
plain-text numbered list the user answers by number) that shows:

- **Stock text:** `stock_lines` (or "(none — your lines were inserted)" when empty)
- **Your text:** `user_lines` (or "(none — you deleted the stock text)" when empty)
- **Recommendation:** `recommendation`, with `reasons` explained in plain words:
  `already_upstream` (the shipped file already has it), `partially_upstream` (only some of it is
  there), `region_changed_upstream` (upstream also changed this spot, for example by rewording it),
  `anchor_orphaned` (the lines it sat between are gone), `baseline_unconfirmed` (no verified
  pre-update copy, so read the whole file), `diff_too_large` (the file changed too much to split it
  into separate edits)
- Options: **Keep** (graft it), **Retire** (drop it; keep upstream's text), **Rewrite** (the user
  supplies replacement text, which is applied instead)

Write a decision entry only from the user's answer to that hunk's question. Never write `retire` or
`rewrite` for a hunk the user was not asked about, and never pick an answer on the user's behalf,
even when the recommendation is `retire`. A hunk kept without review in `exceptions` mode is
recorded as `keep`. Record each answer in `DECISIONS_FILE` as JSON:

```json
{ "decisions": [ { "file": "<file>", "hunk_hash": "<hunk_hash>", "disposition": "keep|retire|rewrite" } ] }
```

A `rewrite` entry must also carry `"replacement_lines": [...]` — exactly the lines the user supplied.
The Step 5a gate then requires those lines to be present in the merged file, so a rewrite is verified
like any kept edit. `keep` and `retire` entries never carry `replacement_lines`.

Shell variables do not survive between separate command invocations. Write `INTERACTIVE_MODE` and the
`DECISIONS_FILE` path down when you set them, and set both again in the same command that runs the
Step 5a verifier.

Then merge each file with the paths below, applying only `keep` hunks and the user's replacement
text for `rewrite` hunks. A file whose hunks were all retired is left exactly as installed and
reported `Incorporated` ("Retired by user decision"). A file with some hunks retired is reported
`Merged` with "{N} hunk(s) retired by user decision".

For each file in `backup-meta.json`:

1. **Read the backed-up version** (user's modified copy from `gsd-local-patches/`)
2. **Read the newly installed version** (current file after update)
3. **If available, read the pristine baseline** (from git history or `gsd-pristine/`)

### Three-way merge (when baseline is available)

Compare the three versions to isolate changes:
- **User changes** = diff(pristine → user's version) — these are the customizations to preserve
- **Upstream changes** = diff(pristine → new version) — these are version updates to accept

**Merge rules:**
- Sections changed only by user → apply user's version
- Sections changed only by upstream → accept upstream version
- Sections changed by both → flag as CONFLICT, show both, ask user
- Sections unchanged by either → use new version (identical to all three)
- User-added content already present verbatim in the new version → already incorporated
  upstream — do NOT re-apply it (the file-level outcome is `Incorporated` when ALL
  user-added content is thus present, as determined by the Step 4 pre-flight classifier)

### Two-way merge (fallback when no baseline)

When no pristine baseline is available, use these **strengthened heuristics**:

**CRITICAL RULE: Every file in this backup directory was explicitly detected as modified by the installer's SHA-256 hash comparison. "No custom content" is never a valid conclusion.**

For each file:
a. Read both versions completely
b. Identify ALL differences, then classify each as:
   - **Mechanical drift** — path substitutions (e.g. `/Users/xxx/.claude/` → `$HOME/.claude/`), variable additions (`${GSD_WS}`, `${AGENT_SKILLS_*}`), error handling additions (`|| true`)
   - **User customization** — added steps/sections, removed sections, reordered content, changed behavior, added frontmatter fields, modified instructions

c. **If ANY differences remain after filtering out mechanical drift → those are user customizations. Merge them.**
d. **If ALL differences appear to be mechanical drift → still flag as CONFLICT.** The installer's hash check already proved this file was modified. Ask the user: "This file appears to only have path/variable differences. Were there intentional customizations?" Do NOT silently skip.

### Git-enhanced two-way merge

When the config directory is a git repo but the pristine install commit can't be found, use commit history to identify user changes:
```bash
# Find non-update commits that touched this file
git -C "$CONFIG_DIR" log --oneline --no-merges -- "{file_path}" | grep -v "gsd:update\|gsd-update\|GSD update\|gsd-install"
```
Each matching commit represents an intentional user modification. Use the commit messages and diffs to understand what was changed and why.

4. **Write merged result** to the installed location

### Post-merge verification

After writing each merged file, verify that user modifications survived the merge:

1. **Line-count check:** Count lines in the backup and the merged result. If the merged result has fewer lines than the backup minus the expected upstream removals, flag for review.
2. **Hunk presence check:** For each user-added section identified during diff analysis, search the merged output for at least the first significant line (non-blank, non-comment) of each addition. Missing signature lines indicate a dropped hunk.
3. **Report warnings inline** (do not block):
   ```
   ⚠ Potential dropped content in {file_path}:
     - Missing hunk near line {N}: "{first_line_preview}..." ({line_count} lines)
     - Backup available: {patches_dir}/{file_path}
   ```
4. **Produce a Hunk Verification Table** — one row per hunk per file. This table is **mandatory output** and must be produced before Step 5 can proceed. Format:

   | file | hunk_id | signature_line | line_count | verified |
   |------|---------|----------------|------------|----------|
   | {file_path} | {N} | {first_significant_line} | {count} | yes |
   | {file_path} | {N} | {first_significant_line} | {count} | no |

   - `hunk_id` — sequential integer per file (1, 2, 3…)
   - `signature_line` — first non-blank, non-comment line of the user-added section
   - `line_count` — total lines in the hunk
   - `verified` — `yes` if the signature_line is present in the merged output, `no` otherwise

5. **Track verification status** — add to per-file report: `Merged (verified)` vs `Merged (⚠ {N} hunks may be missing)`

6. **Report status per file:**
   - `Merged` — user modifications applied cleanly (show summary of what was preserved)
   - `Conflict` — user reviewed and chose resolution
   - `Incorporated` — user's modification was already adopted upstream (only valid when pristine baseline confirms this — determined exclusively by the Step 4 pre-flight classifier's `incorporated_files`, never by inspection)

**Never report `Skipped — no custom content`.** If a file is in the backup, it has custom content.

## Step 5: Hunk Verification Gate

Two layered gates. Both must pass before proceeding to cleanup.

### 5a: Deterministic verifier (binding gate, #2969)

Run the deterministic verifier script. Do NOT rely solely on the free-text `verified: yes/no` Hunk Verification Table from Step 4 — bug #2969 traced repeated false-positive `verified: yes` reports to that table being filled in without an actual content-presence check. The script performs the check structurally and exits non-zero on any miss.

Run the verifier as a child process (the script ships under `gsd-core/bin/`, beside `gsd-tools.cjs`; `VERIFIER` is the path Step 1 printed):

```bash
PRISTINE_DIR="${CONFIG_DIR}/gsd-pristine"

# Build args as a bash array so paths with spaces survive expansion intact
# (string-concat + unquoted expansion would split incorrectly on whitespace).
VERIFY_ARGS=(
  --patches-dir "$PATCHES_DIR"
  --config-dir  "$CONFIG_DIR"
)
if [ -d "$PRISTINE_DIR" ]; then
  VERIFY_ARGS+=(--pristine-dir "$PRISTINE_DIR")
fi
# #4435: hunks the user retired or rewrote are excused only through the recorded,
# hash-bound decisions. A decision whose hunk no longer matches exits 2 (stale).
if [ "$INTERACTIVE_MODE" != "off" ] && [ -s "$DECISIONS_FILE" ]; then
  VERIFY_ARGS+=(--decisions "$DECISIONS_FILE")
fi
VERIFY_ARGS+=(--json)

# Capture stdout (the structured JSON report) separately from stderr so that
# Node warnings, deprecation notices, or stack traces do not corrupt the
# JSON parse downstream. Stderr is preserved on the controlling terminal
# for operator visibility.
VERIFY_OUTPUT="$(node "$VERIFIER" "${VERIFY_ARGS[@]}")"
VERIFY_STATUS=$?
```

**Step 5a: drift check** — even when `VERIFY_STATUS` is 0, the report may signal that one or more files were skipped due to pristine-snapshot drift (Bug #3657) or a missing baseline (Bug #934). Parse the JSON and check:

```bash
DRIFTED_COUNT="$(echo "$VERIFY_OUTPUT" | node -e "const d=JSON.parse(require('fs').readFileSync('/dev/stdin','utf8'));process.stdout.write(String(d.drifted||0))")"
DRIFTED_FILES="$(echo "$VERIFY_OUTPUT"  | node -e "const d=JSON.parse(require('fs').readFileSync('/dev/stdin','utf8'));(d.drifted_files||[]).forEach(f=>process.stdout.write(f+'\n'))")"
NO_BASELINE_COUNT="$(echo "$VERIFY_OUTPUT" | node -e "const d=JSON.parse(require('fs').readFileSync('/dev/stdin','utf8'));process.stdout.write(String(d.no_baseline||0))")"
NO_BASELINE_FILES="$(echo "$VERIFY_OUTPUT" | node -e "const d=JSON.parse(require('fs').readFileSync('/dev/stdin','utf8'));(d.no_baseline_files||[]).forEach(f=>process.stdout.write(f+'\n'))")"
BASELINE_COVERED="$(echo "$VERIFY_OUTPUT" | node -e "const d=JSON.parse(require('fs').readFileSync('/dev/stdin','utf8'));process.stdout.write(String(d.baseline_covered||0))")"
CHECKED_COUNT="$(echo "$VERIFY_OUTPUT" | node -e "const d=JSON.parse(require('fs').readFileSync('/dev/stdin','utf8'));process.stdout.write(String(d.checked||0))")"
```

**Baseline coverage headline (#4135)** — BEFORE any pass/fail statement, print the coverage
N-of-M line. A run where 12 of 13 files were not diff-verified must never present the same way
as a fully-verified one:

```text
Baseline coverage: {BASELINE_COVERED} of {CHECKED_COUNT} file(s) verified against a pristine
baseline ({CHECKED_COUNT - BASELINE_COVERED} unverified)
```

The verifier also reports this on every run (JSON field `baseline_covered`; the human summary
leads with the same line). Operators who want the gate itself to fail on low coverage (cautious
environments) pass the opt-in strict flag when invoking the verifier:
`--min-baseline-coverage <fraction between 0 and 1>` — below the threshold the verifier exits
with code 3 (a real content failure still exits 1 and outranks it). Without the flag the
default advisory posture is unchanged.

**If `NO_BASELINE_COUNT` is greater than 0**, emit an advisory warning (non-blocking — the gate still exits 0 for these files). Do NOT halt:

```text
ADVISORY: {NO_BASELINE_COUNT} file(s) could not be diff-verified because no pristine
baseline exists on disk despite a hash being recorded in backup-meta.json (Bug #934:
the installer discarded the only pristine candidate because it was from a newer release).
These files were skipped rather than false-failed; their user customisations may or
may not have survived the merge.

Unverified files:
  {each path in NO_BASELINE_FILES, one per line, indented two spaces}

Recommended: manually inspect each file above and confirm your customisations survived.
```

**If `DRIFTED_COUNT` is greater than 0**, STOP and report to the user, then set `DRIFT_DETECTED=true` and halt — do not proceed to 5b or cleanup:

```text
HALT: {DRIFTED_COUNT} file(s) were skipped by the deterministic verifier because the
gsd-pristine/ snapshot on disk does not match the hash recorded in backup-meta.json
(pristine drift — the snapshot was refreshed to a newer GSD version after the backup
was captured).  These files were NOT diff-verified; their user customisations may or
may not have survived the merge.

Drifted files:
  {each path in DRIFTED_FILES, one per line, indented two spaces}

Resolve before re-running:
  (a) Re-anchor the pristine snapshot to the version recorded in backup-meta.json, or
  (b) Restore the affected file(s) from backup and re-merge manually:
        cp {patches_dir}/{file} {installed_path}  # then re-apply customisations
  (c) If the upstream changes are acceptable, update the backup-meta.json
      pristine_hashes entry for each drifted file to the current on-disk hash, then
      re-run /gsd:update --reapply to re-verify with the refreshed baseline.

Then re-run /gsd:update --reapply to re-verify.
```

```bash
DRIFT_DETECTED=true
# Abort — subsequent steps must not execute when drift is unresolved.
exit 1
```

**If `VERIFY_STATUS` is non-zero**, STOP and report to the user, parsing the JSON output:

```text
ERROR: {failures} file(s) failed deterministic post-merge verification (#2969 gate).

The verifier compared user-added lines (computed from the diff between
the backup and the pristine baseline) against the merged installed file.
Lines listed below are present in the backup but absent from the merged result.

For each failed file:
  {file}
    missing: {first significant missing line, up to 5 per file}
    backup:  {patches_dir}/{file}

Resolve before proceeding:
  (a) Re-merge the missing content into the installed file by hand, or
  (b) Restore from backup: cp {patches_dir}/{file} {installed_path}

Then re-run /gsd:update --reapply to re-verify.
```

Do not proceed to cleanup until the verifier exits 0.

**If `VERIFY_STATUS` is 2 and stderr names a `stale decision`** (#4435), a recorded answer no longer
matches its hunk because the backup or baseline changed after the user saw it. STOP, discard
`DECISIONS_FILE`, and re-run `/gsd:update --reapply --interactive` so the user decides on the current
text. Never edit the decisions file to make it match.

When decisions were passed, the JSON report carries `decisions.retired` — every hunk excused by a
user `retire` or `rewrite` decision. Before Step 6, show the user this list (file, hunk id,
disposition) and ask them to confirm that each one is a decision they made. The gate can prove that a
decision matches the exact text that was shown, but not who made it, so the user's confirmation of
this list is the final check. If the user disowns any entry, restore that hunk from the backup and
re-run Step 5a without it. List each confirmed entry in the Step 7 report.

**Only when `VERIFY_STATUS` is 0** (or when all files had zero significant user-added lines, which the verifier reports as `Failures: 0`) may execution continue to gate 5b.

### 5b: Hunk Verification Table review (advisory gate, #1999)

The Hunk Verification Table produced in Step 4 must also be reviewed before proceeding. This is advisory after the script gate but is preserved as a defense-in-depth check — if the script ever has a bug or the pristine baseline is unavailable, the table-based gate still catches obvious regressions.

**If the Hunk Verification Table is absent** (Step 4 silently produced nothing), STOP and report:

```
ERROR: Hunk Verification Table is missing — Step 4 did not produce it.
The deterministic verifier (5a) may still have passed, but a missing table
means post-merge verification was not fully completed. Rerun
/gsd:update --reapply to retry with full verification.
```

A missing table absent from the workflow output cannot bypass this gate.

**If any row in the Hunk Verification Table shows `verified: no`**, STOP and report:

```
ERROR: {N} hunk(s) failed Step 5b verification — content may have been dropped during merge.

Unverified hunks:
  {file} hunk {hunk_id}: signature line "{signature_line}" not found in merged output

The backup is preserved at: {patches_dir}/{file}
Review the merged file manually, then either:
  (a) Re-merge the missing content by hand, or
  (b) Restore from backup: cp {patches_dir}/{file} {installed_path}
```

Do not proceed to cleanup until both gates (5a and 5b) pass.

**Why both gates?** 5a (the script) is the binding gate — it does the actual substring check structurally and cannot be shortcut by the LLM. 5b (the table review) is the advisory gate — it provides a redundant safety net via the Step 4 prose summary, ensuring that even a script regression or absent pristine baseline cannot silently allow a `verified: no` row to slip past, nor can a missing table go unnoticed. Layered gates favour false-positive halts (recoverable) over silent successes on lost content (unrecoverable).

## Step 6: Cleanup option

If `DECISIONS_FILE` was created (#4435), delete it now: `rm -f "$DECISIONS_FILE"`.

Ask user:
- "Keep patch backups for reference?" → preserve `gsd-local-patches/`
- "Clean up patch backups?" → remove `gsd-local-patches/` directory

## Step 7: Report

```
## Patches Reapplied

| # | File | Result | User Changes Preserved |
|---|------|--------|----------------------|
| 1 | {file_path} | Merged | Added step X, modified section Y |
| 2 | {file_path} | Incorporated | Already in upstream v{version} |
| 3 | {file_path} | Conflict resolved | User chose: keep custom section |

{count} file(s) updated. Your local modifications are active again.
```

</process>

<success_criteria>
- [ ] All backed-up patches processed — zero files left unhandled
- [ ] No file classified as "no custom content" or "SKIP" — every backed-up file is definitionally modified
- [ ] Three-way merge used when pristine baseline available (git history or gsd-pristine/)
- [ ] User modifications identified and merged into new version
- [ ] Superseded customizations classified `Incorporated` by the deterministic pre-flight classifier (pristine-confirmed) and not re-grafted
- [ ] Conflicts surfaced to user with both versions shown
- [ ] With `--interactive`, every presented hunk was decided by the user (never by the agent), retired/rewritten hunks were passed to the Step 5a gate through the hash-bound decisions file, and each retirement is listed in the report
- [ ] Status reported for each file with summary of what was preserved
- [ ] Post-merge verification checks each file for dropped hunks and warns if content appears missing
</success_criteria>
