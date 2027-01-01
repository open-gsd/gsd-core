# Step: post_merge_gate

Post-merge build & test gate. Runs after all worktrees in a wave are merged
(parallel mode), or after the last plan completes (serial mode, or a wave
cross-AI delegation handled whole, #5966). Catches
cross-plan integration failures that individual worktree self-checks cannot
detect.

**Cadence — `workflow.post_merge_gate` (#5822):** `always` (the default) runs
both gates after every wave. `on_merge` skips the whole gate (the #6511 dependency
install and both gates) when `workflow.use_worktrees`
reads `false` (serial mode, where executors run on the main working tree and
step 5.5 merges no worktree branch) and `HEAD^2` does not resolve. The check
reads `workflow.use_worktrees`, not `ISOLATION`, so with that key on, both
gates run even where `ISOLATION` is `none`. Both keys are read when the gate
runs, so change `workflow.use_worktrees` between phases, not during one. The decision never
reads an executor's SUMMARY. Each block below makes it for itself and prints a
skip line naming the reason, so run both blocks as written.

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

**Step A — Build gate:**

```bash
: "${GSD_WS?}"
# #7875: the gate runs its commands through gsd_exec, so without the launchers it stops here.
if ! command -v gsd_run >/dev/null 2>&1 || ! command -v gsd_exec >/dev/null 2>&1; then echo "ERROR: gsd_run and gsd_exec are not defined here: the build gate did not run" >&2; exit 1; fi
# #5822: workflow.post_merge_gate=on_merge skips the whole gate, #6511's dependency install included, when
# workflow.use_worktrees reads false (read the way execute-phase reads it) and HEAD^2 does not resolve.
# post_merge_gate is read as JSON (no --raw), so a hand-edited array or a value with a trailing newline is not "on_merge".
POST_MERGE_GATE_JSON=$(gsd_run query config-get workflow.post_merge_gate --default always ${GSD_WS:+--ws=${GSD_WS##* }}) || exit
GATE_USE_WORKTREES=$(gsd_run query config-get workflow.use_worktrees --default true --raw ${GSD_WS:+--ws=${GSD_WS##* }}) || exit
if [ "$POST_MERGE_GATE_JSON" = '"on_merge"' ] && [ "$GATE_USE_WORKTREES" = "false" ] && ! git rev-parse -q --verify HEAD^2 >/dev/null 2>&1; then
  BUILD_EXIT=0
  echo "○ Post-merge build gate skipped (workflow.post_merge_gate=on_merge): workflow.use_worktrees=false (serial mode) and HEAD^2 does not resolve"
else
# #6511: the build and tests must see the merged dependencies, not the checkout's pre-merge install. When a lockfile
# changed between the pre-merge HEAD recorded by step 5.5 (by ready-wave-gate.md when the wave has a delegated plan) and HEAD, install from it first; a failed install is its own
# failure and the build and test gates are skipped, since their results would describe the environment, not the merge.
# gsd-handoff:begin dependency-reconcile
_GSD_HANDOFF="$( { git rev-parse --absolute-git-dir 2>/dev/null || echo "$PWD/.planning/tmp"; } )/gsd-handoff"; mkdir -p "$_GSD_HANDOFF"
rm -f "$_GSD_HANDOFF/install-failed"
PRE_MERGE_HEAD=$(cat "$_GSD_HANDOFF/pre-merge-head" 2>/dev/null || true)
case "$PRE_MERGE_HEAD" in -*) PRE_MERGE_HEAD="";; esac
if [ -n "$PRE_MERGE_HEAD" ] && [ -f package.json ] && git rev-parse --verify --quiet "${PRE_MERGE_HEAD}^{commit}" >/dev/null 2>&1; then
  # Both ends, and each step between them: a lockfile that changed and changed back can still need an install.
  LOCK_CHANGED=$(set -- package-lock.json npm-shrinkwrap.json pnpm-lock.yaml yarn.lock bun.lock bun.lockb
    {
      git diff --name-only "$PRE_MERGE_HEAD" HEAD -- "$@"
      git log --format= --name-only "$PRE_MERGE_HEAD..HEAD" -- "$@"
    } 2>/dev/null | sort -u | tr '\n' ' ' || true)
  if [ -n "$LOCK_CHANGED" ]; then
    INSTALL_CMD=$(gsd_run query resolve-package-manager install --cwd .) || exit
    if [ -n "$INSTALL_CMD" ]; then
      echo "⚙ Lockfile changed by this wave's merge (${LOCK_CHANGED}) — installing dependencies first: ${INSTALL_CMD}"
      gsd_exec run-with-timeout 300 -- bash -c "$INSTALL_CMD" 2>&1
      INSTALL_EXIT=$?
      if [ "${INSTALL_EXIT}" -ne 0 ]; then
        [ "${INSTALL_EXIT}" -eq 124 ] && echo "⚠ The dependency install did not finish within the 5-minute bound"
        echo "✗ Post-merge dependency install failed (exit code ${INSTALL_EXIT}) — the build and test gates are skipped: their results would describe the environment, not the merged code"
        : > "$_GSD_HANDOFF/install-failed"
        printf '.\n' >> "$_GSD_HANDOFF/wave-failures"  # one line per failed gate (#4915)
      fi
    fi
  fi
fi
: > "$_GSD_HANDOFF/pre-merge-head"   # consumed: a later wave records its own, a retry must not reinstall from a stale one
# gsd-handoff:end dependency-reconcile
# Resolve build command: configured command > Xcode > Makefile > language sniff
BUILD_CMD=$(gsd_run query config-get workflow.build_command --default "" --raw ${GSD_WS:+--ws=${GSD_WS##* }}) || exit
if [ -z "$BUILD_CMD" ]; then
  XCODEPROJ=$(shopt -s nullglob dotglob 2>/dev/null || setopt NULL_GLOB GLOB_DOTS; for d in ./*.xcodeproj ./*/*.xcodeproj; do if [ "${d#*/node_modules/}" = "$d" ]; then printf '%s\n' "$d"; fi; done 2>/dev/null | head -1)
  if [ -n "$XCODEPROJ" ]; then
    # Xcode project: get first scheme from xcodebuild -list -json
    XCODE_SCHEME=$(xcodebuild -list -json -project "$XCODEPROJ" 2>/dev/null | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('project',{}).get('schemes',[None])[0] or '')" 2>/dev/null || true)
    # #4784: a concrete simulator NAME is machine state, not project state — the
    # hardcoded 'iPhone 16' can never match on machines whose simulators were
    # never created. Resolve the first available iOS simulator (id= works for
    # both build and test); with none available, skip the Xcode gates loudly
    # instead of running commands that are guaranteed to fail. The sed takes the
    # LAST ≥8-char hex/dash parenthetical WITHOUT a $ anchor: real simctl lines
    # end in a (Shutdown)/(Booted) state suffix (often with trailing space), and
    # the state word is never in the hex class, so the UDID is always the last
    # in-class group even when the device name carries its own parentheses.
    XCODE_SIM=$(xcrun simctl list devices available 2>/dev/null | sed -n 's/.*(\([A-F0-9-]\{8,\}\)).*/\1/p' | head -1)
    if [ -z "$XCODE_SIM" ]; then
      echo "⚠ No available iOS Simulator found — skipping the Xcode build gate. Set workflow.build_command to run it anyway."
      BUILD_CMD=""
      XCODEPROJ=""
    else
      XCODE_DEST="id=$XCODE_SIM"
      # #4784 review F2: the command string is re-parsed by `bash -c`, so an
      # apostrophe in a repo/scheme name would terminate the quote (unbalanced-
      # quote failure; a crafted path shape reaches command injection). Escape
      # for the single-quoted span at the only boundary GSD owns.
      XCODEPROJ=$(printf '%s' "$XCODEPROJ" | sed "s/'/'\\\\''/g")
      XCODE_SCHEME=$(printf '%s' "$XCODE_SCHEME" | sed "s/'/'\\\\''/g")
    fi
    if [ -n "$XCODEPROJ" ] && [ -n "$XCODE_SCHEME" ]; then
      BUILD_CMD="xcodebuild build -project '$XCODEPROJ' -scheme '$XCODE_SCHEME' -destination '${XCODE_DEST}'"
    elif [ -n "$XCODEPROJ" ]; then
      BUILD_CMD="xcodebuild build -project '$XCODEPROJ' -destination '${XCODE_DEST}'"
    fi
  elif [ -f "Makefile" ] && grep -q "^build:" Makefile; then
    BUILD_CMD="make build"
  elif [ -f "Justfile" ] || [ -f "justfile" ]; then
    BUILD_CMD="just build"
  elif [ -f "Cargo.toml" ]; then
    BUILD_CMD="cargo build"
  elif [ -f "go.mod" ]; then
    BUILD_CMD="go build ./..."
  elif [ -f "pyproject.toml" ] || [ -f "requirements.txt" ]; then
    BUILD_CMD="python -m py_compile $(git -c core.quotePath=false grep --no-color --no-index --exclude-standard -l -z -e '' -- ':(glob)**/*.py' ':(exclude,glob).planning/**' ':(exclude,glob)node_modules/**' 2>/dev/null | tr '\0' '\n' | while IFS= read -r f; do if [ -f "$f" ]; then printf '%s\n' "$f"; fi; done | sed 's|^|./|' | head -20 | sed "s/'/'\\\\''/g; s/.*/'&'/" | tr '\n' ' ')"
  elif [ -f "package.json" ] && grep -q '"build"' package.json; then
    # #5346: the project's own package manager (packageManager field, then lockfile), npm if unresolved.
    BUILD_CMD=$(gsd_run query resolve-package-manager build --cwd .) || exit
    [ -n "$BUILD_CMD" ] || BUILD_CMD="npm run build"
    echo "⚠ Build command not configured — running this project's build script (${BUILD_CMD}). Set workflow.build_command to pin it."
  else
    BUILD_CMD=""
    echo "⚠ No build command detected — skipping build gate"
  fi
fi
# Run build with 5-minute timeout
BUILD_EXIT=0
if [ -f "$_GSD_HANDOFF/install-failed" ]; then
  echo "⚠ Post-merge build gate skipped — the dependency install failed (see above)"
elif [ -n "$BUILD_CMD" ]; then
  gsd_exec run-with-timeout 300 -- bash -c "$BUILD_CMD" 2>&1
  BUILD_EXIT=$?
  if [ "${BUILD_EXIT}" -eq 0 ]; then
    echo "✓ Post-merge build gate passed"
  elif [ "${BUILD_EXIT}" -eq 124 ]; then
    echo "⚠ Post-merge build gate timed out after 5 minutes"
  else
    echo "✗ Post-merge build gate failed (exit code ${BUILD_EXIT})"
    # gsd-handoff:begin wave-failure-record
    _GSD_HANDOFF="$( { git rev-parse --absolute-git-dir 2>/dev/null || echo "$PWD/.planning/tmp"; } )/gsd-handoff"; mkdir -p "$_GSD_HANDOFF"
    printf '.\n' >> "$_GSD_HANDOFF/wave-failures"  # one line per failed gate; a variable would not survive the next block (#4915)
    # gsd-handoff:end wave-failure-record
  fi
fi
fi # #5822 post_merge_gate
```

**If the block printed the `○` skip line:** report the build gate as skipped, not passed. `BUILD_EXIT` is 0, no dependency install ran and nothing was built → proceed to Test gate, which reads both keys again and decides for itself.

**If the dependency install failed (`✗ Post-merge dependency install failed`):** the block above recorded it in the wave-failure handoff file and skipped the build and test gates. Present the install output as its own failure — a lockfile or registry problem, not a code failure — and offer "Fix now" or "Continue" (same as step 5.8); do not present build or test output.

**If `BUILD_EXIT` is 0 and the block printed no `○` skip line (pass):** `✓ Build gate passed` → proceed to Test gate. (When the dependency install failed, the block printed `⚠ Post-merge build gate skipped` instead and no build ran: that is not a pass — the install failure above is the result. Nor is it a pass when the block printed `skipping build gate` or `skipping the Xcode build gate`.)

**If `BUILD_EXIT` is 124 (timeout):** Log warning, treat as non-blocking, continue to Test gate.

**If `BUILD_EXIT` is non-zero (build failure):** The block above has already recorded the failure in the cumulative wave-failure handoff file (same semantics as test failures; step 5.8 reads it). Present failure output and offer "Fix now" or "Continue" options (same as step 5.8).

**Step B — Test gate:**

```bash
: "${GSD_WS?}"
if ! command -v gsd_run >/dev/null 2>&1 || ! command -v gsd_exec >/dev/null 2>&1; then echo "ERROR: gsd_run and gsd_exec are not defined here: the test gate did not run" >&2; exit 1; fi
# #5822: Step A's check, made again here on a fresh read of both keys rather than read from a variable Step A set.
POST_MERGE_GATE_JSON=$(gsd_run query config-get workflow.post_merge_gate --default always ${GSD_WS:+--ws=${GSD_WS##* }}) || exit
GATE_USE_WORKTREES=$(gsd_run query config-get workflow.use_worktrees --default true --raw ${GSD_WS:+--ws=${GSD_WS##* }}) || exit
if [ "$POST_MERGE_GATE_JSON" = '"on_merge"' ] && [ "$GATE_USE_WORKTREES" = "false" ] && ! git rev-parse -q --verify HEAD^2 >/dev/null 2>&1; then
  TEST_EXIT=0
  echo "○ Post-merge test gate skipped (workflow.post_merge_gate=on_merge): workflow.use_worktrees=false (serial mode) and HEAD^2 does not resolve"
else
# Resolve test command: configured command > Xcode > Makefile > language sniff
TEST_CMD=$(gsd_run query config-get workflow.test_command --default "" --raw ${GSD_WS:+--ws=${GSD_WS##* }}) || exit
TEST_SKIP_REASON=""  # #7190: set by an arm with nothing to run; a skip is never reported as a pass
if [ -z "$TEST_CMD" ]; then
  XCODEPROJ=$(shopt -s nullglob dotglob 2>/dev/null || setopt NULL_GLOB GLOB_DOTS; for d in ./*.xcodeproj ./*/*.xcodeproj; do if [ "${d#*/node_modules/}" = "$d" ]; then printf '%s\n' "$d"; fi; done 2>/dev/null | head -1)
  if [ -n "$XCODEPROJ" ]; then
    # Xcode project: reuse scheme + simulator resolved above (or re-detect)
    if [ -z "${XCODE_SCHEME:-}" ]; then
      XCODE_SCHEME=$(xcodebuild -list -json -project "$XCODEPROJ" 2>/dev/null | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('project',{}).get('schemes',[None])[0] or '')" 2>/dev/null || true)
    fi
    # #4784: reuse the simulator resolved by the build gate; re-detect if this
    # block runs in a fresh shell. No simulator → skip loudly, same as Step A.
    if [ -z "${XCODE_SIM:-}" ]; then
      XCODE_SIM=$(xcrun simctl list devices available 2>/dev/null | sed -n 's/.*(\([A-F0-9-]\{8,\}\)).*/\1/p' | head -1)
    fi
    if [ -z "$XCODE_SIM" ]; then
      echo "⚠ No available iOS Simulator found — skipping the Xcode test gate. Set workflow.test_command to run it anyway."
      TEST_CMD=""
      TEST_SKIP_REASON="no available iOS Simulator"
      XCODEPROJ=""
    else
      XCODE_DEST="id=$XCODE_SIM"
      XCODEPROJ=$(printf '%s' "$XCODEPROJ" | sed "s/'/'\\\\''/g")
      XCODE_SCHEME=$(printf '%s' "$XCODE_SCHEME" | sed "s/'/'\\\\''/g")
    fi
    if [ -n "$XCODEPROJ" ] && [ -n "$XCODE_SCHEME" ]; then
      TEST_CMD="xcodebuild test -project '$XCODEPROJ' -scheme '$XCODE_SCHEME' -destination '${XCODE_DEST}'"
    elif [ -n "$XCODEPROJ" ]; then
      TEST_CMD="xcodebuild test -project '$XCODEPROJ' -destination '${XCODE_DEST}'"
    fi
  elif [ -f "Makefile" ] && grep -q "^test:" Makefile; then
    TEST_CMD="make test"
  elif [ -f "Justfile" ] || [ -f "justfile" ]; then
    TEST_CMD="just test"
  elif [ -f "package.json" ]; then
    # #5346: same resolver as the build gate.
    TEST_CMD=$(gsd_run query resolve-package-manager test --cwd .) || exit
    [ -n "$TEST_CMD" ] || TEST_CMD="npm test"
  elif [ -f "Cargo.toml" ]; then
    TEST_CMD="cargo test"
  elif [ -f "go.mod" ]; then
    TEST_CMD="go test ./..."
  elif [ -f "pyproject.toml" ] || [ -f "requirements.txt" ]; then
    TEST_CMD="python -m pytest -x -q --tb=short 2>&1 || uv run python -m pytest -x -q --tb=short"
  else
    TEST_SKIP_REASON="no test runner detected"
    echo "⚠ No test runner detected — skipping post-merge test gate"
  fi
fi
# #1857: normalize to a one-shot form (defeat vitest/jest watch mode) via the
# same shared normalize-test-command helper the regression gate uses, then bound
# with the configured timeout so a watch-mode runner cannot hang the gate.
TEST_CMD=$(gsd_run query normalize-test-command "$TEST_CMD" --cwd .) || exit
TEST_GATE_TIMEOUT=$(gsd_run query config-get workflow.test_gate_timeout --default 600 --raw ${GSD_WS:+--ws=${GSD_WS##* }}) || exit
# gsd-handoff:begin test-gate-run
_GSD_HANDOFF="$( { git rev-parse --absolute-git-dir 2>/dev/null || echo "$PWD/.planning/tmp"; } )/gsd-handoff"
TEST_EXIT=0
if [ -f "$_GSD_HANDOFF/install-failed" ]; then
  # The dependency install failed (already tallied): running the tests would only describe the environment (#6511).
  echo "⚠ Post-merge test gate skipped — the dependency install failed (see above)"
elif [ -n "${TEST_SKIP_REASON:-}" ]; then
  echo "○ Post-merge test gate skipped (${TEST_SKIP_REASON})"
else
  gsd_exec run-with-timeout "$TEST_GATE_TIMEOUT" -- bash -c "$TEST_CMD" 2>&1
  TEST_EXIT=$?
  if [ "${TEST_EXIT}" -eq 0 ]; then
    echo "✓ Post-merge test gate passed — no cross-plan conflicts"
  elif [ "${TEST_EXIT}" -eq 124 ]; then
    echo "⚠ POST-MERGE TEST GATE TIMED OUT after ${TEST_GATE_TIMEOUT}s — the runner did not exit, likely stuck in watch/dev mode (e.g. vitest without 'run'). Verify tests with a one-shot command (e.g. 'vitest run') or raise workflow.test_gate_timeout. For Xcode suites: xcodebuild collects a sysdiagnose into the .xcresult by default (~10 minutes on a passing suite) — add '-collect-test-diagnostics never' to the test command or raise workflow.test_gate_timeout."
  else
    echo "✗ Post-merge test gate failed (exit code ${TEST_EXIT})"
    # gsd-handoff:begin wave-failure-record
    _GSD_HANDOFF="$( { git rev-parse --absolute-git-dir 2>/dev/null || echo "$PWD/.planning/tmp"; } )/gsd-handoff"; mkdir -p "$_GSD_HANDOFF"
    printf '.\n' >> "$_GSD_HANDOFF/wave-failures"  # one line per failed gate; a variable would not survive the next block (#4915)
    # gsd-handoff:end wave-failure-record
  fi
fi
# gsd-handoff:end test-gate-run
fi # #5822 post_merge_gate
```

**If the block printed the `○` skip line:** report the test gate as skipped, not passed. `TEST_EXIT` is 0, no tests ran, and nothing was recorded in the wave-failure handoff file → continue to orchestrator tracking update.

**If `TEST_EXIT` is 0 and the block printed no `○` skip line (pass):** `✓ Post-merge test gate: {N} tests passed — no cross-plan conflicts` → continue to orchestrator tracking update. (The dependency-install skip line is not a pass either.)

**If `TEST_EXIT` is 124 (timeout):** The runner did not exit within the budget — surface the printed message clearly (watch/dev mode is the likely cause; #1857). Treated as non-blocking (a genuinely long suite may just need a larger `workflow.test_gate_timeout`), but it is NEVER silently ignored — the watch-mode cause is named so the user can fix it (one-shot command / `workflow.test_command` / larger timeout).

**If `TEST_EXIT` is non-zero (test failure):** The block above has recorded the failure in the cumulative wave-failure handoff file, which tracks
failures across waves (a shell counter cannot: every fenced block is its own shell, #4915). Subsequent waves should report:
`⚠ Note: ${WAVE_FAILURE_COUNT} prior wave(s) had test failures` (`WAVE_FAILURE_COUNT` is read from the handoff file, as in step 5.8 of `execute-phase.md`)
