// allow-test-rule: source-text-is-the-product (see #5506, #5876)
// The workflow and agent .md ARE the product: their embedded bash snippets are
// loaded and executed verbatim by the agent host at runtime, so these cases run
// them in real bash, zsh, node and git (#5506, #5876). The text is the deployed
// contract; no runtime API exposes these inlined snippets.
//
// The fix report commit, the backup cleanup, the fix loop and the lane evidence
// are cases of the review verbs (#7878): code-review-fix-finish, -fix-loop and
// -lanes-run.process.test.cjs.

'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runHook } = require('./helpers/process-seam.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { SEAM_DEFAULT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { runDisposition, makePhaseDir } = require('./helpers/review-disposition.cjs');

// The snippets are POSIX bash: bash on PATH and not win32 (same gate as the property test).
const { posixBashSkip } = require('./helpers/posix-bash-gate.cjs');
const BASH_SKIP = posixBashSkip();

const ROOT = path.resolve(__dirname, '..');

describe('#5506 — the disposition verb reads the iteration backups', () => {
  // The disposition verb must classify every name alike, and like review.fix-finish, for which only
  // <stem>.iter<digits>.md is a backup. The shell readers of the step are gone: the verb owns the step.
  test('T6h — #5506: the disposition verb agrees on which names are backups (real node)',
    { skip: BASH_SKIP }, (t) => {
    const stems = ['iter2', 'iter02', 'iter12', 'iter3', 'iter', 'iter2-notes', 'iter2.bak',
      'iterations-notes', 'iter2x.iter3'];
    const names = stems.map((s) => '01-REVIEW-FIX.' + s + '.md');
    const expected = names.map((n) => /^01-REVIEW-FIX\.iter[0-9]+\.md$/.test(n));
    const verb = (name, review) => {
      const dir = makePhaseDir('gsd-5506-verb-');
      t.after(() => cleanup(dir));
      fs.writeFileSync(path.join(dir, '01-REVIEW.md'), review);
      fs.writeFileSync(path.join(dir, name), '## Fixed Issues\n\n### CR-01: Boom\n');
      const res = runDisposition(dir, '1');
      assert.strictEqual(res.exitCode, 0, res.stderr);
      const ledger = path.join(dir, '01-REVIEW-DISPOSITION.md');
      return { record: res.record, ledger: fs.existsSync(ledger) ? fs.readFileSync(ledger, 'utf8') : '' };
    };
    const reader2 = names.map((n) =>
      !/disposition skipped \(status: clean\)/.test(verb(n, '---\nstatus: clean\n---\n').record));
    const reader3 = names.map((n) =>
      // A backup decides only a finding that the current review no longer lists (#7304), so the review lists another.
      /\| CR-01 \| critical \| fixed \|/.test(verb(n, '---\nstatus: issues_found\n---\n\n### CR-02: Other\n').ledger));
    assert.deepStrictEqual(reader2, expected, 'disposition: a backup makes a clean review worth reconciling');
    assert.deepStrictEqual(reader3, expected, 'disposition: a backup is read as a fix report');
    assert.strictEqual(expected.filter(Boolean).length, 4, 'iter2, iter02, iter12, iter3');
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

  const bashIn = (cwd, script) => runHook('-c', [script], {
    interpreter: 'bash', cwd, timeoutMs: SEAM_DEFAULT_TIMEOUT_MS, env: { ...process.env, ...GIT_ENV },
  });
  /** Run one git command in `cwd` and return its trimmed stdout. */
  const gitOut = (cwd, args) => bashIn(cwd, `git ${args}`).stdout.trim();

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
    const [setup, cleanupTail] = setupFences(rel);
    const script = `padded_phase=06\nphase_dir=${JSON.stringify(phaseDir)}\nFEATURE_WT=${JSON.stringify(featureWt)}\n${setup}\n`
      + 'git commit -q --allow-empty -m "fix(06): CR-01"\n'
      + `${between || ''}\n${cleanupTail}\n`;
    return bashIn(cwd, script);
  }

  for (const rel of FIXER_COPIES) {
    describe(rel, { skip: BASH_SKIP }, () => {
      test('from a linked worktree, the fixes land on $branch and the main checkout is untouched (real bash, git, node)', () => {
        const f = fixture();
        try {
          const r = run(rel, f.featureWt, f.phaseDir, f.featureWt);
          assert.strictEqual(r.exitCode, 0, `fixer shell failed: ${r.stderr}${r.stdout}`);
          assert.strictEqual(gitOut(f.featureWt, 'log -1 --format=%s feature'), 'fix(06): CR-01', '$branch gets the fix commit');
          assert.strictEqual(gitOut(f.repo, 'log -1 --format=%s main'), 'base', 'main is not fast-forwarded');
          assert.strictEqual(gitOut(f.repo, 'branch --list "gsd-reviewfix/*"'), '', 'the temp branch is deleted after the fast-forward');
        } finally { cleanup(f.base); }
      });

      test('the fixer worktree is placed inside the session checkout, also when started from a subdirectory (real bash, git, node)', () => {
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

      test('with no worktree holding $branch, nothing is merged, the temp branch is preserved and the warning says so (real bash, git, node)', () => {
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

      test('from the primary checkout, the outcome is unchanged (real bash, git, node)', () => {
        const f = fixture();
        try {
          const r = run(rel, f.repo, f.phaseDir, f.featureWt);
          assert.strictEqual(r.exitCode, 0, `fixer shell failed: ${r.stderr}${r.stdout}`);
          assert.strictEqual(gitOut(f.repo, 'log -1 --format=%s main'), 'fix(06): CR-01');
          assert.strictEqual(gitOut(f.featureWt, 'log -1 --format=%s feature'), 'feature work', 'the linked branch is untouched');
          assert.strictEqual(gitOut(f.repo, 'branch --list "gsd-reviewfix/*"'), '');
        } finally { cleanup(f.base); }
      });

      test('a diverged $branch preserves the temp branch and the warning names the branch and its worktree (real bash, git, node)', () => {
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
