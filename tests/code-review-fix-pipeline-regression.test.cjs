// allow-test-rule: source-text-is-the-product (see #3190)
// The workflow .md IS the product: its embedded bash/node snippets are loaded
// and executed verbatim by the agent host at runtime. Testing that the deployed
// commit-fix step exports the env var its own inline `node -e` body reads, and
// that the docs commit stages the converged REVIEW.md alongside REVIEW-FIX.md
// (#3190), and alone when the fix report is invalid or missing (#5527),
// asserts the deployed contract — not an implementation detail. There is no
// runtime API that exposes these inlined snippets; the text IS the spec.
//
// Pattern mirrors tests/code-review-pipeline-regression.test.cjs: a behavioral
// run of the inline parser body (via process-seam) PLUS docs-parity on the
// workflow text. See .gsd/bug/fix-3190-code-review-fix-auto-rewrite-review/.

'use strict';

const { describe, test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runNode, runGit, runHook, requireExited, assertSeamExit } = require('./helpers/process-seam.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { createSkipUnless, platformSkip, skipUnless } = require('./helpers/bash-probe.cjs');
const { span, runBash } = require('./helpers/doc-bash-span.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const {
  GIT_TIMEOUT_MS, SEAM_DEFAULT_TIMEOUT_MS,
} = require('./helpers/timeouts.cjs');

// Every real-git fixture below runs under no developer or system git config (core.hooksPath,
// status.showUntrackedFiles), so the stub, the fence and the real CLI see the same git settings.
const GIT_CONFIG_OFF = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull };
const T6_GIT_ENV = isolatedEnv({ home: os.tmpdir(), override: GIT_CONFIG_OFF });
const T6_OPTS = { env: T6_GIT_ENV };
const T6_GIT_OPTS = { timeoutMs: GIT_TIMEOUT_MS, env: T6_GIT_ENV };
// The fence is POSIX bash: bash on PATH and not win32 (same gate as the property test).
const { posixBashSkip } = require('./helpers/posix-bash-gate.cjs');
const BASH_SKIP = posixBashSkip();
// zsh runs the same POSIX fence, so win32 skips first. Only the macOS lane provides zsh (the Linux
// CI image has none), so other hosts skip by platform; on darwin a missing zsh fails the file at
// load under CI or GSD_REQUIRE_BASH_TOOLS and skips announced elsewhere.
const ZSH_SKIP = BASH_SKIP || (process.platform !== 'darwin'
  ? platformSkip('zsh behavior tests run on the macOS lane')
  : createSkipUnless()('zsh'));

// The cleanup fence's own outcome variables, printed after it runs: tests read these typed values
// instead of matching the prose the fence echoes. Unset variables read as UNSET.
const OUTCOME_PROBE = 'printf "\\n@@OUTCOME=%s|%s|%s|%s@@" "${BACKUP_ACTION-UNSET}" '
  + '"${BACKUP_COMMIT-UNSET}" "${BACKUP_SKIP_HINT-UNSET}" "${BACKUP_HINT-UNSET}"';
const readOutcome = (stdout) => {
  const [action, commit, skipHint, hint] = /@@OUTCOME=(.*)@@/.exec(stdout)[1].split('|');
  return { action, commit, skipHint, hint };
};

// The lane-evidence fences run documented bash blocks: announce a skip, fail under CI.
const SKIP_BASH_BLOCK = skipUnless('bash', 'node');

const lines = require('./helpers/lines.cjs');

// Extract the bash fence out of a named <step>, so a test can RUN it rather than grep it.
// Line-scanned rather than matched with a multiline regex: an ad-hoc fence regex trips
// local/no-adhoc-markdown-parsing, and a bare \n against readFileSync content trips
// local/no-crlf-fragile-split (Windows autocrlf yields \r\n). Same shape as bashFences() in
// tests/code-review-pipeline-regression.test.cjs, which solved this first.
function stepFences(src, name) {
  const open = src.indexOf(`<step name="${name}">`);
  assert.notStrictEqual(open, -1, `step "${name}" not found`);
  const close = src.indexOf('</step>', open);
  const lines = src.slice(open, close).replace(/\r\n/g, '\n').split('\n');
  const fences = [];
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (start === -1 && /^```bash\s*$/.test(lines[i])) { start = i + 1; continue; }
    if (start !== -1 && /^```\s*$/.test(lines[i])) { fences.push(lines.slice(start, i).join('\n')); start = -1; }
  }
  assert.ok(fences.length > 0, `step "${name}" carries no bash fence`);
  return fences;
}
const stepFence = (src, name) => stepFences(src, name)[0];
const laneSandbox = require('./helpers/lane-sandbox.cjs');
// The helper loads lane-evidence.cjs (new in this PR) so a tree without it still loads this file.
const { persistLaneEvidence, readLaneEvidence, laneStatePath } = laneSandbox.laneEvidence;
const {
  createTempDir, createTempGitProject, cleanup, TOOLS_PATH, runGsdTools, runGsdToolsCaptured,
} = require('./helpers.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { findDispatchCallSpans } = require('../bin/install.js');

const ROOT = path.resolve(__dirname, '..');
const WORKFLOW_PATH = path.join(ROOT, 'gsd-core', 'workflows', 'code-review-fix.md');

// ---------------------------------------------------------------------------
// The FIX_REPORT frontmatter validator body, mirrored from code-review-fix.md's
// commit_fix_report HAS_STATUS inline `node -e` script. If those lines change,
// this must be updated in tandem (the docs-parity assertions below catch a
// mismatch at the env-name level).
//
// Bug (#3190): the deployed workflow launches this body with REVIEW_PATH
// exported but the body reads process.env.FIX_REPORT_PATH — so at runtime the
// readFileSync throws and HAS_STATUS silently becomes "". The behavioral tests
// below prove the BODY is sound when FIX_REPORT_PATH is wired, and that the
// mis-wiring is the sole failure mode.
// ---------------------------------------------------------------------------
const VALIDATOR_BODY = `
  const fs = require('fs');
  const content = fs.readFileSync(process.env.FIX_REPORT_PATH, 'utf-8');
  const match = content.replace(/\\r\\n/g, '\\n').match(/^---\\n([\\s\\S]*?)\\n---/);
  if (match && /status:/.test(match[1])) { console.log('valid'); } else { console.log('invalid'); }
`;

const VALID_FIX_REPORT = [
  '---',
  'status: all_fixed',
  'findings_in_scope: 3',
  'fixed: 3',
  'skipped: 0',
  'iteration: 2',
  '---',
  '',
  'All findings resolved across 2 iterations.',
].join('\n');

/** Slice the workflow text of a single <step name="...">…</step> region. */
function stepRegion(src, name) {
  const open = src.indexOf(`<step name="${name}">`);
  assert.notStrictEqual(open, -1, `step "${name}" not found in workflow`);
  const close = src.indexOf('</step>', open);
  assert.notStrictEqual(close, -1, `step "${name}" has no closing </step>`);
  return src.slice(open, close + '</step>'.length);
}

// Mirrors `query commit MSG [--files F...] [--files-removed F...] --raw` (src/commands.cts
// cmdCommit, proven against the real CLI by T6i): --files paths missing on disk are SKIPPED
// (#2014); only --files-removed stages a deletion, and a path there still on disk prints "failed"
// before any commit (staging_failed); an empty scoped diff prints "nothing"; the commit is scoped
// to the named paths (-- <paths>), so an unrelated pre-staged file is never swept in (#2112). A
// stub that `git add`s everything would mask a deletion routed through --files. A call that names
// no path at all is unscoped and sweeps in all of .planning/, which the fence's guard prevents.
const REAL_COMMIT_BODY = ' local msg="$3"; shift 3; local m="" n=0 a=() r=() p=();'
  + ' while [ $# -gt 0 ]; do case "$1" in --files) m=a;; --files-removed) m=r;; --raw) m="";;'
  + ' *) [ -n "$m" ] && n=1; if [ "$m" = a ] && [ -e "$1" ]; then a+=("$1");'
  + ' elif [ "$m" = r ]; then r+=("$1"); fi;; esac; shift; done;'
  + ' if [ "$n" = 0 ] && [ -e .planning ]; then a=(.planning/); fi;'
  + ' for f in ${r[@]+"${r[@]}"}; do [ -e "$f" ] && { echo failed; return 0; }; done;'
  + ' if [ ${#a[@]} -gt 0 ]; then git add -- "${a[@]}"; p+=("${a[@]}"); fi;'
  + ' if [ ${#r[@]} -gt 0 ]; then git rm -q --cached --ignore-unmatch -- "${r[@]}";'
  + ' p+=("${r[@]}"); fi;'
  + ' if [ ${#p[@]} -eq 0 ] || git diff --cached --quiet -- "${p[@]}"; then'
  + ' echo nothing; return 0; fi;'
  + ' git commit -q -m "$msg" -- "${p[@]}" && git rev-parse --short HEAD; }';

describe('#3190 — code-review-fix --auto REVIEW.md commit + FIX_REPORT_PATH env wiring', () => {
  // -------------------------------------------------------------------------
  // Criterion 3 — behavioral: the validator body correctly detects a valid
  // status field WHEN the env var it reads is actually exported.
  // -------------------------------------------------------------------------
  test('T1 — validator body prints "valid" for a well-formed REVIEW-FIX.md when FIX_REPORT_PATH is set', () => {
    const dir = createTempDir();
    const report = path.join(dir, '05-REVIEW-FIX.md');
    fs.writeFileSync(report, VALID_FIX_REPORT, 'utf8');
    try {
      const res = runNode(['-e', VALIDATOR_BODY], {
        env: { ...process.env, FIX_REPORT_PATH: report },
      });
      assert.strictEqual(res.exitCode, 0, `validator should exit 0; stderr:\n${res.stderr}`);
      assert.strictEqual(res.stdout.trim(), 'valid');
    } finally {
      cleanup(dir);
    }
  });

  // -------------------------------------------------------------------------
  // Criterion 3 — behavioral bug demo: the SAME body, with FIX_REPORT_PATH
  // unset (exactly what today's `REVIEW_PATH=`-only export produces in the
  // subshell), throws inside readFileSync → stdout is empty → HAS_STATUS="" →
  // the "invalid frontmatter — Not committing" branch fires unconditionally.
  // This proves the env-name coupling is load-bearing and that the body is not
  // the culprit.
  // -------------------------------------------------------------------------
  test('T2 — validator body does NOT print "valid" when FIX_REPORT_PATH is unset (the mis-wiring)', () => {
    const env = { ...process.env };
    delete env.FIX_REPORT_PATH;
    delete env.REVIEW_PATH;
    const res = runNode(['-e', VALIDATOR_BODY], { env });
    // The throw crashes node (non-zero), stdout has no "valid" — exactly the
    // silent empty string the 2>/dev/null command substitution yields in bash.
    assert.ok(
      !res.stdout.includes('valid'),
      `stdout should not contain "valid" when FIX_REPORT_PATH is unset; got: ${res.stdout}`,
    );
  });

  // -------------------------------------------------------------------------
  // Criterion 3 — docs-parity: the commit_fix_report HAS_STATUS validator must
  // export FIX_REPORT_PATH (the var its body reads), not REVIEW_PATH.
  // -------------------------------------------------------------------------
  test('T3 — commit_fix_report HAS_STATUS exports FIX_REPORT_PATH, not REVIEW_PATH', () => {
    const src = fs.readFileSync(WORKFLOW_PATH, 'utf8');
    const region = stepRegion(src, 'commit_fix_report');
    assert.ok(
      region.includes('HAS_STATUS=$(FIX_REPORT_PATH="${FIX_REPORT_PATH}" node -e'),
      'HAS_STATUS must launch node with FIX_REPORT_PATH exported to match the process.env.FIX_REPORT_PATH its body reads',
    );
    assert.ok(
      !region.includes('HAS_STATUS=$(REVIEW_PATH="${REVIEW_PATH}" node -e'),
      'HAS_STATUS must not export REVIEW_PATH into a script that reads process.env.FIX_REPORT_PATH',
    );
  });

  // -------------------------------------------------------------------------
  // Criterion 3 — docs-parity: the present_results FIX_FRONTMATTER extractor
  // must export FIX_REPORT_PATH, not REVIEW_PATH (else every summary field is
  // blank).
  // -------------------------------------------------------------------------
  test('T4 — present_results FIX_FRONTMATTER exports FIX_REPORT_PATH, not REVIEW_PATH', () => {
    const src = fs.readFileSync(WORKFLOW_PATH, 'utf8');
    const region = stepRegion(src, 'present_results');
    assert.ok(
      region.includes('FIX_FRONTMATTER=$(FIX_REPORT_PATH="${FIX_REPORT_PATH}" node -e'),
      'FIX_FRONTMATTER must launch node with FIX_REPORT_PATH exported to match the process.env.FIX_REPORT_PATH its body reads',
    );
    assert.ok(
      !region.includes('FIX_FRONTMATTER=$(REVIEW_PATH="${REVIEW_PATH}" node -e'),
      'FIX_FRONTMATTER must not export REVIEW_PATH into a script that reads process.env.FIX_REPORT_PATH',
    );
  });

  // -------------------------------------------------------------------------
  // Criterion 1 — docs-parity: in --auto the single docs commit must stage the
  // converged REVIEW.md alongside REVIEW-FIX.md, gated on AUTO_MODE (non-auto
  // single-pass runs never rewrite REVIEW.md and stay out of scope).
  // -------------------------------------------------------------------------
  test('T5 — commit_fix_report stages REVIEW.md alongside REVIEW-FIX.md when AUTO_MODE', () => {
    const src = fs.readFileSync(WORKFLOW_PATH, 'utf8');
    const region = stepRegion(src, 'commit_fix_report');
    assert.ok(
      region.includes('AUTO_MODE'),
      'commit_fix_report must be aware of AUTO_MODE (only --auto rewrites REVIEW.md)',
    );
    assert.ok(
      region.includes('REVIEW_PATH') && region.includes('COMMIT_FILES'),
      'commit_fix_report must build a COMMIT_FILES list that includes REVIEW_PATH in --auto',
    );
    assert.ok(
      region.includes('--files "${COMMIT_FILES[@]}"'),
      'the docs commit must stage the assembled COMMIT_FILES array (REVIEW-FIX.md [+ REVIEW.md in --auto])',
    );
  });

  // -------------------------------------------------------------------------
  // Criterion 2 — docs-parity: on successful convergence the spent .iterN.md
  // backups are removed so the phase directory is clean. Backup CREATION is
  // unchanged (out of scope); they are retained when the loop degrades.
  // -------------------------------------------------------------------------
  test('T6 — spent .iterN.md backups are removed on convergence, AFTER the ledger reads them', () => {
    // #3190's SEMANTICS are unchanged and still asserted here: removed on convergence, retained on
    // degradation, creation intact. What moved is the PLACEMENT, and it had to. This workflow keeps
    // one final version of REVIEW.md and REVIEW-FIX.md rather than per-iteration copies, and the
    // re-review drops a finding once it is fixed — so the backups are the only surviving record of
    // what an early --auto iteration closed. Removing them at the end of the loop erased that record
    // before `record_disposition` could read it, and the ledger then reported those findings as
    // `open (not in the current review)`: indistinguishable from never triaged (#3861 round 5).
    const src = fs.readFileSync(WORKFLOW_PATH, 'utf8');
    const loop = stepRegion(src, 'auto_iteration_loop');
    const cleanup = stepRegion(src, 'cleanup_iteration_backups');

    // Backups are still CREATED before each overwrite (the unchanged mechanism).
    assert.ok(
      loop.includes('.iter${ITERATION}.md'),
      'backup creation (cp … .iter${ITERATION}.md) must remain intact',
    );
    // And no longer removed inside the loop — that is the regression this test now guards.
    assert.ok(
      !/rm -f[^\n]*\.iter[^\n]*\*[^\n]*\.md/.test(loop.replace(/\\\n[ \t]*/g, ' ')),
      'the loop must NOT remove the backups it wrote; the ledger has not read them yet',
    );
    // The token greps that stood here PASSED with the branch INVERTED — the round's own review drove
    // it by flipping `= "clean"` to `!=` and watching the test stay green. Checking that FINAL_STATUS,
    // rm and "retained" occur SOMEWHERE says nothing about which branch each sits in. Execute it.
    assert.match(cleanup, /FINAL_STATUS/, 'convergence must still be re-derived from the review status');
    // Ordering is the whole point of the move.
    const recordAt = src.indexOf('<step name="record_disposition">');
    const cleanupAt = src.indexOf('<step name="cleanup_iteration_backups">');
    assert.ok(recordAt > -1 && cleanupAt > -1, 'both steps must exist');
    assert.ok(recordAt < cleanupAt, 'the ledger reads the backups BEFORE they are removed');
  });

  test(
    'T6b — the cleanup fence, EXECUTED: removes on clean, retains on anything else',
    { skip: BASH_SKIP }, () => {
    // The behavioural half of T6, and the one that survives a branch inversion. Drives the shipped
    // fence in both directions against real files, so an inverted condition fails here rather than
    // passing a token grep — which is exactly what the round's review demonstrated of the first cut.
    const src = fs.readFileSync(WORKFLOW_PATH, 'utf8');
    const fence = stepFence(src, 'cleanup_iteration_backups');

    const drive = (status) => {
      const dir = createTempDir('gsd-3861-cleanup-');
      try {
        fs.writeFileSync(path.join(dir, '01-REVIEW.md'), ['---', 'status: ' + status, '---'].join('\n'));
        fs.writeFileSync(path.join(dir, '01-REVIEW.iter2.md'), 'scratch');
        fs.writeFileSync(path.join(dir, '01-REVIEW-FIX.iter2.md'), 'scratch');
        const script = [
          'set -euo pipefail',
          'AUTO_MODE=true',
          'COMMIT_DOCS=false',
          'REVIEW_PATH="' + path.join(dir, '01-REVIEW.md') + '"',
          'FIX_REPORT_PATH="' + path.join(dir, '01-REVIEW-FIX.md') + '"',
          fence,
          OUTCOME_PROBE,
        ].join('\n');
        const res = runHook('-c', [script], { interpreter: 'bash' });
        assertSeamExit(assert, res, 0, 'the cleanup step must never abort');
        return {
          review: fs.existsSync(path.join(dir, '01-REVIEW.iter2.md')),
          fix: fs.existsSync(path.join(dir, '01-REVIEW-FIX.iter2.md')),
          outcome: readOutcome(res.stdout),
        };
      } finally { cleanup(dir); }
    };

    const converged = drive('clean');
    assert.strictEqual(converged.review, false, 'a converged run removes the REVIEW backup');
    assert.strictEqual(converged.fix, false, 'and the FIX-REPORT backup');

    const degraded = drive('issues_found');
    assert.strictEqual(degraded.review, true, 'a degraded run RETAINS the REVIEW backup');
    assert.strictEqual(degraded.fix, true, 'and the FIX-REPORT backup');
    assert.strictEqual(degraded.outcome.action, 'retain', 'and takes the retain branch');

    // An unreadable or unparseable review is not evidence of convergence — retain.
    const unknown = drive('');
    assert.strictEqual(unknown.review, true, 'an unparseable status must retain, never remove');
  });

  // The git fixture and the gsd_run stub prefix every T6 repo is built from (seedBackupRepo, T6i).
  const initRepo = (t, prefix) => {
    const dir = createTempDir(prefix);
    t.after(() => cleanup(dir));
    const git = (...a) => gitOrThrow(a, { cwd: dir, ...T6_GIT_OPTS });
    git('init', '-q');
    git('config', 'user.email', 't@t');
    git('config', 'user.name', 't');
    git('config', 'commit.gpgsign', 'false');
    return { dir, git };
  };
  const gsdRunStub = (body) => 'gsd_run() { [ "$1 $2" = "query commit" ] || return 1;' + body;

  // One real-git fixture for the T6 tests below: a seeded repo holding REVIEW(-FIX).md plus two
  // iter2 backups, committed (a degraded run already committed them) or left untracked (this run
  // just wrote them).
  const seedBackupRepo = (t, prefix, status, committedBackups) => {
    const { dir, git } = initRepo(t, prefix);
    fs.writeFileSync(
      path.join(dir, '01-REVIEW.md'),
      ['---', 'status: ' + status, '---'].join('\n')
    );
    fs.writeFileSync(path.join(dir, '01-REVIEW-FIX.md'), 'fix');
    const writeBackups = () => {
      for (const f of ['01-REVIEW.iter2.md', '01-REVIEW-FIX.iter2.md']) {
        fs.writeFileSync(path.join(dir, f), 'scratch');
      }
    };
    if (committedBackups) writeBackups();
    git('add', '.');
    git('commit', '-q', '-m', 'seed');
    if (!committedBackups) writeBackups();
    return dir;
  };

  // Shared by T6c-T6g: run the shipped fence in a seeded repo with the real-CLI stub.
  const runFence = (dir, { commitDocs = 'true', pre = '', post = '', body = REAL_COMMIT_BODY,
    interpreter = 'bash', exitCode = 0 } = {}) => {
    const fence = stepFence(fs.readFileSync(WORKFLOW_PATH, 'utf8'), 'cleanup_iteration_backups');
    const script = [
      'set -euo pipefail',
      'cd "' + dir + '"',
      gsdRunStub(body),
      'AUTO_MODE=true',
      'COMMIT_DOCS=' + commitDocs,
      'PADDED_PHASE=01',
      'REVIEW_PATH="' + path.join(dir, '01-REVIEW.md') + '"',
      'FIX_REPORT_PATH="' + path.join(dir, '01-REVIEW-FIX.md') + '"',
      pre,
      fence,
      post,
    ].join('\n');
    const res = runHook('-c', [script], { interpreter, ...T6_OPTS });
    assert.strictEqual(res.exitCode, exitCode, 'the cleanup step must never abort: ' + res.stderr);
    return res;
  };
  const headFiles = (dir) => splitLines(gitOrThrow(
    ['ls-tree', '-r', '--name-only', 'HEAD'],
    { cwd: dir, ...T6_GIT_OPTS }
  )).filter(Boolean).sort();
  // One argv element per line, calls ended by `--`: asserts compare elements, not a joined string.
  const ARGV_LOG_BODY = ' { printf "%s\\n" "$@"; echo "--"; } >> gsd-calls.log;';
  const declares = (argv, name) => argv.some((arg) => path.basename(arg) === name);
  const readArgvCalls = (dir) => {
    const log = path.join(dir, 'gsd-calls.log');
    if (!fs.existsSync(log)) return [];
    const raw = fs.readFileSync(log, 'utf8');
    fs.unlinkSync(log); // the log is no part of the repo state the tests assert on
    const calls = [[]];
    for (const line of splitLines(raw)) {
      if (line === '--') calls.push([]);
      else if (line) calls[calls.length - 1].push(line);
    }
    return calls.filter((c) => c.length);
  };
  // What gsd_run prints per cmdCommit outcome: T6c drives each mode, T6i checks `skipped` for real.
  const stubs = {
    skipped: ' echo skipped; return 0; }',
    nothing: ' echo nothing; return 0; }',
    committed: ' echo committed; return 0; }',
    fail: ' return 1; }',
  };

  test('T6c — #5506: retained backups are COMMITTED when COMMIT_DOCS=true, left alone when false',
    { skip: BASH_SKIP }, (t) => {
    // A non-clean --auto run retains <NN>-REVIEW(-FIX).iterN.md. Untracked, they leave a dirty tree
    // that /gsd-ship's clean-tree preflight refuses. Execute the shipped fence against a real repo.
    // The default mode runs the real-CLI stub (REAL_COMMIT_BODY, add + scoped commit, prints the
    // hash); the other modes make gsd_run print what cmdCommit prints for that outcome, so every
    // defined outcome is driven: `skipped` is a commit_docs policy skip (per-phase override or
    // gitignored .planning; src/commands.cts cmdCommit), `nothing` and `committed` are silent
    // successes, `fail` exits 1.
    const git = (dir, ...a) => runGit(a, { cwd: dir, ...T6_GIT_OPTS });

    // `keep` of the two seeded backups stay on disk (the guard boundary: 0, 1, 2); `planning` adds
    // untracked work under .planning/ that an unscoped commit would sweep in.
    const drive = (commitDocs, status = 'issues_found', mode = 'commit',
      { keep = 2, planning = false } = {}) => {
      const dir = seedBackupRepo(t, 'gsd-5506-cleanup-', status, false);
      for (const f of ['01-REVIEW-FIX.iter2.md', '01-REVIEW.iter2.md'].slice(keep)) {
        fs.unlinkSync(path.join(dir, f));
      }
      if (planning) {
        fs.mkdirSync(path.join(dir, '.planning'));
        fs.writeFileSync(path.join(dir, '.planning', 'other.md'), 'not a backup');
      }
      const res = runFence(dir, {
        commitDocs,
        body: ARGV_LOG_BODY + (stubs[mode] || REAL_COMMIT_BODY),
        post: OUTCOME_PROBE,
      });
      return {
        calls: readArgvCalls(dir),
        outcome: readOutcome(res.stdout),
        head: git(dir, 'rev-parse', 'HEAD').stdout.trim(),
        status: git(dir, 'status', '--porcelain').stdout.trim(),
        subject: git(dir, 'log', '-1', '--format=%s').stdout.trim(),
        tracked: splitLines(git(dir, 'ls-files').stdout).filter(Boolean).sort(),
        count: git(dir, 'rev-list', '--count', 'HEAD').stdout.trim(),
        review: fs.existsSync(path.join(dir, '01-REVIEW.iter2.md')),
        fix: fs.existsSync(path.join(dir, '01-REVIEW-FIX.iter2.md')),
      };
    };

    const on = drive('true');
    assert.strictEqual(on.status, '', 'the tree must be clean after the step: ' + on.status);
    assert.ok(on.review && on.fix, 'backups are retained on disk');
    assert.strictEqual(on.subject, 'docs(01): retain code review iteration backups');
    assert.strictEqual(on.count, '2', 'exactly one new commit beyond the seed');
    assert.deepStrictEqual(on.tracked,
      ['01-REVIEW-FIX.iter2.md', '01-REVIEW-FIX.md', '01-REVIEW.iter2.md', '01-REVIEW.md'],
      'both backups are recoverable from git');
    assert.ok(on.head.startsWith(on.outcome.commit), 'the CLI printed the new commit hash');

    // The guard boundary. With no backup, `query commit` must not run at all: given no path it
    // commits all of .planning/ (src/commands.cts cmdCommit), which the stub models.
    const none = drive('true', 'issues_found', 'commit', { keep: 0, planning: true });
    assert.deepStrictEqual(none.calls, [], '0 backups: no commit attempted');
    assert.strictEqual(none.count, '1', '0 backups: no commit');
    assert.strictEqual(none.status, '?? .planning/', '0 backups: .planning/ is left alone');
    const one = drive('true', 'issues_found', 'commit', { keep: 1, planning: true });
    assert.strictEqual(one.count, '2', '1 backup: one commit');
    assert.deepStrictEqual(one.tracked,
      ['01-REVIEW-FIX.iter2.md', '01-REVIEW-FIX.md', '01-REVIEW.md'],
      '1 backup: the commit holds only that backup');

    const off = drive('false');
    assert.deepStrictEqual(
      off.calls,
      [],
      'COMMIT_DOCS=false: .planning is gitignored, no commit attempted'
    );
    assert.ok(off.review && off.fix, 'backups are retained on disk');

    const clean = drive('true', 'clean');
    assert.deepStrictEqual(clean.calls, [], 'clean: no commit attempted');
    assert.ok(!clean.review && !clean.fix, 'clean: backups removed');

    // Silent successes: nothing to warn about, and the fence asked for exactly one commit.
    for (const mode of ['nothing', 'committed']) {
      const quiet = drive('true', 'issues_found', mode);
      assert.strictEqual(quiet.calls.length, 1, mode + ': one call');
      assert.ok(quiet.review && quiet.fix, mode + ': backups are retained on disk');
      assert.strictEqual(quiet.outcome.commit, mode, mode + ': a silent success');
    }

    // A commit_docs policy skip: cmdCommit exits 0 printing "skipped"; say so, not "failed".
    const phaseOff = drive('true', 'issues_found', 'skipped');
    assert.strictEqual(phaseOff.count, '1', 'a skipped commit commits nothing');
    assert.ok(phaseOff.review && phaseOff.fix, 'backups are retained on disk');
    assert.strictEqual(phaseOff.outcome.commit, 'skipped', 'the policy skip is reported');
    assert.strictEqual(phaseOff.outcome.skipHint, '', 'a retained backup adds no removal hint');

    // A failed commit (non-zero exit, or a rejecting hook) commits nothing and never aborts the
    // step.
    const failed = drive('true', 'issues_found', 'fail');
    assert.strictEqual(failed.count, '1', 'a failed commit commits nothing');
    assert.ok(failed.review && failed.fix, 'backups are retained on disk');
    assert.strictEqual(failed.outcome.commit, 'failed', 'the failure is recorded as failed');
    assert.notStrictEqual(failed.outcome.hint, '', 'a failure carries a recovery hint');
  });

  test(
    'T6d — #5506: a converged run removes every backup; with COMMIT_DOCS=true it commits the '
      + 'removal of tracked ones, and nothing else',
    { skip: BASH_SKIP }, (t) => {
    // A degraded run commits its backups, so a later converged run may find them tracked. Deleting
    // them without a commit leaves ` D` entries that /gsd-ship refuses (maintainer ruling, 11-11).
    const backups = ['01-REVIEW.iter2.md', '01-REVIEW-FIX.iter2.md'];
    for (const commitDocs of ['true', 'false']) {
      for (const committed of [true, false]) {
        const label = 'COMMIT_DOCS=' + commitDocs + (committed ? ', tracked' : ', untracked');
        const dir = seedBackupRepo(t, 'gsd-5506-converged-', 'clean', committed);
        runFence(dir, { commitDocs, body: ARGV_LOG_BODY + REAL_COMMIT_BODY });
        const calls = readArgvCalls(dir);
        const git = (...a) => gitOrThrow(a, { cwd: dir, ...T6_GIT_OPTS });
        for (const f of backups) {
          assert.ok(!fs.existsSync(path.join(dir, f)), label + ': ' + f + ' removed');
        }
        // COMMIT_DOCS=false with tracked backups is out of the ruling: removal is not committed.
        if (commitDocs === 'true' || !committed) {
          assert.strictEqual(git('status', '--porcelain'), '', label + ': the tree is clean');
        }
        if (commitDocs === 'true' && committed) {
          assert.strictEqual(calls.length, 1, label + ': one commit call');
          assert.ok(calls[0].includes('--files-removed'), label + ': the removal is declared');
          assert.ok(declares(calls[0], '01-REVIEW.iter2.md'),
            label + ': the tracked backup is declared');
          assert.strictEqual(git('rev-list', '--count', 'HEAD').trim(), '2', label + ': 1 commit');
          assert.strictEqual(git('log', '-1', '--format=%s').trim(),
            'docs(01): remove spent code review iteration backups');
          for (const f of backups) {
            assert.ok(!headFiles(dir).includes(f), label + ': ' + f + ' gone from HEAD');
          }
        } else {
          assert.deepStrictEqual(calls, [], label + ': no commit attempted');
          assert.strictEqual(git('rev-list', '--count', 'HEAD').trim(), '1', label + ': no commit');
        }
      }
    }

    // A failed or policy-skipped removal commit leaves the deletions uncommitted: the files are
    // already gone, so the tree stays dirty and HEAD does not move.
    const dirtyAfter = (name, opts) => {
      const dir = seedBackupRepo(t, name, 'clean', true);
      runFence(dir, { commitDocs: 'true', ...opts });
      const git = (...a) => gitOrThrow(a, { cwd: dir, ...T6_GIT_OPTS });
      assert.deepStrictEqual(
        splitLines(git('status', '--porcelain')).filter(Boolean).sort(),
        backups.map((f) => ' D ' + f).sort(), name + ': both removals stay uncommitted');
      assert.strictEqual(git('rev-list', '--count', 'HEAD').trim(), '1', name + ': no commit');
    };
    dirtyAfter('gsd-5506-converged-fail-', { body: ' return 1; }' });
    dirtyAfter('gsd-5506-converged-skip-', { body: stubs.skipped });

    // One tracked and one untracked backup: only the tracked one is declared (the real CLI refuses
    // an untracked path in --files-removed), and the untracked one is still deleted.
    const mixed = seedBackupRepo(t, 'gsd-5506-converged-mix-', 'clean', true);
    fs.writeFileSync(path.join(mixed, '01-REVIEW.iter3.md'), 'scratch');
    runFence(mixed, { body: ARGV_LOG_BODY + REAL_COMMIT_BODY });
    const mixedCalls = readArgvCalls(mixed);
    assert.strictEqual(mixedCalls.length, 1, 'mixed: one commit call');
    assert.ok(!declares(mixedCalls[0], '01-REVIEW.iter3.md'),
      'mixed: the untracked backup is not declared');
    assert.ok(declares(mixedCalls[0], '01-REVIEW.iter2.md'),
      'mixed: the tracked backup is declared');
    assert.ok(
      !fs.existsSync(path.join(mixed, '01-REVIEW.iter3.md')),
      'mixed: untracked backup deleted',
    );
  });

  test(
    'T6e — #5506: only .iter<digits>.md files are backups (.iter2x.md, .iter2-notes.md are not)',
    { skip: BASH_SKIP }, (t) => {
    const notes = ['01-REVIEW.iter2x.md', '01-REVIEW.iter2-notes.md'];
    const degraded = seedBackupRepo(t, 'gsd-5506-glob-d-', 'issues_found', false);
    for (const n of notes) fs.writeFileSync(path.join(degraded, n), 'mine');
    runFence(degraded);
    for (const n of notes) assert.ok(
      !headFiles(degraded).includes(n),
      'a degraded run must not commit ' + n
    );
    const converged = seedBackupRepo(t, 'gsd-5506-glob-c-', 'clean', false);
    for (const n of notes) fs.writeFileSync(path.join(converged, n), 'mine');
    runFence(converged);
    for (const n of notes) assert.ok(
      fs.existsSync(path.join(converged, n)),
      'a converged run must not delete ' + n
    );
  });

  test('T6f — #5506: nullglob is restored to the caller state', { skip: BASH_SKIP }, (t) => {
    // The probe reports the state as its exit code: 3 = on, 4 = off.
    const post = 'if shopt -q nullglob; then exit 3; else exit 4; fi';
    const dir = seedBackupRepo(t, 'gsd-5506-shopt-', 'clean', true);
    runFence(dir, { pre: 'shopt -s nullglob', post, exitCode: 3 });
    const dir2 = seedBackupRepo(t, 'gsd-5506-shopt2-', 'clean', true);
    runFence(dir2, { pre: 'shopt -u nullglob', post, exitCode: 4 });
  });

  // Skips where zsh is absent: the lane that provides it is the macOS runner. The fence is run by
  // whatever shell the agent host has; the maintainer's zsh reproduction is a
  // bare `shopt` (rc 127 under set -e) and, with no backup, `no matches found`.
  test('T6g — #5506: the cleanup fence runs under zsh',
    { skip: ZSH_SKIP }, (t) => {
    const zsh = { interpreter: 'zsh', body: ' return 1; }' };
    const backups = ['01-REVIEW.iter2.md', '01-REVIEW-FIX.iter2.md'];
    const none = seedBackupRepo(t, 'gsd-5506-zsh-none-', 'clean', false);
    for (const f of backups) fs.unlinkSync(path.join(none, f));
    runFence(none, zsh);

    const mixed = seedBackupRepo(t, 'gsd-5506-zsh-mix-', 'clean', false);
    fs.writeFileSync(path.join(mixed, '01-REVIEW.iter2-notes.md'), 'mine');
    runFence(mixed, zsh);
    for (const f of backups) assert.ok(!fs.existsSync(path.join(mixed, f)), f + ' removed');
    assert.ok(fs.existsSync(path.join(mixed, '01-REVIEW.iter2-notes.md')), 'notes kept');

    const off = seedBackupRepo(t, 'gsd-5506-zsh-off-', 'issues_found', false);
    runFence(off, { ...zsh, commitDocs: 'false' });
    for (const f of backups) assert.ok(fs.existsSync(path.join(off, f)), f + ' retained');

    // The caller's NULL_GLOB is restored from either state, as T6f checks for bash.
    for (const [pre, exitCode] of [['unsetopt NULL_GLOB', 4], ['setopt NULL_GLOB', 3]]) {
      const ng = seedBackupRepo(t, 'gsd-5506-zsh-ng-', 'clean', false);
      const post = 'if [[ -o NULL_GLOB ]]; then exit 3; else exit 4; fi';
      runFence(ng, { ...zsh, pre, post, exitCode });
    }
  });

  // The fence builds its paths from REVIEW_PATH: a space, a non-ASCII byte and a newline must
  // survive each quoted expansion (CONTRIBUTING.md: paths with spaces, Unicode or newlines).
  test('T6k — #5506: the cleanup fence handles a directory with a space, non-ASCII or newline',
    { skip: BASH_SKIP }, (t) => {
    const backup = '01-REVIEW.iter2.md';
    const degraded = seedBackupRepo(t, 'gsd 5506 späce-d-', 'issues_found', false);
    runFence(degraded);
    assert.ok(headFiles(degraded).includes(backup), 'a degraded run commits the backup');
    const converged = seedBackupRepo(t, 'gsd 5506 späce-c-', 'clean', true);
    runFence(converged);
    assert.ok(!headFiles(converged).includes(backup), 'a converged run commits its removal');
    assert.ok(!fs.existsSync(path.join(converged, backup)), 'and deletes the file');
    const nl = seedBackupRepo(t, 'gsd 5506 new\nline-c-', 'clean', true);
    runFence(nl);
    assert.ok(!headFiles(nl).includes(backup), 'a newline in the path: the removal is committed');
    assert.ok(!fs.existsSync(path.join(nl, backup)), 'a newline in the path: the file is deleted');
    const nlDegraded = seedBackupRepo(t, 'gsd 5506 new\nline-d-', 'issues_found', false);
    runFence(nlDegraded);
    assert.ok(headFiles(nlDegraded).includes(backup),
      'a newline in the path: the backup is committed');
  });

  // The three readers of "what is a backup": the cleanup fence, the disposition step's bash loop,
  // and the disposition step's node `iterOf`. They must classify every name alike.
  test('T6h — #5506: the three backup readers agree on which names are backups',
    { skip: BASH_SKIP }, (t) => {
    const FIX = 'gsd-core/workflows/code-review-fix.md';
    const DISP = 'gsd-core/workflows/execute-phase/steps/code-review-disposition.md';
    // `iter3` is what auto_iteration_loop writes (`.iter${ITERATION}.md`) at ITERATION=3.
    const stems = ['iter2', 'iter02', 'iter12', 'iter3', 'iter', 'iter2-notes', 'iter2.bak',
      'iterations-notes', 'iter2x.iter3'];
    const names = stems.map((s) => '01-REVIEW-FIX.' + s + '.md');
    const expected = names.map((n) => /^01-REVIEW-FIX\.iter[0-9]+\.md$/.test(n));
    const one = (name, lines, preamble, probe) => {
      const dir = createTempDir('gsd-5506-readers-');
      t.after(() => cleanup(dir));
      if (name) fs.writeFileSync(path.join(dir, name), 'x');
      const r = runBash(lines, { stdout: '', rc: 0 }, { preamble: preamble(dir), probe });
      assert.strictEqual(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    const reader1 = names.map((n) => one(n, span(FIX, 'BACKUP_FILES=()', 'done'),
      (d) => ['cd "' + d + '"', 'shopt -s nullglob', 'REVIEW_PATH="' + d + '/01-REVIEW.md"',
        'FIX_REPORT_PATH="' + d + '/01-REVIEW-FIX.md"'],
      'echo "${#BACKUP_FILES[@]}"') !== '0');
    const reader2 = names.map((n) => one(n, span(DISP, '_fix_any=0', 'done'),
      (d) => ['_pd="' + d + '"', 'PADDED=01'], 'echo "$_fix_any"') !== '0');
    const nodeReader = span(DISP, 'const FIX_FINAL = process.env.FIX_REPORT_FILE;', 'const iterOf');
    const node = runBash(
      ['node -e "const path = require(\'path\');', ...nodeReader,
        'for (const n of process.argv.slice(1)) console.log(iterOf(n) !== null)" '
          + names.join(' ')],
      { stdout: '', rc: 0 },
      { setE: false, preamble: ['export FIX_REPORT_FILE=/x/01-REVIEW-FIX.md'] });
    assert.strictEqual(node.status, 0, node.stderr);
    const reader3 = splitLines(node.stdout).filter(Boolean).map((l) => l === 'true');
    assert.deepStrictEqual(reader1, expected, 'cleanup fence');
    assert.deepStrictEqual(reader2, expected, 'disposition bash loop');
    assert.deepStrictEqual(reader3, expected, 'disposition node iterOf');
    assert.strictEqual(expected.filter(Boolean).length, 4, 'iter2, iter02, iter12, iter3');
  });

  // The disposition step's backup loop under zsh, whose default NOMATCH aborts an unmatched glob
  // with `no matches found`. No backup is the common case: every non---auto run.
  // Skips where zsh is absent: the lane that provides it is the macOS runner (as for T6g).
  test('T6j — #5506: the disposition backup loop runs under zsh',
    { skip: ZSH_SKIP }, (t) => {
    const DISP = 'gsd-core/workflows/execute-phase/steps/code-review-disposition.md';
    const loop = span(DISP, '_fix_any=0', '[ "$NG_WAS_SET" = true ]').join('\n');
    // The probe exits with `_fix_any` (0 or 1), or 9 when the caller's NULL_GLOB was not restored.
    const fixAny = (name) => {
      const dir = createTempDir('gsd-5506-disp-zsh-');
      t.after(() => cleanup(dir));
      if (name) fs.writeFileSync(path.join(dir, name), 'x');
      const script = ['set -euo pipefail', '_pd="' + dir + '"', 'PADDED=01', loop,
        '[[ -o NULL_GLOB ]] && exit 9', 'exit "$_fix_any"'].join('\n');
      const res = runHook('-c', [script], { interpreter: 'zsh', ...T6_OPTS });
      return res.exitCode;
    };
    assert.strictEqual(fixAny(null), 0, 'no backup');
    assert.strictEqual(fixAny('01-REVIEW-FIX.iter2.md'), 1, 'a digit backup');
    assert.strictEqual(fixAny('01-REVIEW-FIX.iter2-notes.md'), 0, 'a notes-only name');
  });

  // The stub is only worth its place if cmdCommit does what it does: run both over the same
  // scenarios and compare the printed token, the files in HEAD and the working-tree status.
  test('T6i — #5506: the commit stub behaves like the real `query commit` CLI',
    { skip: BASH_SKIP }, (t) => {
    const A = '01-REVIEW.iter2.md';
    const B = '01-REVIEW-FIX.iter2.md';
    const P = '.planning/phases/01-x/' + A;
    const scenarios = {
      'both --files present': { setup: (w) => { w(A); w(B); }, args: ['--files', A, B] },
      'one --files missing': { setup: (w) => { w(A); }, args: ['--files', A, B] },
      'no --files present': { setup: () => {}, args: ['--files', A, B] },
      'unrelated file pre-staged': {
        setup: (w, g) => { w(A); w('other.md', 'changed'); g('add', 'other.md'); },
        args: ['--files', A],
      },
      '--files-removed path still on disk': {
        tracked: [A], setup: () => {}, args: ['--files-removed', A],
      },
      '--files-removed deleted path': {
        tracked: [A], setup: (w, g, d) => { fs.unlinkSync(path.join(d, A)); },
        args: ['--files-removed', A],
      },
      'tracked and unchanged --files': {
        tracked: [A], setup: () => {}, args: ['--files', A], expect: 'nothing',
      },
      // The fence passes absolute paths (REVIEW_PATH, FIX_REPORT_PATH), through both flags.
      'absolute --files paths': {
        setup: (w) => { w(A); w(B); }, args: (d) => ['--files', path.join(d, A), path.join(d, B)],
      },
      'absolute --files-removed path': {
        tracked: [A], setup: (w, g, d) => { fs.unlinkSync(path.join(d, A)); },
        args: (d) => ['--files-removed', path.join(d, A)],
      },
      // What the fence's guard prevents: no path named, so the commit sweeps in .planning/.
      'empty --files list': {
        setup: (w, g, d) => { fs.mkdirSync(path.join(d, '.planning')); w('.planning/x.md'); },
        args: ['--files'],
      },
      // A check on the real CLI only: the stub side is stubs.skipped, a constant.
      'phase_commit_docs false under .planning/phases (real CLI only)': {
        body: stubs.skipped, args: ['--files', P], expect: 'skipped',
        setup: (w, g, d) => {
          fs.mkdirSync(path.join(d, '.planning/phases/01-x'), { recursive: true });
          w('.planning/config.json', '{"phase_commit_docs":{"01":false}}');
          w(P);
        },
      },
      // The converged arm passes --files-removed only: the per-phase tier must still resolve.
      'phase_commit_docs false with --files-removed under .planning/phases (real CLI only)': {
        body: stubs.skipped, args: ['--files-removed', P], expect: 'skipped',
        setup: (w, g, d) => {
          fs.mkdirSync(path.join(d, '.planning/phases/01-x'), { recursive: true });
          w(P);
          g('add', P);
          g('commit', '-q', '-m', 'track backup');
          w('.planning/config.json', '{"phase_commit_docs":{"01":false}}');
          fs.unlinkSync(path.join(d, P));
        },
      },
    };
    const build = (sc) => {
      const { dir, git: g } = initRepo(t, 'gsd-5506-parity-');
      const w = (f, c = 'scratch') => fs.writeFileSync(path.join(dir, f), c);
      w('01-REVIEW.md', 'review');
      w('other.md', 'base');
      for (const f of sc.tracked || []) w(f);
      g('add', '.');
      g('commit', '-q', '-m', 'seed');
      sc.setup(w, g, dir);
      return { dir, g };
    };
    const cls = (tok) => (/^[0-9a-f]{7,40}$/.test(tok) ? 'hash' : tok);
    for (const [label, sc] of Object.entries(scenarios)) {
      const args = (d) => (typeof sc.args === 'function' ? sc.args(d) : sc.args);
      const stub = build(sc);
      const quoted = args(stub.dir).map((a) => JSON.stringify(a)).join(' ');
      const script = ['cd "' + stub.dir + '"', gsdRunStub(sc.body || REAL_COMMIT_BODY),
        'gsd_run query commit "msg" ' + quoted + ' --raw'].join('\n');
      const sres = runHook('-c', [script], { interpreter: 'bash', ...T6_OPTS });
      assert.strictEqual(sres.exitCode, 0, label + ': stub: ' + sres.stderr);
      const real = build(sc);
      const rres = runGsdTools(
        ['query', 'commit', 'msg', ...args(real.dir), '--raw'],
        real.dir,
        isolatedEnv({ home: real.dir, override: GIT_CONFIG_OFF })
      );
      const state = (x) => ({
        head: splitLines(x.g('ls-tree', '-r', '--name-only', 'HEAD')).filter(Boolean).sort(),
        status: x.g('status', '--porcelain'),
      });
      assert.strictEqual(
        cls(sres.stdout.trim()),
        cls(rres.output.trim()),
        label + ': printed token'
      );
      assert.deepStrictEqual(state(stub), state(real), label + ': repository state');
      if (sc.expect) assert.strictEqual(rres.output.trim(), sc.expect, label + ': real CLI token');
    }
  });

  // Shared by T7/T8: strict-mode header, `head` lines (cd/stub), the step's input vars, the
  // workflow fence, then `trailer` lines.
  const fenceScript = (fence, vars, head, trailer = []) => [
    'set -uo pipefail',
    ...head,
    ...Object.entries(vars).map(([k, v]) => k + '=' + v),
    fence,
    ...trailer,
  ].join('\n');

  // #5527: the converged REVIEW.md must be committed even when the fix report is invalid or
  // missing, else a tracked rewritten REVIEW.md stays dirty and /gsd-ship asks to commit or
  // stash. The fence is EXECUTED with a stub gsd_run that records its argv.
  test('T7 — commit_fix_report EXECUTED: --auto REVIEW.md committed ' +
    'when fix report is invalid/missing/valid', { skip: BASH_SKIP }, (t) => {
    const src = fs.readFileSync(WORKFLOW_PATH, 'utf8');
    const fence = stepFence(src, 'commit_fix_report');

    const drive = ({ report, auto = 'true', docs = 'true' }) => {
      const dir = createTempDir('gsd-5527-');
      t.after(() => cleanup(dir));
      const reviewPath = path.join(dir, '01-REVIEW.md');
      const fixPath = path.join(dir, '01-REVIEW-FIX.md');
      const log = path.join(dir, 'argv.log');
      fs.writeFileSync(reviewPath, '---\nstatus: clean\n---\n');
      if (report !== null) fs.writeFileSync(fixPath, report);
      const script = fenceScript(fence, {
        AUTO_MODE: auto,
        COMMIT_DOCS: docs,
        PADDED_PHASE: '01',
        REVIEW_PATH: '"' + reviewPath + '"',
        FIX_REPORT_PATH: '"' + fixPath + '"',
      }, ['gsd_run() { { printf "%s\\n" "$@"; echo "--"; } >> "' + log + '"; }']);
      const res = runHook('-c', [script], { interpreter: 'bash' });
      assertSeamExit(assert, res, 0, 'step must not abort');
      const calls = (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '').split('--\n').filter(Boolean);
      assert.ok(calls.length <= 1, 'at most one query commit call');
      return { argv: calls.length ? calls[0].split('\n') : null, reviewPath, fixPath };
    };

    // AC1: fix report lacks status => REVIEW.md still committed, the malformed report is not (AC3).
    const invalid = drive({ report: '---\nfoo: bar\n---\n' });
    assert.ok(invalid.argv, 'invalid frontmatter in --auto must still commit REVIEW.md');
    assert.ok(invalid.argv.includes(invalid.reviewPath), 'REVIEW.md staged');
    assert.ok(!invalid.argv.includes(invalid.fixPath), 'malformed fix report must NOT be staged');
    assert.ok(invalid.argv.includes('docs(01): update code review report'), 'invalid: report-only message');

    // AC2: fix report absent.
    const missing = drive({ report: null });
    assert.ok(missing.argv, 'missing fix report in --auto must still commit REVIEW.md');
    assert.ok(missing.argv.includes(missing.reviewPath), 'REVIEW.md staged');
    assert.ok(!missing.argv.includes(missing.fixPath), 'absent fix report must NOT be staged');
    assert.ok(missing.argv.includes('docs(01): update code review report'), 'missing: report-only message');

    // Valid path unchanged: both staged.
    const valid = drive({ report: VALID_FIX_REPORT });
    assert.ok(valid.argv.includes(valid.fixPath) && valid.argv.includes(valid.reviewPath), 'valid: both staged');
    assert.ok(valid.argv.includes('docs(01): add code review fix report'), 'valid keeps its message');

    // Out of scope stays out: non-auto and COMMIT_DOCS=false commit no REVIEW.md.
    assert.ok(!drive({ report: '---\nfoo: bar\n---\n', auto: 'false' }).argv, 'non-auto invalid commits nothing');
    assert.ok(!drive({ report: null, docs: 'false' }).argv, 'COMMIT_DOCS=false commits nothing');
  });

  // #5527 observable: run the fence against a real repo and the real `query commit`, then read
  // `git status`. A stubbed argv proves the call, not that REVIEW.md lands or what stays dirty.
  test('T8 — commit_fix_report EXECUTED against real git: REVIEW.md lands; ' +
    'only a malformed report stays', { skip: BASH_SKIP }, (t) => {
    const fence = stepFence(fs.readFileSync(WORKFLOW_PATH, 'utf8'), 'commit_fix_report');
    const git = (cwd, ...args) => gitOrThrow(args, { cwd });
    const REVIEW = '.planning/01-REVIEW.md';
    const FIX = '.planning/01-REVIEW-FIX.md';

    const drive = (report, { ignored = false } = {}) => {
      const dir = createTempGitProject('gsd-5527-');
      t.after(() => cleanup(dir));
      if (ignored) fs.writeFileSync(path.join(dir, '.gitignore'), '.planning/\n');
      fs.writeFileSync(path.join(dir, '.planning', 'config.json'), '{"commit_docs": true}\n');
      fs.writeFileSync(path.join(dir, REVIEW), '---\nstatus: issues_found\n---\n');
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', 'seed');
      fs.writeFileSync(path.join(dir, REVIEW), '---\nstatus: clean\n---\n'); // the --auto re-review rewrite
      fs.writeFileSync(path.join(dir, FIX), report);
      const script = fenceScript(fence, {
        AUTO_MODE: 'true',
        COMMIT_DOCS: 'true',
        PADDED_PHASE: '01',
        REVIEW_PATH: REVIEW,
        FIX_REPORT_PATH: FIX,
      }, [
        'cd ' + JSON.stringify(dir),
        'gsd_run() { ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(TOOLS_PATH) + ' "$@"; }',
      ], [
        // Typed seam: the value the dirty-tree warning is gated on, not the warning's wording.
        'printf "\\n@@DIRTY=%s@@" "${FIX_REPORT_DIRTY-UNSET}"',
      ]);
      const res = runHook('-c', [script], { interpreter: 'bash', timeoutMs: SEAM_DEFAULT_TIMEOUT_MS });
      assertSeamExit(assert, res, 0, 'step must not abort');
      return { status: git(dir, 'status', '--porcelain'), dirty: /@@DIRTY=(.*)@@/.exec(res.stdout)[1] };
    };

    const invalid = drive('---\nfoo: bar\n---\n');
    assert.strictEqual(invalid.dirty, '?? ' + FIX, 'git sees the malformed report: the warning gate is set');
    assert.strictEqual(invalid.status.trim(), '?? ' + FIX, 'REVIEW.md committed; only the malformed report remains');

    const ignoredRun = drive('---\nfoo: bar\n---\n', { ignored: true });
    assert.strictEqual(ignoredRun.status, '', 'gitignored .planning/: tree stays clean');
    assert.strictEqual(ignoredRun.dirty, '', 'git ignores the report: the warning gate is empty');

    const valid = drive(VALID_FIX_REPORT);
    assert.strictEqual(valid.status, '', 'valid report: both committed, tree clean');
  });
});

describe('#5019 — --auto re-review keeps the external reviewer lane evidence', () => {
  let FIX, REVIEW;
  before(() => {
    FIX = fs.readFileSync(WORKFLOW_PATH, 'utf8');
    REVIEW = fs.readFileSync(path.join(ROOT, 'gsd-core', 'workflows', 'code-review.md'), 'utf8');
  });

  // `bash -n` first: a reflow that moves an end marker into a nested construct cuts an unbalanced
  // snippet, which must fail loudly here instead of running a truncated fence.
  const bash = (script, env) => {
    // the launcher's resolved gsd_run, pointed at this tree
    script = `gsd_run() { ${JSON.stringify(process.execPath)} ${JSON.stringify(TOOLS_PATH)} "$@"; }\n${script}`;
    // Run from a file, not `bash -c`: the dispatch fence outgrows the Windows command-line limit
    // (~8K).
    const dir = createTempDir('lane-bash-');
    try {
      const file = path.join(dir, 'snippet.sh');
      fs.writeFileSync(file, script);
      const syntax = runHook('-n', [file], { interpreter: 'bash' });
      assertSeamExit(assert, syntax, 0, 'extracted snippet is not complete shell');
      return requireExited(runHook(file, [], { interpreter: 'bash', env: isolatedEnv({ home: dir, override: env }) }), 'snippet');
    } finally { cleanup(dir); }
  };
  const sandbox = (t, fn) => fn(laneSandbox(t));
  // The child env of a verb run: HOME and every temp dir inside `dir`. The in-process verb run
  // still merges ambient GSD_* keys back in (tests/helpers.cjs runGsdToolsCaptured).
  const hermeticTmp = (dir) => isolatedEnv({ home: dir, override: { TMPDIR: dir, TEMP: dir, TMP: dir } });
  // The typed `reason` of a verb's JSON error; a non-JSON stderr fails with the argv and raw text.
  const reasonOf = (r, argv) => {
    try { return JSON.parse(r.stderr).reason; } catch { return assert.fail(`${JSON.stringify(argv)}: stderr is not JSON: ${r.stderr}`); }
  };
  // The JSON list a run printed; a failed run or non-JSON stdout fails with its raw output.
  const printed = (r, what = 'fence') => {
    assert.strictEqual(r.exitCode, 0, `${what} failed: ${r.stderr}`);
    try { return JSON.parse(r.stdout); } catch { return assert.fail(`${what}: stdout is not JSON: ${r.stdout} ${r.stderr}`); }
  };
  // The env a fresh workflow shell has: the phase layout the real REVIEW_PATH expression derives
  // from.
  const envOf = (sb) => `export TMPDIR="${sb.tmp}" TEMP="${sb.tmp}" TMP="${sb.tmp}"; PHASE_DIR="${sb.dir}"; PADDED_PHASE=01`;
  // The shipped assignment of a step (without a step, the first in the text), never a copy.
  const assignOf = (src, step) => {
    const l = splitLines(step ? stepRegion(src, step) : src).find((x) => x.startsWith('REVIEW_PATH='));
    assert.ok(l, `no REVIEW_PATH assignment in ${step || 'the workflow'}`);
    return l;
  };
  let REVIEW_PATH_EXPR;
  before(() => { REVIEW_PATH_EXPR = assignOf(REVIEW, 'spawn_reviewer'); });
  // A fence's result is shell state: the harness prints the named variables as one JSON array
  // (CONTRIBUTING.md:1088-1090: no text compare of child stdout) and the test parses it.
  const PRINT_VARS = (...names) => `${JSON.stringify(process.execPath)} -e 'process.stdout.write(JSON.stringify(process.argv.slice(1)))' -- ${names.map((n) => `"$${n}"`).join(' ')}`;
  const CALL = 'gsd_run lane-evidence-clear "$REVIEW_PATH" || true';
  // the two removals that only an --fix / --fix --auto run makes (other runs keep their old
  // cleanup)
  const CALL_FLAG = '[ "$FIX_FLAG" != "true" ] || gsd_run lane-evidence-clear "$REVIEW_PATH" || true';
  const FIX_ENV = '; FIX_FLAG=true; FIX_AUTO=true';
  // dispatch_reviewer_lanes run for real; only `review-lane dispatch-step` (it would spawn a CLI)
  // is stubbed to return `results`. It is the one fence that holds EXTERNAL_EVIDENCE_BLOCK and
  // LANE_RUN_DIR, so it owns persisting them.
  const dispatch = (sb, results, auto = false) => bash([
    `${envOf(sb)}${auto ? '; FIX_AUTO=true' : ''}; REPO_ROOT="${sb.dir}"; REVIEW_DEPTH=standard; DIFF_BASE=deadbeef; REVIEW_FILES=(a.ts)`,
    'real_gsd_run() { ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(TOOLS_PATH) + ' "$@"; }',
    'gsd_run() { if [ "$1" = "review-lane" ] && [ "$2" = "dispatch-step" ]; then cat >/dev/null; printf "%s" "$GSD_DISPATCH_JSON"; else real_gsd_run "$@"; fi; }',
    'set -- --codex', stepFence(REVIEW, 'dispatch_reviewer_lanes'),
    PRINT_VARS('EXTERNAL_EVIDENCE_BLOCK')].join('\n'), { GSD_DISPATCH_JSON: JSON.stringify({ ok: true, selection: {}, results }) });
  const laneDirs = (sb) => fs.readdirSync(sb.tmp).filter((n) => n.startsWith('gsd-review-lanes-'));
  const states = (sb) => fs.readdirSync(sb.tmp).filter((n) => n.startsWith('gsd-review-lane-evidence-'));
  // The shipped read snippet of the re-review loop, ending on its exact last line.
  const READ_END = '[ -n "$LANE_EVIDENCE" ] && EXTERNAL_EVIDENCE_BLOCK="$LANE_EVIDENCE"$\'\\n\\n\'';
  const readSnippet = () => lines(stepRegion(FIX, 'auto_iteration_loop'), '# #5019: re-surface', READ_END);
  // What the read snippet leaves in EXTERNAL_EVIDENCE_BLOCK for a block the typed reader returns.
  const shellBlock = (typed) => (typed === '' ? '' : `${typed}\n\n`);
  // The one line of a region that is exactly `call`: a longer line that merely contains it (an
  // `|| { …; lane-evidence-clear … || true; exit 1; }` guard) is not the removal.
  const wholeLine = (region, call) => {
    const found = splitLines(region).filter((x) => x.trim() === call);
    assert.strictEqual(found.length, 1, `exactly one line is ${call}`);
    return found[0];
  };
  const REMOVALS = {
    'cleanup_iteration_backups': () => wholeLine(stepRegion(FIX, 'cleanup_iteration_backups'), CALL),
    'check_empty_scope': () => wholeLine(stepRegion(REVIEW, 'check_empty_scope'), CALL_FLAG),
    // every early exit calls the one shared verb; each site's call is executed, not grepped
    'check_config_gate': () => wholeLine(stepRegion(FIX, 'check_config_gate'), CALL),
    'check_review_exists': () => wholeLine(stepRegion(FIX, 'check_review_exists'), CALL),
    'check_review_status': () => wholeLine(stepRegion(FIX, 'check_review_status'), CALL),
    'spawn_fixer': () => wholeLine(stepRegion(FIX, 'spawn_fixer'), CALL),
    // the reviewer-failure exit derives its own REVIEW_PATH: the step's last fence, its own shell
    'spawn_reviewer': () => {
      const l = splitLines(stepRegion(REVIEW, 'spawn_reviewer'));
      const from = l.lastIndexOf('```bash') + 1;
      return l.slice(from, l.indexOf('```', from)).join('\n');
    },
  };

  for (const [name, snippet] of Object.entries(REMOVALS)) {
    test(`${name}: removal deletes a valid lane dir + state, never anything else`, { skip: SKIP_BASH_BLOCK }, (t) => {
      const run = (sb, content) => {
        fs.writeFileSync(sb.state, content);
        bash(`${envOf(sb)}${FIX_ENV}; ${REVIEW_PATH_EXPR}\n${snippet()}`);
        return { state: fs.existsSync(sb.state), victim: fs.existsSync(path.join(sb.victim, 'keep')) };
      };
      sandbox(t, (sb) => {
        const d = path.join(sb.tmp, 'gsd-review-lanes-abc123'); fs.mkdirSync(d);
        assert.deepStrictEqual(run(sb, 'abc123\nonce\nblock'), { state: false, victim: true });
        assert.strictEqual(fs.existsSync(d), false, 'valid lane dir removed');
      });
      sandbox(t, (sb) => { // traversal: a path is data, not a path
        fs.mkdirSync(path.join(sb.tmp, 'gsd-review-lanes-x'));
        const v = path.join(sb.tmp, 'v'); fs.mkdirSync(v); fs.writeFileSync(path.join(v, 'keep'), 'x');
        assert.deepStrictEqual(run(sb, 'x/../v\nonce\nblock'), { state: false, victim: true });
        assert.strictEqual(fs.existsSync(path.join(v, 'keep')), true, 'path-shaped 6-char line 1 must not reach the victim');
      });
      sandbox(t, (sb) => { // symlinked lane dir pointing at the victim
        const link = path.join(sb.tmp, 'gsd-review-lanes-abc123');
        try { fs.symlinkSync(sb.victim, link); } catch { return t.skip('symlinks unavailable'); }
        assert.deepStrictEqual(run(sb, 'abc123\nonce\nblock'), { state: false, victim: true });
        assert.strictEqual(fs.lstatSync(link).isSymbolicLink(), true, 'a symlinked lane dir is skipped, not unlinked');
      });
      sandbox(t, (sb) => { // wrong length / empty line 1
        const real = ['abc12', 'abc1234'].map((n) => { const d = path.join(sb.tmp, `gsd-review-lanes-${n}`); fs.mkdirSync(d); return d; });
        for (const bad of ['abc12', 'abc1234', '']) assert.deepStrictEqual(run(sb, `${bad}\nonce\nblock`), { state: false, victim: true });
        for (const d of real) assert.strictEqual(fs.existsSync(d), true, 'wrong-length suffix names a real dir: kept');
      });
      sandbox(t, (sb) => { // no state: a no-op that does not fail
        // a lane dir with no state naming it stays
        fs.mkdirSync(path.join(sb.tmp, 'gsd-review-lanes-abc123'));
        // node's own cache dir is no lane
        const laneNames = () => fs.readdirSync(sb.tmp).filter((n) => n !== 'node-compile-cache').sort();
        const before = laneNames();
        const res = bash(`${envOf(sb)}${FIX_ENV}; ${REVIEW_PATH_EXPR}\n${snippet()}`);
        assert.strictEqual(res.exitCode, 0, 'no state: the fence does not fail');
        assert.deepStrictEqual(laneNames(), before, 'no state: nothing in the tmp dir is created or removed');
        assert.strictEqual(fs.existsSync(path.join(sb.victim, 'keep')), true, 'no state: the victim file is kept');
      });
    });
  }

  test('loop read: block only for a fresh state whose suffix names a real lane dir', { skip: SKIP_BASH_BLOCK }, (t) => {
    const read = readSnippet();
    sandbox(t, (sb) => {
      fs.mkdirSync(path.join(sb.tmp, 'gsd-review-lanes-abc123'));
      persistLaneEvidence(sb.review, 'abc123', 'auto', 'BLOCK', sb.tmp);
      const out = () => printed(bash(`${envOf(sb)}; ${REVIEW_PATH_EXPR}\n{\n${read}\n} >/dev/null\n${PRINT_VARS('EXTERNAL_EVIDENCE_BLOCK')}`))[0];
      // the agent sees only what the snippet prints, so it must print the block
      const shown = printed(bash(`${envOf(sb)}; ${REVIEW_PATH_EXPR}\nSHOWN=$(\n${read}\n)\n${PRINT_VARS('SHOWN')}`))[0];
      assert.strictEqual(shown, 'BLOCK');
      // the typed reader owns the rule; the snippet must leave exactly what it returns
      assert.strictEqual(readLaneEvidence(sb.review, sb.tmp), 'BLOCK');
      assert.strictEqual(out(), shellBlock(readLaneEvidence(sb.review, sb.tmp)));
      cleanup(path.join(sb.tmp, 'gsd-review-lanes-abc123'));
      assert.strictEqual(readLaneEvidence(sb.review, sb.tmp), '', 'state without a lane dir');
      assert.strictEqual(out(), '', 'state without a lane dir');
      cleanup(sb.state);
      assert.strictEqual(readLaneEvidence(sb.review, sb.tmp), '', 'absent state');
      assert.strictEqual(out(), '', 'absent state leaves the prompt unchanged');
    });
  });

  test('the evidence block round-trips dispatch to the re-review read, and the cited lane file survives', { skip: SKIP_BASH_BLOCK }, (t) => {
    // The re-review prompt template, run through bash so the block's place in it is executed,
    // not grepped. The reviewer agent that consumes the prompt is not run here: the test ends at
    // the assembled prompt.
    // Bounded by the Agent() call's own `prompt="` ... `")` syntax, not by prose lines inside it.
    const loop = stepRegion(FIX, 'auto_iteration_loop');
    const span = findDispatchCallSpans(loop, 'Agent').map((x) => loop.slice(x.start, x.end))
      .find((c) => c.includes('subagent_type="gsd-code-reviewer"'));
    assert.ok(span, 're-review Agent() call not found');
    const from = span.indexOf('prompt="') + 'prompt="'.length;
    const to = span.lastIndexOf('"');
    assert.ok(from > 'prompt="'.length && to > from, 're-review prompt literal not found');
    const tpl = span.slice(from, to);
    // code-review-fix.md derives REVIEW_PATH with the same expression code-review.md uses: the
    // key must agree.
    const fixPath = lines(FIX, REVIEW_PATH_EXPR, REVIEW_PATH_EXPR);
    sandbox(t, (sb) => {
      const cited = path.join(sb.dir, 'gsd-review-x.md'); fs.writeFileSync(cited, 'lane-only finding');
      const [block] = printed(dispatch(sb, [{ ok: true, slug: 'codex', reviewPath: cited }], true));
      const [lane] = laneDirs(sb);
      fs.writeFileSync(path.join(sb.tmp, lane, 'kept'), 'lane-only finding');
      fs.writeFileSync(sb.review, '---\nstatus: issues_found\n---\n');
      // a FRESH shell: commit_review inherits nothing from dispatch but the persisted state and
      // FIX_AUTO
      bash(`${envOf(sb)}; FIX_AUTO=true; ${REVIEW_PATH_EXPR}; COMMIT_DOCS=false\n${stepFence(REVIEW, 'commit_review')}`);
      // the re-review overwrites REVIEW.md; the lane finding must survive in the state
      fs.writeFileSync(sb.review, '---\nstatus: clean\n---\n');
      const [blockOut, withBlock, withoutBlock] = printed(bash([
        `${envOf(sb)}`, fixPath, '{', readSnippet(), '} >/dev/null', 'BLOCK_OUT="$EXTERNAL_EVIDENCE_BLOCK"',
        `REVIEW_DEPTH=standard; WITH_BLOCK="${tpl}"`,
        `EXTERNAL_EVIDENCE_BLOCK=''; WITHOUT_BLOCK="${tpl}"`,
        PRINT_VARS('BLOCK_OUT', 'WITH_BLOCK', 'WITHOUT_BLOCK')].join('\n')));
      assert.strictEqual(readLaneEvidence(sb.review, sb.tmp), block, 'the persisted state holds the exact block');
      assert.strictEqual(blockOut, shellBlock(block), 'the re-review reads back the persisted block');
      assert.notStrictEqual(withBlock, withoutBlock, 'the block reaches the re-review prompt');
      assert.ok(fs.statSync(path.join(sb.tmp, lane, 'kept')).isFile(), 'the lane dir the reviewer cites survives');
    });
  });

  test('every step derives the same REVIEW_PATH from the phase layout', { skip: SKIP_BASH_BLOCK }, (t) => {
    sandbox(t, (sb) => {
      const sites = [assignOf(REVIEW, 'check_empty_scope'), assignOf(REVIEW, 'dispatch_reviewer_lanes'),
        assignOf(REVIEW, 'spawn_reviewer'), assignOf(FIX)];
      const got = sites.map((site) => printed(bash(`${envOf(sb)}; ${site}\n${PRINT_VARS('REVIEW_PATH')}`), site)[0]);
      assert.deepStrictEqual(got, sites.map(() => `${sb.dir}/01-REVIEW.md`));
    });
  });

  test('a dispatch with no evidence leaves no state and no lane dir', { skip: SKIP_BASH_BLOCK }, (t) => {
    sandbox(t, (sb) => {
      const [block] = printed(dispatch(sb, [{ ok: false, slug: 'codex', reason: 'spawn_failed' }], true), 'dispatch');
      assert.deepStrictEqual([block, laneDirs(sb), states(sb)], ['', [], []], 'no evidence: nothing for the fixer loop to read, so nothing is kept');
    });
  });

  test('the initialize step derives FIX_AUTO=true from --auto and false without it', { skip: SKIP_BASH_BLOCK }, () => {
    // `dispatch` presets FIX_AUTO; this is the one test that runs the derivation the persist
    // fence depends on. Windows node cannot open '/dev/stdin' (the workflow's idiom), so the
    // extracted lines read fd 0 instead; the flag derivation is the same.
    const derive = (flag) => printed(bash([`export GSD_LIB_DIR="${path.join(ROOT, 'gsd-core', 'bin', 'lib')}"; set -- 1${flag}`,
      lines(stepRegion(REVIEW, 'initialize'), '_gsd_flags_err="$(mktemp)"', 'FIX_AUTO=$(echo "$FLAGS_JSON" | node -e "process.stdout.write(String(JSON.parse(require(\'fs\').readFileSync(\'/dev/stdin\',\'utf-8\')).auto))")').replaceAll("'/dev/stdin'", '0'),
      PRINT_VARS('FIX_AUTO')].join('\n')))[0];
    assert.deepStrictEqual([derive(' --auto'), derive('')], ['true', 'false']);
  });

  test('commit_review keeps an auto state and removes a once state, given a valid REVIEW.md, from a fresh shell', { skip: SKIP_BASH_BLOCK }, (t) => {
    const fence = stepFence(REVIEW, 'commit_review');
    const drive = (mode, reviewText) => sandbox(t, (sb) => {
      const lanes = path.join(sb.tmp, 'gsd-review-lanes-abc123'); fs.mkdirSync(lanes);
      persistLaneEvidence(sb.review, 'abc123', mode, 'block', sb.tmp);
      if (reviewText !== null) fs.writeFileSync(sb.review, reviewText);
      // Only what a fresh shell would still know: FIX_AUTO, no LANE_RUN_DIR, no
      // EXTERNAL_EVIDENCE_BLOCK.
      bash(`${envOf(sb)}; FIX_AUTO=true; ${REVIEW_PATH_EXPR}; COMMIT_DOCS=false\n${fence}`);
      return { state: fs.existsSync(sb.state), lanes: fs.existsSync(lanes) };
    });
    const VALID = '---\nstatus: issues_found\n---\n';
    assert.deepStrictEqual(drive('auto', VALID), { state: true, lanes: true });
    assert.deepStrictEqual(drive('once', VALID), { state: false, lanes: false });
    // No fixer loop starts on an invalid or missing REVIEW.md, so nothing may be left for it to
    // clean.
    assert.deepStrictEqual(drive('auto', '# no frontmatter\n'), { state: false, lanes: false }, 'invalid REVIEW.md');
    assert.deepStrictEqual(drive('auto', null), { state: false, lanes: false }, 'missing REVIEW.md');
  });

  test('check_review_exists removes the lane evidence before it exits 1', { skip: SKIP_BASH_BLOCK }, (t) => {
    const fence = lines(stepRegion(FIX, 'check_review_exists'), 'if [ ! -f', 'exit 1') + '\nfi';
    sandbox(t, (sb) => {
      const d = path.join(sb.tmp, 'gsd-review-lanes-abc123'); fs.mkdirSync(d);
      persistLaneEvidence(sb.review, 'abc123', 'auto', 'block', sb.tmp);
      const out = bash(`${envOf(sb)}; PHASE_ARG=1; ${REVIEW_PATH_EXPR}\n${fence}`);
      assert.strictEqual(out.exitCode, 1);
      assert.deepStrictEqual([fs.existsSync(sb.state), fs.existsSync(d), fs.existsSync(path.join(sb.victim, 'keep'))], [false, false, true]);
    });
  });

  test('the lane dir the dispatch fence makes is the one lane-evidence-clear removes', { skip: SKIP_BASH_BLOCK }, (t) => {
    sandbox(t, (sb) => {
      const cited = path.join(sb.dir, 'gsd-review-x.md'); fs.writeFileSync(cited, 'lane-only finding');
      dispatch(sb, [{ ok: true, slug: 'codex', reviewPath: cited }], true);
      assert.deepStrictEqual([laneDirs(sb).length, states(sb).length], [1, 1], 'the real mktemp template makes one dir the state names');
      bash(`${envOf(sb)}; ${REVIEW_PATH_EXPR}\n${CALL}`);
      assert.deepStrictEqual([laneDirs(sb), states(sb)], [[], []], 'the clear verb removes the dir the template made');
    });
  });

  test('a run without --fix --auto persists nothing and keeps its single removal in commit_review', { skip: SKIP_BASH_BLOCK }, (t) => {
    sandbox(t, (sb) => {
      const cited = path.join(sb.dir, 'gsd-review-x.md'); fs.writeFileSync(cited, 'lane-only finding');
      dispatch(sb, [{ ok: true, slug: 'codex', reviewPath: cited }], false);
      assert.deepStrictEqual([laneDirs(sb).length, states(sb).length], [1, 0], 'no state, and the dir stays for the reviewer');
      const [lanes] = laneDirs(sb);
      bash(`${envOf(sb)}; ${REVIEW_PATH_EXPR}; COMMIT_DOCS=false; LANE_RUN_DIR="${path.join(sb.tmp, lanes)}"\n${stepFence(REVIEW, 'commit_review')}`);
      assert.deepStrictEqual(laneDirs(sb), [], 'commit_review removes it, as before #5019');
      // the other removal points leave a state they do not own alone when the run is not
      // --fix / --fix --auto
      persistLaneEvidence(sb.review, 'abc123', 'auto', 'block', sb.tmp);
      // no FIX_FLAG: a shell without it must leave the state alone
      const emptyScope = bash(`${envOf(sb)}; ${REVIEW_PATH_EXPR}\n${REMOVALS.check_empty_scope()}`);
      const failed = bash(`${envOf(sb)}; FIX_AUTO=false; ${REVIEW_PATH_EXPR}\n${REMOVALS.spawn_reviewer()}`);
      assert.deepStrictEqual([emptyScope.exitCode, failed.exitCode], [0, 0], 'a run without the flag must not end on a failing test');
      assert.strictEqual(fs.existsSync(sb.state), true);
      // commit_review of a run without --fix --auto, with no lane dir of its own, leaves another
      // run's state alone, also when its shell holds no FIX_AUTO
      bash(`${envOf(sb)}; ${REVIEW_PATH_EXPR}; COMMIT_DOCS=false\n${stepFence(REVIEW, 'commit_review')}`);
      assert.strictEqual(fs.existsSync(sb.state), true, 'commit_review without --fix --auto keeps another run\'s persisted state');
    });
  });

  test('the reviewer-failure fence clears the state from a fresh shell', { skip: SKIP_BASH_BLOCK }, (t) => {
    sandbox(t, (sb) => {
      const lanes = sb.lane('abc123');
      persistLaneEvidence(sb.review, 'abc123', 'auto', 'block', sb.tmp);
      // neither REVIEW_PATH nor LANE_RUN_DIR crosses a fence boundary
      bash(`${envOf(sb)}\n${REMOVALS.spawn_reviewer()}`);
      assert.deepStrictEqual([fs.existsSync(sb.state), fs.existsSync(lanes)], [false, false]);
    });
  });

  test('the reviewer-failure fence removes a --fix --auto lane dir that no state names', { skip: SKIP_BASH_BLOCK }, (t) => {
    const keeps = ['true', 'false'].map((fixAuto) => sandbox(t, (sb) => {
      const lanes = sb.lane('abc123');
      bash(`${envOf(sb)}; FIX_AUTO=${fixAuto}; ${REVIEW_PATH_EXPR}; LANE_RUN_DIR="${lanes}"\n${REMOVALS.spawn_reviewer()}`);
      return fs.existsSync(lanes);
    }));
    // A run without --fix --auto keeps its cleanup unchanged (#5019 out of scope).
    assert.deepStrictEqual(keeps, [false, true]);
  });

  test('a stdin read failure in persist still lets commit_review remove the lane dir, from a fresh shell', { skip: SKIP_BASH_BLOCK }, (t) => {
    sandbox(t, (sb) => {
      const lanes = sb.lane('abc123');
      // A directory as stdin makes the persist's read fail (EISDIR):
      // it leaves a `once` state that names the lane dir.
      bash(`${envOf(sb)}; ${REVIEW_PATH_EXPR}\ngsd_run lane-evidence-persist "$REVIEW_PATH" abc123 auto < "${sb.dir}" || true`);
      assert.strictEqual(fs.existsSync(lanes), true, 'the dir the reviewer cites survives until commit_review');
      assert.strictEqual(fs.existsSync(sb.state), true, 'a state is left so the clear can find the dir');
      bash(`${envOf(sb)}; FIX_AUTO=true; ${REVIEW_PATH_EXPR}; COMMIT_DOCS=false\n${stepFence(REVIEW, 'commit_review')}`);
      assert.deepStrictEqual([fs.existsSync(lanes), fs.existsSync(sb.state), fs.existsSync(path.join(sb.victim, 'keep'))], [false, false, true]);
    });
  });

  test('a failed state write in persist still lets commit_review remove the lane dir it was given', { skip: SKIP_BASH_BLOCK }, (t) => {
    const fence = stepFence(REVIEW, 'commit_review');
    const drive = (reviewText, writeFails = true) => sandbox(t, (sb) => {
      const lanes = sb.lane('abc123');
      // A non-empty directory at the state path makes the persist's rename fail on every platform.
      if (writeFails) { fs.mkdirSync(sb.state); fs.writeFileSync(path.join(sb.state, 'x'), 'x'); }
      bash(`${envOf(sb)}; ${REVIEW_PATH_EXPR}\nprintf '%s' blk | gsd_run lane-evidence-persist "$REVIEW_PATH" abc123 auto || true`);
      fs.writeFileSync(sb.review, reviewText);
      bash(`${envOf(sb)}; FIX_AUTO=true; ${REVIEW_PATH_EXPR}; COMMIT_DOCS=false; LANE_RUN_DIR="${lanes}"\n${fence}`);
      return fs.existsSync(lanes);
    });
    assert.strictEqual(drive('# no frontmatter\n'), false, 'no state names the dir, so commit_review removes it itself');
    assert.strictEqual(drive('---\nstatus: issues_found\n---\n'), false, 'a valid REVIEW.md: no state, so no loop reads the dir');
    assert.strictEqual(drive('---\nstatus: issues_found\n---\n', false), true, 'control: a persisted state keeps the dir for the fixer loop');
  });

  test('lane-evidence-clear: no argument is a usage error; an absent file is a quiet no-op', (t) => {
    const dir = createTempDir('gsd-5019-'); t.after(() => cleanup(dir));
    const env = hermeticTmp(dir);
    const noArg = runGsdToolsCaptured(['lane-evidence-clear'], dir, { ...env, GSD_JSON_ERRORS: '1' });
    assert.notStrictEqual(noArg.exitCode, 0);
    assert.strictEqual(reasonOf(noArg, ['lane-evidence-clear']), 'usage');
    const none = runGsdToolsCaptured(['lane-evidence-clear', path.join(dir, '01-REVIEW.md')], dir, env);
    assert.strictEqual(none.exitCode, 0);
  });

  // Hostile argv reaches the verb as opaque data (no shell sits between the test and the verb):
  // each pins its verdict, exit 0 or the typed `usage` error, and a usage error leaves no
  // state behind.
  const hostilePaths = (probe) => ['', '   ', `;touch ${probe};`, '$(touch ' + probe + ')', '--json-errors', 'a'.repeat(4096), 'é中\u{1F600}', '/', 'a//b', 'a b/01-REVIEW.md', 'a\nb'];
  test('lane-evidence verbs: empty, whitespace, shell-metacharacter and flag-shaped argv fail soft', (t) => {
    const dir = createTempDir('gsd-5019-'); t.after(() => cleanup(dir));
    const probe = path.join(dir, 'pwned');
    const review = path.join(dir, '01-REVIEW.md');
    // an empty-stdin persist removes a lane dir under TMPDIR: keep it inside `dir`
    const env = { ...hermeticTmp(dir), GSD_JSON_ERRORS: '1' };
    const hostile = hostilePaths(probe);
    // A review path is opaque data except the empty string and a lone flag name.
    const asPath = (arg) => (arg === '' || arg === '--json-errors' ? 'usage' : 'ok');
    // [argv, verdict]. A lone-argument persist lacks suffix and mode; a bad suffix or mode is a
    // usage error from persistLaneEvidence; a hostile review path with valid suffix and mode
    // is data.
    const cases = [];
    for (const arg of hostile) {
      cases.push([['lane-evidence-clear', arg], asPath(arg)], [['lane-evidence-read', arg], asPath(arg)], [['lane-evidence-persist', arg], 'usage']);
      cases.push([['lane-evidence-persist', arg, 'abc123', 'auto'], asPath(arg)], [['lane-evidence-persist', review, arg, 'auto'], 'usage'], [['lane-evidence-persist', review, 'abc123', arg], 'usage']);
    }
    // flag shapes: a repeated flag is accepted; malformed `--flag=value` assignments are usage
    // errors
    cases.push([['lane-evidence-clear', review, '--keep-auto', '--keep-auto'], 'ok'], [['lane-evidence-clear', review, '--keep-auto='], 'usage'], [['lane-evidence-clear', review, '--keep-auto==1'], 'usage']);
    for (const [argv, verdict] of cases) {
      const before = fs.readdirSync(dir).sort();
      const r = runGsdToolsCaptured(argv, dir, env);
      // a stack trace would not parse as the typed usage error
      assert.deepStrictEqual([r.exitCode === 0 ? 'ok' : reasonOf(r, argv)], [verdict], `${JSON.stringify(argv)}: exit ${r.exitCode}, ${r.stderr}`);
      if (verdict === 'usage') assert.deepStrictEqual(fs.readdirSync(dir).sort(), before, `${JSON.stringify(argv)}: a usage error leaves no file behind`);
    }
    assert.strictEqual(fs.existsSync(probe), false, 'argv was never shell-evaluated');
  });

  // The CLI rows above persist an empty block (empty stdin), which only removes a lane dir; a
  // non-empty block reaches the state-path and write code.
  test('lane-evidence-persist: a hostile review path with a block is stored as data under tmp', (t) => {
    const dir = createTempDir('gsd-5019-'); t.after(() => cleanup(dir));
    const probe = path.join(dir, 'pwned');
    fs.mkdirSync(path.join(dir, 'gsd-review-lanes-abc123'));
    for (const arg of hostilePaths(probe).filter((a) => a !== '' && a !== '--json-errors')) {
      persistLaneEvidence(arg, 'abc123', 'auto', 'BLOCK', dir);
      assert.strictEqual(readLaneEvidence(arg, dir), 'BLOCK', JSON.stringify(arg));
      assert.ok(fs.existsSync(laneStatePath(arg, dir)), JSON.stringify(arg));
    }
    assert.strictEqual(fs.readdirSync(dir).filter((n) => n.startsWith('gsd-review-lane-evidence-')).length,
      new Set(hostilePaths(probe).filter((a) => a !== '' && a !== '--json-errors')).size, 'one state file per distinct path, all under dir');
    assert.strictEqual(fs.existsSync(probe), false, 'the review path was never shell-evaluated');
  });

  test('lane-evidence verbs: an unknown flag or one positional past the registry bound is a usage error', (t) => {
    const dir = createTempDir('gsd-5019-'); t.after(() => cleanup(dir));
    const review = path.join(dir, '01-REVIEW.md');
    const env = hermeticTmp(dir);
    const cases = [
      ['lane-evidence-clear', review, '--weird'],
      ['lane-evidence-clear', review, '--keep-auto', 'x'],
      ['lane-evidence-read', review, 'x'],
      ['lane-evidence-persist', review, 'abc123', 'auto', 'x'],
    ];
    for (const argv of cases) {
      const r = runGsdToolsCaptured(argv, dir, { ...env, GSD_JSON_ERRORS: '1' });
      assert.notStrictEqual(r.exitCode, 0, JSON.stringify(argv));
      assert.strictEqual(reasonOf(r, argv), 'usage', JSON.stringify(argv));
    }
    assert.strictEqual(runGsdToolsCaptured(['lane-evidence-clear', review, '--keep-auto'], dir, env).exitCode, 0);
  });
});

// ---------------------------------------------------------------------------
// #4100 — `--auto` converges when nothing is left in fix scope.
//
// Before: the loop stopped only on a re-review returning `status: clean`. A review whose remaining
// findings were all out of scope (Info, or Necessity without --all) never reaches clean, so the
// loop re-spawned the fixer with zero in-scope findings until MAX_ITERATIONS and printed the
// degradation warning over a run that had nothing left to do. The fixer's own `findings_in_scope`
// is the scope authority; `_gsd_fix_scope_empty` reads it strictly — only a frontmatter value of 0
// proves zero scope, and anything unusable keeps the old behavior.
// ---------------------------------------------------------------------------
describe('#4100 — code-review-fix --auto zero-scope convergence', () => {
  const fc = require('./helpers/fast-check-setup.cjs');

  function scopeHelper() {
    const src = fs.readFileSync(WORKFLOW_PATH, 'utf8');
    const lines = stepRegion(src, 'auto_iteration_loop').replace(/\r\n/g, '\n').split('\n');
    const start = lines.findIndex((l) => l === '  _gsd_fix_scope_empty() {');
    assert.notStrictEqual(start, -1, '_gsd_fix_scope_empty helper must exist in auto_iteration_loop');
    const end = lines.findIndex((l, i) => i > start && l === '  }');
    assert.notStrictEqual(end, -1, '_gsd_fix_scope_empty helper must close');
    return lines.slice(start, end + 1).join('\n');
  }

  function probe(reportBody, { name = '01-REVIEW-FIX.md', write = true } = {}) {
    const dir = createTempDir('gsd-4100-scope-');
    try {
      const report = path.join(dir, name);
      if (write) fs.writeFileSync(report, reportBody);
      const script = [
        'set -euo pipefail',
        scopeHelper(),
        'if _gsd_fix_scope_empty "$P"; then echo yes; else echo no; fi',
      ].join('\n');
      const res = runHook('-c', [script], {
        interpreter: 'bash', env: isolatedEnv({ home: dir, override: { P: report } }),
      });
      assertSeamExit(assert, res, 0, 'the helper must never abort the loop');
      return { verdict: res.stdout.trim(), pwned: fs.existsSync(path.join(dir, 'pwned')) };
    } finally { cleanup(dir); }
  }

  const report = (value, eol = '\n') =>
    ['---', 'status: all_fixed', `findings_in_scope: ${value}`, 'fixed: 0', 'skipped: 0', '---', '', 'body'].join(eol);

  test(
    'boundary: 0 proves zero scope, 1 and -1 do not, 00 is zero, CRLF is honored',
    { skip: BASH_SKIP }, () => {
    assert.strictEqual(probe(report('0')).verdict, 'yes', 'limit: 0 in scope');
    assert.strictEqual(probe(report('1')).verdict, 'no', 'limit+1: 1 in scope');
    assert.strictEqual(probe(report('-1')).verdict, 'no', 'limit-1: a negative count is malformed, not zero');
    assert.strictEqual(probe(report('00')).verdict, 'yes', 'a zero-padded zero is still zero');
    assert.strictEqual(probe(report('0', '\r\n')).verdict, 'yes', 'a CRLF report is read the same');
  });

  test('never proves zero from unusable input', { skip: BASH_SKIP }, () => {
    assert.strictEqual(probe(report('')).verdict, 'no', 'blank value');
    assert.strictEqual(probe(report('none')).verdict, 'no', 'non-numeric value');
    assert.strictEqual(probe(['---', 'status: all_fixed', '---'].join('\n')).verdict, 'no', 'absent key');
    assert.strictEqual(probe('findings_in_scope: 0\n').verdict, 'no', 'no frontmatter');
    assert.strictEqual(probe(['---', 'status: partial', '---', 'findings_in_scope: 0'].join('\n')).verdict, 'no',
      'the key in the body is not the frontmatter');
    assert.strictEqual(probe('', { write: false }).verdict, 'no', 'missing report');
    const hostile = probe(report('0'), { name: 'a;$(touch pwned)`touch pwned`.md' });
    assert.strictEqual(hostile.verdict, 'yes', 'a hostile path is data');
    assert.strictEqual(hostile.pwned, false, 'and is never executed');
  });

  test('property: zero scope iff findings_in_scope is zero', { skip: BASH_SKIP }, () => {
    fc.assert(
      fc.property(fc.nat({ max: 5000 }), (n) => probe(report(String(n))).verdict === (n === 0 ? 'yes' : 'no')),
      { numRuns: 25 },
    );
  });

  test('the loop consults the helper before iterating and after every fixer pass', () => {
    const region = stepRegion(fs.readFileSync(WORKFLOW_PATH, 'utf8'), 'auto_iteration_loop');
    const calls = region.split('_gsd_fix_scope_empty "${FIX_REPORT_PATH}"').length - 1;
    assert.ok(calls >= 2, 'helper must gate the loop entry and each iteration: found ' + calls);
    assert.ok(region.includes('while [ "$NO_SCOPE_LEFT" = false ] && [ $ITERATION -lt $MAX_ITERATIONS ]; do'),
      'the loop must not start once nothing is in scope');
    assert.ok(region.includes('if [ "$NO_SCOPE_LEFT" = false ] && [ "$REREVIEW_FAILED" = false ] &&\n    [ $ITERATION -ge $MAX_ITERATIONS ]; then'),
      'the degradation warning must not fire on a zero-scope or an unverified stop');
  });

  test(
    'the fix summary does not claim resolution when nothing was in scope',
    { skip: BASH_SKIP }, () => {
    const region = stepRegion(fs.readFileSync(WORKFLOW_PATH, 'utf8'), 'present_results').replace(/\r\n/g, '\n');
    const lines = region.split('\n');
    const marker = lines.findIndex((l) => l.includes('All issues resolved.'));
    assert.notStrictEqual(marker, -1);
    let start = marker;
    while (start > 0 && !/^```bash\s*$/.test(lines[start])) start--;
    let end = marker;
    while (end < lines.length && !/^```\s*$/.test(lines[end])) end++;
    const fence = lines.slice(start + 1, end).join('\n');
    // #6699: the all_fixed line consults the review history through gsd_run, so the fence runs in a
    // real project with a phase directory and the launcher's gsd_run (an unreadable history never
    // prints "All issues resolved.").
    const project = createTempDir('gsd-4100-present-');
    const phaseDir = path.join(project, '.planning', 'phases', '01-x');
    fs.mkdirSync(phaseDir, { recursive: true });
    const gsdRun = `gsd_run() { ${JSON.stringify(process.execPath)} ${JSON.stringify(TOOLS_PATH)} "$@"; }`;
    const run = (inScope) => runHook('-c', [`cd ${JSON.stringify(project)}\n${gsdRun}\n${fence}`], {
      interpreter: 'bash',
      env: { ...process.env, FIX_STATUS: 'all_fixed', FINDINGS_IN_SCOPE: inScope, FIX_SCOPE: 'critical_warning',
        FIX_REPORT_PATH: path.join(phaseDir, '01-REVIEW-FIX.md'), REVIEW_PATH: 'y', PHASE_NUMBER: '1',
        PHASE_DIR: phaseDir, PADDED_PHASE: '01' },
    }).stdout;
    try {
      const zero = run('0');
      assert.ok(zero.includes('No findings were in fix scope'), 'zero scope says so');
      assert.ok(!zero.includes('All issues resolved.'), 'and does not claim resolution');
      assert.ok(run('2').includes('All issues resolved.'), 'a real all_fixed run is unchanged');
    } finally { cleanup(project); }
  });
});

// ---------------------------------------------------------------------------
// #5876 — gsd-code-fixer fast-forwards the branch the fixes were made for, in the
// worktree that has it checked out, not in the first `git worktree list` entry
// (the main checkout). The shipped setup_worktree and cleanup-tail fences run
// verbatim against a real repo with a linked worktree.
// ---------------------------------------------------------------------------
describe('#5876 — gsd-code-fixer cleanup fast-forwards the worktree that owns $branch', () => {
  const FIXER_COPIES = [
    path.join('agents', 'gsd-code-fixer.md'),
    path.join('agents', 'gsd-code-fixer.compact.md'),
    path.join('pi', 'package-agents', 'gsd-code-fixer.md'),
  ];
  const GIT_ENV = {
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid',
    GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid',
    GIT_TERMINAL_PROMPT: '0',
  };

  /** Every bash fence of <step name="setup_worktree">, in order: [setup, cleanup tail]. */
  function setupFences(rel) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
    const open = src.indexOf('<step name="setup_worktree">');
    assert.notStrictEqual(open, -1, `${rel}: setup_worktree step not found`);
    const lines = splitLines(src.slice(open, src.indexOf('</step>', open)));
    const fences = [];
    let start = -1;
    lines.forEach((line, i) => {
      if (start === -1 && /^```bash\s*$/.test(line)) start = i + 1;
      else if (start !== -1 && /^```\s*$/.test(line)) { fences.push(lines.slice(start, i).join('\n')); start = -1; }
    });
    assert.ok(fences.length >= 2, `${rel}: expected a setup fence and a cleanup-tail fence, got ${fences.length}`);
    return fences;
  }

  const runBash = (cwd, script) => runHook('-c', [script], {
    interpreter: 'bash', cwd, timeoutMs: SEAM_DEFAULT_TIMEOUT_MS, env: { ...process.env, ...GIT_ENV },
  });
  /** Run one git command in `cwd` and return its trimmed stdout. */
  const gitOut = (cwd, args) => runBash(cwd, `git ${args}`).stdout.trim();

  /** repo (main, on `main`) + a linked worktree on `feature`; the root name carries a space. */
  function fixture() {
    const base = createTempDir('gsd-5876-');
    const root = path.join(base, 'with space');
    fs.mkdirSync(root);
    const repo = path.join(root, 'repo');
    const featureWt = path.join(root, 'feature-wt');
    fs.mkdirSync(repo);
    gitOrThrow(['init', '-q', '-b', 'main'], { cwd: repo });
    gitOrThrow(['commit', '-q', '--allow-empty', '-m', 'base'], { cwd: repo, env: { ...process.env, ...GIT_ENV } });
    gitOrThrow(['worktree', 'add', '-q', '-b', 'feature', featureWt], { cwd: repo });
    gitOrThrow(['commit', '-q', '--allow-empty', '-m', 'feature work'], { cwd: featureWt, env: { ...process.env, ...GIT_ENV } });
    const phaseDir = path.join(root, 'phase');
    fs.mkdirSync(phaseDir);
    return { base, root, repo, featureWt, phaseDir };
  }

  function run(rel, cwd, phaseDir, featureWt, between) {
    const [setup, cleanup] = setupFences(rel);
    const script = `padded_phase=06\nphase_dir=${JSON.stringify(phaseDir)}\nFEATURE_WT=${JSON.stringify(featureWt)}\n${setup}\n`
      + 'git commit -q --allow-empty -m "fix(06): CR-01"\n'
      + `${between || ''}\n${cleanup}\n`;
    return runBash(cwd, script);
  }

  for (const rel of FIXER_COPIES) {
    describe(rel, { skip: BASH_SKIP }, () => {
      test('from a linked worktree, the fixes land on $branch and the main checkout is untouched', () => {
        const f = fixture();
        try {
          const r = run(rel, f.featureWt, f.phaseDir, f.featureWt);
          assert.strictEqual(r.exitCode, 0, `fixer shell failed: ${r.stderr}${r.stdout}`);
          assert.strictEqual(gitOut(f.featureWt, 'log -1 --format=%s feature'), 'fix(06): CR-01', '$branch gets the fix commit');
          assert.strictEqual(gitOut(f.repo, 'log -1 --format=%s main'), 'base', 'main is not fast-forwarded');
          assert.strictEqual(gitOut(f.repo, 'branch --list "gsd-reviewfix/*"'), '', 'the temp branch is deleted after the fast-forward');
        } finally { cleanup(f.base); }
      });

      test('the fixer worktree is placed inside the session checkout, also when started from a subdirectory', () => {
        const f = fixture();
        try {
          const sub = path.join(f.featureWt, 'src', 'deep');
          fs.mkdirSync(sub, { recursive: true });
          const r = run(rel, sub, f.phaseDir, f.featureWt, 'echo "WT_PATH=$wt"');
          assert.strictEqual(r.exitCode, 0, `fixer shell failed: ${r.stderr}${r.stdout}`);
          const printed = /^WT_PATH=(.*)$/m.exec(r.stdout);
          assert.ok(printed, `the fence exposes $wt: ${r.stdout}`);
          assert.ok(fs.realpathSync(path.dirname(printed[1])).startsWith(fs.realpathSync(path.join(f.featureWt, '.claude', 'worktrees'))),
            `$wt lives under the session worktree's .claude/worktrees, got ${printed[1]}`);
          assert.strictEqual(gitOut(f.featureWt, 'log -1 --format=%s feature'), 'fix(06): CR-01');
        } finally { cleanup(f.base); }
      });

      test('with no worktree holding $branch, nothing is merged, the temp branch is preserved and the warning says so', () => {
        const f = fixture();
        try {
          const r = run(rel, f.featureWt, f.phaseDir, f.featureWt, 'git -C "$FEATURE_WT" checkout -q --detach');
          assert.strictEqual(r.exitCode, 0, `fixer shell failed: ${r.stderr}${r.stdout}`);
          assert.ok(r.stdout.includes('WARN: could not fast-forward feature to gsd-reviewfix/06-'), `warning names $branch: ${r.stdout}`);
          assert.ok(r.stdout.includes('<no worktree has it checked out>'), `warning says no worktree owns it: ${r.stdout}`);
          assert.strictEqual(gitOut(f.repo, 'log -1 --format=%s main'), 'base', 'main is not touched');
          assert.notStrictEqual(gitOut(f.repo, 'branch --list "gsd-reviewfix/*"'), '', 'the temp branch is preserved');
        } finally { cleanup(f.base); }
      });

      test('from the primary checkout, the outcome is unchanged', () => {
        const f = fixture();
        try {
          const r = run(rel, f.repo, f.phaseDir, f.featureWt);
          assert.strictEqual(r.exitCode, 0, `fixer shell failed: ${r.stderr}${r.stdout}`);
          assert.strictEqual(gitOut(f.repo, 'log -1 --format=%s main'), 'fix(06): CR-01');
          assert.strictEqual(gitOut(f.featureWt, 'log -1 --format=%s feature'), 'feature work', 'the linked branch is untouched');
          assert.strictEqual(gitOut(f.repo, 'branch --list "gsd-reviewfix/*"'), '');
        } finally { cleanup(f.base); }
      });

      test('a diverged $branch preserves the temp branch and the warning names the branch and its worktree', () => {
        const f = fixture();
        try {
          const r = run(rel, f.featureWt, f.phaseDir, f.featureWt, 'git -C "$FEATURE_WT" commit -q --allow-empty -m concurrent');
          assert.strictEqual(r.exitCode, 0, `fixer shell failed: ${r.stderr}${r.stdout}`);
          assert.ok(r.stdout.includes('WARN: could not fast-forward feature to gsd-reviewfix/06-'), `warning names $branch: ${r.stdout}`);
          assert.ok(r.stdout.includes(fs.realpathSync(f.featureWt)), `warning names the worktree the merge was tried in: ${r.stdout}`);
          assert.strictEqual(gitOut(f.repo, 'log -1 --format=%s main'), 'base', 'main is not touched');
          assert.notStrictEqual(gitOut(f.repo, 'branch --list "gsd-reviewfix/*"'), '', 'the temp branch is preserved for a manual merge');
        } finally { cleanup(f.base); }
      });
    });
  }
});

// ---------------------------------------------------------------------------
// #6916 — a re-review must replace REVIEW.md. When the reviewer's Write is refused the old file
// stays, and its status read as the new verdict. The loop compares REVIEW.md with its .iterN.md
// backup after the re-review and stops, with the fixes unverified, when the file did not change.
// ---------------------------------------------------------------------------
describe('#6916 — --auto stops on a re-review that did not replace REVIEW.md', () => {
  const WORKFLOW_REL = path.join('gsd-core', 'workflows', 'code-review-fix.md');
  const OLD_REVIEW = '---\nstatus: issues_found\n---\nsentinel-6916\n';

  // The shipped blocks before and after Agent() run in two separate shells, as the host runs them; the stub
  // reviewer writes `stubReview` (nothing when null) between them. FIXER=true marks a loop that went on to
  // spawn the fixer.
  function runLoop(t, stubReview, staleMarker = false) {
    const dir = createTempDir('gsd-6916-');
    t.after(() => cleanup(dir));
    if (staleMarker) fs.writeFileSync(path.join(dir, '01-REVIEW.unverified'), '');
    const review = path.join(dir, '01-REVIEW.md');
    fs.writeFileSync(review, OLD_REVIEW);
    const env = isolatedEnv({ home: dir, override: { STATE_FILE: path.join(dir, 'state.json') } });
    const run = (script) => runBash(script, { stdout: '', rc: 0 }, { setE: false, env });
    run([
      `PHASE_DIR="${dir}"; PADDED_PHASE=01; ITERATION=1`,
      // the whole path fence: the same rm line also ends present_results, so it cannot anchor itself
      ...span(WORKFLOW_REL, 'REVIEW_PATH="${PHASE_DIR}', 'FIX_REPORT_PATH='),
      ...span(WORKFLOW_REL, '# Backup previous REVIEW.md', 'fi'),
    ]);
    if (stubReview !== null) fs.writeFileSync(review, stubReview);
    run([
      `PHASE_DIR="${dir}"; PADDED_PHASE=01; ITERATION=1; REVIEW_PATH="${review}"; FIXER=false`,
      ...span(WORKFLOW_REL, 'REREVIEW_FAILED=false', 'REREVIEW_FAILED=false'),
      'while :; do',
      ...span(WORKFLOW_REL, 'NEW_STATUS=$(', 'echo "Issues remain'),
      '  FIXER=true; break',
      'done',
      'printf \'{"fixer":%s,"newStatus":"%s","failed":%s}\' "$FIXER" "${NEW_STATUS-}" "$REREVIEW_FAILED" > "$STATE_FILE"',
    ]);
    return { dir, ...JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')), review: fs.readFileSync(review, 'utf8') };
  }

  test('a re-review that writes nothing stops the loop before the fixer', { skip: BASH_SKIP }, (t) => {
    const r = runLoop(t, null);
    assert.strictEqual(r.fixer, false, 'the fixer must not run on a stale verdict');
    assert.strictEqual(r.failed, true);
    assert.strictEqual(r.review, OLD_REVIEW, 'the old review stays in place');
  });

  test('a re-review that writes a review without a status stops the loop before the fixer',
    { skip: BASH_SKIP }, (t) => {
    const r = runLoop(t, '---\n---\nnew\n');
    assert.strictEqual(r.fixer, false);
    assert.strictEqual(r.failed, true);
  });

  test('a re-review that writes status clean converges', { skip: BASH_SKIP }, (t) => {
    const r = runLoop(t, '---\nstatus: clean\n---\n');
    assert.strictEqual(r.fixer, false, 'no fixer after convergence');
    assert.deepStrictEqual([r.newStatus, r.failed], ['clean', false]);
  });

  test('a re-review with new open findings goes on to the fixer', { skip: BASH_SKIP }, (t) => {
    const r = runLoop(t, '---\nstatus: issues_found\n---\nnew\n');
    assert.deepStrictEqual([r.fixer, r.failed], [true, false]);
  });

  // present_results runs in a later step, and the host runs each of its fences in a fresh shell: a fence sees
  // only the files the loop left behind. Returns whether the all-fixed
  // fence went on to claim a resolution.
  function presented(dir) {
    const fix = path.join(dir, '01-REVIEW-FIX.md');
    fs.writeFileSync(fix, '---\nstatus: all_fixed\n---\n');
    const consulted = path.join(dir, 'consulted');
    const env = isolatedEnv({
      home: dir,
      override: {
        FIX_REPORT_PATH: fix, REVIEW_PATH: path.join(dir, '01-REVIEW.md'), CONSULTED: consulted,
        FIX_STATUS: 'all_fixed', FINDINGS_IN_SCOPE: '1',
      },
    });
    for (const fence of stepFences(fs.readFileSync(WORKFLOW_PATH, 'utf8'), 'present_results')) {
      const script = `gsd_run() { [ "$2" != review.open-findings ] || : > "$CONSULTED"; }\n${fence}`;
      requireExited(runHook('-c', [script], { interpreter: 'bash', env }), 'present_results');
    }
    return fs.existsSync(consulted);
  }

  test('present_results reports the fixes unverified after a failed re-review', { skip: BASH_SKIP }, (t) => {
    const loop = runLoop(t, null);
    assert.strictEqual(presented(loop.dir), false, 'no success claim over an unverified re-review');
    assert.strictEqual(fs.existsSync(path.join(loop.dir, '01-REVIEW.unverified')), false, 'the marker is spent');
  });

  test('a missing fix report still removes the unverified marker', { skip: BASH_SKIP }, (t) => {
    const { dir } = runLoop(t, null);
    const env = isolatedEnv({
      home: dir,
      override: { FIX_REPORT_PATH: path.join(dir, 'absent.md'), REVIEW_PATH: path.join(dir, '01-REVIEW.md') },
    });
    const fence = stepFences(fs.readFileSync(WORKFLOW_PATH, 'utf8'), 'present_results')[0];
    requireExited(runHook('-c', [fence], { interpreter: 'bash', env }), 'present_results');
    assert.strictEqual(fs.existsSync(path.join(dir, '01-REVIEW.unverified')), false);
  });

  // One fence of `step`, run in a fresh shell; gsd_run records each commit's arguments in `commits`.
  function commitsOf(dir, src, step, marker, override) {
    const commits = path.join(dir, 'commits');
    const fence = stepFences(fs.readFileSync(src, 'utf8'), step).find((f) => f.includes(marker));
    const env = isolatedEnv({ home: dir, override: { COMMIT_DOCS: 'true', ...override, COMMITS: commits } });
    const script = `gsd_run() { [ "$2" != commit ] || printf '%s\\n' "$@" >> "$COMMITS"; }\n${fence}`;
    const r = runHook('-c', [script], { interpreter: 'bash', env });
    requireExited(r, step);
    return { exitCode: r.exitCode, committed: fs.existsSync(commits) ? splitLines(fs.readFileSync(commits, 'utf8')) : [] };
  }

  test('commit_fix_report leaves an unverified REVIEW.md out of the commit', { skip: BASH_SKIP }, (t) => {
    const { dir } = runLoop(t, '---\n---\nnew\n');
    const review = path.join(dir, '01-REVIEW.md');
    const fix = path.join(dir, '01-REVIEW-FIX.md');
    fs.writeFileSync(fix, '---\nstatus: all_fixed\n---\n');
    const r = commitsOf(dir, WORKFLOW_PATH, 'commit_fix_report', 'COMMIT_FILES=()', {
      AUTO_MODE: 'true', REVIEW_PATH: review, FIX_REPORT_PATH: fix, HAS_STATUS: 'valid', PADDED_PHASE: '01',
    });
    assert.deepStrictEqual([r.committed.includes(fix), r.committed.includes(review)], [true, false]);
  });

  test('cleanup keeps the backups when an unverified review still says clean', { skip: BASH_SKIP }, (t) => {
    const dir = createTempDir('gsd-6916-');
    t.after(() => cleanup(dir));
    const review = path.join(dir, '01-REVIEW.md');
    const backup = path.join(dir, '01-REVIEW.iter1.md');
    fs.writeFileSync(review, '---\nstatus: clean\n---\n');
    fs.writeFileSync(backup, 'x');
    fs.writeFileSync(path.join(dir, '01-REVIEW.unverified'), '');
    commitsOf(dir, WORKFLOW_PATH, 'cleanup_iteration_backups', 'FINAL_STATUS=', {
      AUTO_MODE: 'true', COMMIT_DOCS: 'false', REVIEW_PATH: review,
      FIX_REPORT_PATH: path.join(dir, '01-REVIEW-FIX.md'), PADDED_PHASE: '01',
    });
    assert.strictEqual(fs.existsSync(backup), true);
  });

  for (const [name, current, stale] of [
    ['a repeat review the reviewer did not replace is not committed', 'two', true],
    ['a repeat review the reviewer replaced is committed', 'new', false],
  ]) {
    test(name, { skip: BASH_SKIP }, (t) => {
      const dir = createTempDir('gsd-6916-');
      t.after(() => cleanup(dir));
      const body = (n) => `---\nstatus: issues_found\n---\n${n}\n`;
      for (const [k, n] of [[9, 'one'], [10, 'two']]) fs.writeFileSync(path.join(dir, `01-REVIEW.pass-${k}.md`), body(n));
      fs.writeFileSync(path.join(dir, '01-REVIEW.md'), body(current));
      const src = path.join(path.dirname(WORKFLOW_PATH), 'code-review.md');
      const r = commitsOf(dir, src, 'commit_review', 'HAS_STATUS=', { PHASE_DIR: dir, PADDED_PHASE: '01' });
      assert.deepStrictEqual([r.exitCode, r.committed.includes(path.join(dir, '01-REVIEW.md'))], [stale ? 1 : 0, !stale]);
    });
  }

  test('a marker left by an interrupted run does not taint a converged loop', { skip: BASH_SKIP }, (t) => {
    assert.strictEqual(presented(runLoop(t, '---\nstatus: clean\n---\n', true).dir), true);
  });

  test('present_results keeps the fix status after a converged loop', { skip: BASH_SKIP }, (t) => {
    assert.strictEqual(presented(runLoop(t, '---\nstatus: clean\n---\n').dir), true);
  });
});
