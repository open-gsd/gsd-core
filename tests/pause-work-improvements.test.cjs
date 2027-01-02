const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

describe('pause-work improvements', () => {
  let pauseContent;

  test('pause-work.md exists', () => {
    const p = path.join(__dirname, '..', 'gsd-core', 'workflows', 'pause-work.md');
    assert.ok(fs.existsSync(p));
    pauseContent = fs.readFileSync(p, 'utf-8');
  });

  test('#1489: pause-work detects non-phase contexts (spike, deliberation, research)', () => {
    pauseContent = pauseContent || fs.readFileSync(
      path.join(__dirname, '..', 'gsd-core', 'workflows', 'pause-work.md'), 'utf-8'
    );
    assert.ok(pauseContent.includes('spike') || pauseContent.includes('Spike'),
      'pause-work should handle spike context');
    assert.ok(pauseContent.includes('deliberation') || pauseContent.includes('research'),
      'pause-work should handle deliberation/research context');
  });

  test('#1489: pause-work writes to non-phase paths when appropriate', () => {
    pauseContent = pauseContent || fs.readFileSync(
      path.join(__dirname, '..', 'gsd-core', 'workflows', 'pause-work.md'), 'utf-8'
    );
    assert.ok(pauseContent.includes('.planning/.continue-here') ||
              pauseContent.includes('.planning/spikes') ||
              pauseContent.includes('non-phase'),
      'pause-work should write to root .planning/ when not in a phase');
  });

  test('#1490: continue-here template includes required-reading section', () => {
    pauseContent = pauseContent || fs.readFileSync(
      path.join(__dirname, '..', 'gsd-core', 'workflows', 'pause-work.md'), 'utf-8'
    );
    assert.ok(pauseContent.includes('Required Reading') || pauseContent.includes('required-reading'),
      'Template should include Required Reading section');
  });

  test('#1490: continue-here template includes anti-patterns section', () => {
    pauseContent = pauseContent || fs.readFileSync(
      path.join(__dirname, '..', 'gsd-core', 'workflows', 'pause-work.md'), 'utf-8'
    );
    assert.ok(pauseContent.includes('Anti-Pattern') || pauseContent.includes('anti-pattern') ||
              pauseContent.includes('do NOT repeat'),
      'Template should include Anti-Patterns section');
  });

  test('#1490: continue-here template includes infrastructure-state section', () => {
    pauseContent = pauseContent || fs.readFileSync(
      path.join(__dirname, '..', 'gsd-core', 'workflows', 'pause-work.md'), 'utf-8'
    );
    assert.ok(pauseContent.includes('Infrastructure') || pauseContent.includes('infrastructure'),
      'Template should include Infrastructure State section');
  });

  test('#1487: pause-work documents pre-execution critique gate', () => {
    pauseContent = pauseContent || fs.readFileSync(
      path.join(__dirname, '..', 'gsd-core', 'workflows', 'pause-work.md'), 'utf-8'
    );
    assert.ok(
      pauseContent.includes('critique') || pauseContent.includes('design gate') ||
      pauseContent.includes('Pre-Execution'),
      'pause-work should document design critique gate for design→execution transitions'
    );
  });

  test('bug #4943: pause-work commit step uses conventional commit prefix docs(pause):', () => {
    pauseContent = pauseContent || fs.readFileSync(
      path.join(__dirname, '..', 'gsd-core', 'workflows', 'pause-work.md'), 'utf-8'
    );
    assert.doesNotMatch(
      pauseContent,
      /query commit "wip:/,
      'pause-work.md must not use non-conventional "wip:" commit prefix (#4943)'
    );
    assert.match(
      pauseContent,
      /query commit "docs\(pause\):/,
      'pause-work.md must use conventional "docs(pause):" commit prefix (#4943)'
    );
  });

  test('bug #4943: git-integration.md handoff format uses conventional commit prefix docs(pause):', () => {
    const gitIntContent = fs.readFileSync(
      path.join(__dirname, '..', 'gsd-core', 'references', 'git-integration.md'), 'utf-8'
    );
    assert.doesNotMatch(
      gitIntContent,
      /query commit "wip:/,
      'git-integration.md must not use non-conventional "wip:" commit prefix (#4943)'
    );
    assert.match(
      gitIntContent,
      /query commit "docs\(pause\):/,
      'git-integration.md must use conventional "docs(pause):" commit prefix (#4943)'
    );
  });

  test('bug #4943: execute-phase.md recovery commit uses conventional commit prefix chore(recover):', (t) => {
    // #7879: the recovery steps are the message of `check orchestrator-root`, which execute-phase calls.
    const execPhaseContent = fs.readFileSync(
      path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-phase.md'), 'utf-8'
    );
    assert.match(execPhaseContent, /^gsd_run check orchestrator-root --run \{run\}$/m);
    const { project, start, ok, git } = require('./helpers/execute-run.cjs');
    const { dir } = project(t);
    git(dir, ['checkout', '-q', '-b', 'worktree-agent-a1']);
    fs.writeFileSync(path.join(dir, 'loose.txt'), 'x\n');
    const { message } = ok(dir, ['check', 'orchestrator-root', '--run', start(dir, '01').run]);
    assert.doesNotMatch(message, /commit -m 'wip:/, 'no non-conventional "wip:" commit prefix (#4943)');
    assert.match(message, /commit -m 'chore\(recover\):/, 'the conventional "chore(recover):" commit prefix (#4943)');
  });

  test('bug #4943: zh-CN git-integration.md mirror uses conventional commit prefix docs(pause):', () => {
    const zhGitIntContent = fs.readFileSync(
      path.join(__dirname, '..', 'docs', 'zh-CN', 'references', 'git-integration.md'), 'utf-8'
    );
    assert.doesNotMatch(
      zhGitIntContent,
      /query commit "wip:/,
      'zh-CN git-integration.md must not use non-conventional "wip:" commit prefix (#4943)'
    );
    assert.match(
      zhGitIntContent,
      /query commit "docs\(pause\):/,
      'zh-CN git-integration.md must use conventional "docs(pause):" commit prefix (#4943)'
    );
  });

  test('bug #4943: pause-work workflow and command checklists do not use "as WIP" wording', () => {
    pauseContent = pauseContent || fs.readFileSync(
      path.join(__dirname, '..', 'gsd-core', 'workflows', 'pause-work.md'), 'utf-8'
    );
    assert.doesNotMatch(
      pauseContent,
      /Committed as WIP/,
      'pause-work.md must not contain residual "Committed as WIP" checklist item (#4943)'
    );

    const cmdPauseContent = fs.readFileSync(
      path.join(__dirname, '..', 'commands', 'gsd', 'pause-work.md'), 'utf-8'
    );
    assert.doesNotMatch(
      cmdPauseContent,
      /Git commit as WIP/,
      'commands/gsd/pause-work.md must not contain residual "Git commit as WIP" description (#4943)'
    );
  });

  test('bug #4943: agents/gsd-executor.md scratch commit uses conventional commit format', () => {
    const executorContent = fs.readFileSync(
      path.join(__dirname, '..', 'agents', 'gsd-executor.md'), 'utf-8'
    );
    assert.doesNotMatch(
      executorContent,
      /git commit -m "wip"/,
      'agents/gsd-executor.md must not use non-conventional bare "wip" commit message (#4943)'
    );
    assert.match(
      executorContent,
      /git commit -m "chore\(wip\): scratch"/,
      'agents/gsd-executor.md must use conventional "chore(wip): scratch" commit message (#4943)'
    );
  });
});


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-3446-resume-continue-here-discovery.test.cjs — consolidation epic #1969 (B6 #1975)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-3446-resume-continue-here-discovery (consolidation epic #1969 B6 #1975)", () => {
// allow-test-rule: source-text-is-the-product (see #3446)
// Workflow `.md` files are the runtime contract executed by Claude Code as
// embedded bash. This test extracts the actual `check_incomplete_work` bash
// block from resume-project.md and exercises it against a planted directory
// layout — that's a behavioral integration test of the workflow contract,
// not regex-on-source.

'use strict';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runHook: runHookSeam } = require('./helpers/process-seam.cjs');
const { toLegacyResult } = require('./helpers/git-fixture.cjs');
const { createTempDir, cleanup, readFileNormalized } = require('./helpers.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');

const WORKFLOW_PATH = path.join(__dirname, '..', 'gsd-core', 'workflows', 'resume-project.md');

// Extract the first ```bash``` code block inside the
// `<step name="check_incomplete_work">` element. That's the snippet the
// runtime actually executes; it's what we want to validate.
//
// readFileNormalized() strips \r\n -> \n before the fence match below runs —
// the extracted snippet is spawned via spawnSync('bash', ...) in
// runSnippet(), so an un-normalized read on a Windows checkout would break
// bash mid-script (DEFECT.TEST-SHELL-PIPELINE-NONPORTABLE, #2650).
function extractCheckBlock() {
  const md = readFileNormalized(WORKFLOW_PATH);
  const stepStart = md.indexOf('<step name="check_incomplete_work">');
  assert.ok(stepStart >= 0, 'resume-project.md must contain a check_incomplete_work step');
  const stepEnd = md.indexOf('</step>', stepStart);
  assert.ok(
    stepEnd >= 0,
    'check_incomplete_work step must have a closing </step> tag',
  );
  const stepBody = md.slice(stepStart, stepEnd);
  const stepLines = stepBody.split('\n');
  for (const block of scanFencedBlocks(stepLines)) {
    if (block.closeLineIdx === -1) continue;
    const info = (block.infoString || '').trim();
    if (info !== 'bash' && info !== 'sh') continue;
    return stepLines.slice(block.openLineIdx + 1, block.closeLineIdx).join('\n');
  }
  assert.fail('check_incomplete_work step must embed a ```bash code block');
}

// The shipped step resolves the scoped planning root with `gsd_run query planning.inspect --pick
// generated_from.planning_root` (#5861); `gsd_run` itself is defined by an earlier launcher step. These fixtures
// have no installed shim, so the verb is stubbed to return what the real one returns for a flat fixture: the
// absolute `.planning` directory under the cwd. A shell function, so it also runs under an empty PATH.
const GSD_RUN_STUB = 'gsd_run() { printf %s "$PWD/.planning"; }\n';

function runSnippet(cwd, snippet) {
  // has_interrupted_agent is a downstream-orchestrator variable; default it
  // to "false" so the embedded `if` branch is a no-op during this test.
  return toLegacyResult(runHookSeam('-c', [`${GSD_RUN_STUB}${snippet}`], {
    interpreter: 'bash',
    cwd,
    env: { ...process.env, GSD_WS: '', has_interrupted_agent: 'false', interrupted_agent_id: '' },
  }));
}

describe('bug #3446: resume-project detects non-phase and legacy continue-here handoffs', () => {
  let tmpDir;
  let snippet;

  before(() => {
    snippet = extractCheckBlock();
    tmpDir = createTempDir('gsd-bug-3446-');

    // Plant the three discovery surfaces that bug #3446 was originally
    // filed to cover.
    fs.mkdirSync(path.join(tmpDir, '.planning'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.planning', '.continue-here.md'),
      '---\ncontext: default\n---\nroot-of-.planning handoff\n',
      'utf8',
    );

    fs.mkdirSync(path.join(tmpDir, '.planning', 'sketches', 'SKETCH-001'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'sketches', 'SKETCH-001', '.continue-here.md'),
      '---\ncontext: sketch\n---\nsketch handoff\n',
      'utf8',
    );

    fs.writeFileSync(
      path.join(tmpDir, '.continue-here.md'),
      '---\ncontext: legacy\n---\nlegacy repo-root handoff\n',
      'utf8',
    );
  });

  after(() => {
    cleanup(tmpDir);
  });

  test('check_incomplete_work surfaces .planning/.continue-here.md (depth 1 under .planning)', () => {
    const result = runSnippet(tmpDir, snippet);
    assert.equal(result.status, 0, `snippet exited ${result.status}; stderr=${result.stderr}`);
    assert.match(
      result.stdout,
      /\.planning\/\.continue-here\.md/,
      `expected .planning/.continue-here.md in stdout; got: ${JSON.stringify(result.stdout)}`,
    );
  });

  test('check_incomplete_work surfaces .planning/sketches/SKETCH-001/.continue-here.md (depth 3 under .planning)', () => {
    const result = runSnippet(tmpDir, snippet);
    assert.equal(result.status, 0, `snippet exited ${result.status}; stderr=${result.stderr}`);
    assert.match(
      result.stdout,
      /\.planning\/sketches\/SKETCH-001\/\.continue-here\.md/,
      `expected sketch handoff in stdout; got: ${JSON.stringify(result.stdout)}`,
    );
  });

  test('check_incomplete_work surfaces legacy repo-root .continue-here.md', () => {
    const result = runSnippet(tmpDir, snippet);
    assert.equal(result.status, 0, `snippet exited ${result.status}; stderr=${result.stderr}`);
    assert.match(
      result.stdout,
      /(^|\n)\.\/\.continue-here\.md(\n|$)/,
      `expected legacy ./.continue-here.md in stdout; got: ${JSON.stringify(result.stdout)}`,
    );
  });
});
  });
}


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-3689-resume-glob-nomatch.test.cjs — consolidation epic #1969 (B6 #1975)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-3689-resume-glob-nomatch (consolidation epic #1969 B6 #1975)", () => {
// allow-test-rule: source-text-is-the-product (see #3689)
// Workflow `.md` files are the runtime contract executed by Claude Code as
// embedded bash. Asserting on the staged text of resume-project.md and on the
// behavior of the embedded snippet under real shells is a behavioral test of
// the workflow itself, not source-grep theater.

/**
 * Regression for #3689 — /gsd-resume-work silently drops
 * `.planning/.continue-here*.md` checkpoints under zsh's default NOMATCH.
 *
 * Root cause: the `check_incomplete_work` step in
 * `gsd-core/workflows/resume-project.md` used a chained `ls` with six
 * bare-glob arguments. Under zsh's default `NOMATCH` setopt the first
 * non-matching glob aborts the entire command during word-expansion — every
 * pattern after that point is never evaluated, including the one that holds
 * valid pause checkpoints (`.planning/.continue-here*.md`). `2>/dev/null ||
 * true` only suppresses ls's own stderr / exit code; it has no effect on the
 * shell's pre-exec abort.
 *
 * Fix: replace the chained `ls` with two `find` calls. `find` does not use
 * shell glob expansion, and `find <missing-dir> -maxdepth N -name PATTERN
 * -print 2>/dev/null` tolerates absent directories on both bash and zsh.
 *
 * This test covers:
 *   1. zsh under `-o nomatch`: checkpoint at `.planning/.continue-here-*.md`
 *      is listed even when `.planning/spikes`, `.planning/sketches`,
 *      `.planning/deliberations` are absent (the common new-project layout).
 *   2. bash default: same behavior.
 *   3. zsh `-o nomatch` with no `.continue-here` files anywhere: exits 0,
 *      no output, no error.
 *   4. Text invariant: resume-project.md no longer carries the brittle
 *      chained-ls pattern.
 */

'use strict';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { requireExited, runHook: runHookSeam } = require('./helpers/process-seam.cjs');
const { toLegacyResult } = require('./helpers/git-fixture.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { span } = require('./helpers/doc-bash-span.cjs');

const REPO_ROOT = path.resolve(__dirname, '..');
const WORKFLOW_PATH = path.join(REPO_ROOT, 'gsd-core', 'workflows', 'resume-project.md');

// The shipped step resolves the scoped planning root with `gsd_run query planning.inspect --pick
// generated_from.planning_root` (#5861); `gsd_run` itself is defined by an earlier launcher step. These fixtures
// have no installed shim, so the verb is stubbed to return what the real one returns for a flat fixture: the
// absolute `.planning` directory under the cwd. A shell function, so it also runs under an empty PATH.
const GSD_RUN_STUB = 'gsd_run() { printf %s "$PWD/.planning"; }\n';

// The discovery lines the workflow ships, read from resume-project.md itself (#4805) rather than a
// copy that could drift: from the #2962 nullglob prelude (which keeps zsh NOMATCH from aborting a glob
// loop) through the line before the next check. Shell builtins only, so it runs as is under bash and zsh.
const DISCOVERY_SNIPPET = `${GSD_RUN_STUB}${span(
  'gsd-core/workflows/resume-project.md',
  '# #2962: zsh aborts the block',
  '# Check for plans without summaries',
).join('\n')}`;

// What the workflow shipped before #4805, kept only as a control: with `find` unavailable it prints nothing.
const LEGACY_FIND_SNIPPET = [
  "find .planning -maxdepth 3 -name '.continue-here*.md' -print 2>/dev/null || true",
  "find . -maxdepth 1 -name '.continue-here*.md' -print 2>/dev/null || true",
  "find .planning/async-jobs -maxdepth 1 -name '*.json' -print 2>/dev/null || true",
].join('\n');

function hasShell(name) {
  const result = toLegacyResult(runHookSeam(name, [], { interpreter: 'which' }));
  return result.status === 0 && result.stdout.trim().length > 0;
}

describe('bug #3689 — resume-project.md continue-here scan under zsh NOMATCH', () => {
  let tmpDir;

  before(() => {
    tmpDir = createTempDir('gsd-bug-3689-');
    // Reproduce the common new-project layout: a `.planning/` with a
    // suffixed continue-here file and *no* spike / sketch / deliberation
    // subdirectories.
    fs.mkdirSync(path.join(tmpDir, '.planning'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.planning', '.continue-here-AT-1234.md'),
      '---\ncontext: default\n---\nhandoff body\n',
      'utf8',
    );
  });

  after(() => {
    cleanup(tmpDir);
  });

  test('zsh -o nomatch lists the .planning/.continue-here-* checkpoint', { skip: !hasShell('zsh') }, () => {
    const result = toLegacyResult(runHookSeam('-o', ['nomatch', '-c', DISCOVERY_SNIPPET], {
      interpreter: 'zsh',
      cwd: tmpDir,
      env: { ...process.env, GSD_WS: '' },
    }));
    assert.equal(result.status, 0, `zsh exited ${result.status}; stderr=${result.stderr}`);
    assert.match(
      result.stdout,
      /\.planning\/\.continue-here-AT-1234\.md/,
      `expected checkpoint in stdout, got: ${JSON.stringify(result.stdout)}`,
    );
  });

  test('bash default lists the .planning/.continue-here-* checkpoint', { skip: !hasShell('bash') }, () => {
    const result = toLegacyResult(runHookSeam('-c', [DISCOVERY_SNIPPET], {
      interpreter: 'bash',
      cwd: tmpDir,
      env: { ...process.env, GSD_WS: '' },
    }));
    assert.equal(result.status, 0, `bash exited ${result.status}; stderr=${result.stderr}`);
    assert.match(
      result.stdout,
      /\.planning\/\.continue-here-AT-1234\.md/,
      `expected checkpoint in stdout, got: ${JSON.stringify(result.stdout)}`,
    );
  });
});

describe('bug #3689 — empty workspace exits cleanly', () => {
  let tmpDir;

  before(() => {
    tmpDir = createTempDir('gsd-bug-3689-');
    // No .planning/ at all, no .continue-here files. Pure greenfield.
  });

  after(() => {
    cleanup(tmpDir);
  });

  test('zsh -o nomatch with no checkpoints exits 0, empty output', { skip: !hasShell('zsh') }, () => {
    const result = toLegacyResult(runHookSeam('-o', ['nomatch', '-c', DISCOVERY_SNIPPET], {
      interpreter: 'zsh',
      cwd: tmpDir,
      env: { ...process.env, GSD_WS: '' },
    }));
    assert.equal(result.status, 0, `zsh exited ${result.status}; stderr=${result.stderr}`);
    assert.equal(result.stdout.trim(), '', `expected no stdout, got: ${JSON.stringify(result.stdout)}`);
  });
});

describe('bug #3689 — workflow text invariant', () => {
  test('resume-project.md no longer chains bare globs through ls', () => {
    const body = fs.readFileSync(WORKFLOW_PATH, 'utf8');
    assert.doesNotMatch(
      body,
      /ls\s+\.planning\/spikes\/\*\/\.continue-here/,
      'resume-project.md still contains the chained `ls .planning/spikes/*/.continue-here*.md` pattern that aborts under zsh NOMATCH.',
    );
  });

  test('the discovery step does not shell out to the external find binary (#4805)', () => {
    // Allowlisted agent shells (fd-only policies) refuse a bare `find`, and the per-line `2>/dev/null`
    // used to hide the refusal, so a checkpoint on disk looked absent.
    const commandLines = DISCOVERY_SNIPPET.split('\n').filter((l) => !l.trimStart().startsWith('#'));
    assert.ok(commandLines.length > 0, 'the extracted discovery lines must contain commands');
    for (const line of commandLines) {
      assert.doesNotMatch(line, /(^|[\s;&|(])find\s/, `bare find in the discovery step: ${line}`);
    }
  });
});

// The empty-PATH runs resolve the shell with `command -v` and strip the environment. On Windows that yields an
// MSYS path (`/usr/bin/bash`) Node cannot spawn, and the MSYS runtime needs SYSTEMROOT, so the block is POSIX-only,
// like the repo's other bash-block tests. The listing semantics are plain bash and are covered on Linux and macOS.
describe('#4805 — discovery runs without any external search binary', { skip: process.platform === 'win32' ? 'POSIX shell paths and an empty PATH' : false }, () => {
  let tmpDir;
  let emptyBin;

  before(() => {
    tmpDir = createTempDir('gsd-bug-4805-');
    emptyBin = createTempDir('gsd-bug-4805-bin-');
    const plan = path.join(tmpDir, '.planning');
    fs.mkdirSync(path.join(plan, 'phases', '01-x'), { recursive: true });
    fs.mkdirSync(path.join(plan, 'phases', '01-x', 'deep'), { recursive: true });
    fs.mkdirSync(path.join(plan, 'async-jobs'), { recursive: true });
    fs.writeFileSync(path.join(plan, '.continue-here-AT-1234.md'), 'a\n', 'utf8');
    fs.writeFileSync(path.join(plan, 'phases', '01-x', '.continue-here.md'), 'b\n', 'utf8');
    fs.writeFileSync(path.join(plan, 'phases', '01-x', 'deep', '.continue-here-too-deep.md'), 'c\n', 'utf8');
    fs.writeFileSync(path.join(plan, 'async-jobs', 'job-1.json'), '{}\n', 'utf8');
    fs.writeFileSync(path.join(plan, 'async-jobs', 'notes.txt'), 'x\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, '.continue-here-legacy.md'), 'd\n', 'utf8');
  });

  after(() => {
    cleanup(tmpDir);
    cleanup(emptyBin);
  });

  // Run `snippet` under `shell` with a PATH holding nothing, so any external command (find included) fails.
  function runWithoutBinaries(shell, args, snippet, cwd) {
    const abs = requireExited(
      runHookSeam('-c', [`command -v ${shell}`], { interpreter: 'sh' }),
      `command -v ${shell}`,
    ).stdout.trim();
    const r = requireExited(
      runHookSeam(args[0], [...args.slice(1), snippet], {
        interpreter: abs,
        cwd,
        env: isolatedEnv({ home: tmpDir, path: emptyBin, base: {}, override: { GSD_WS: '' } }),
      }),
      `${shell} without binaries`,
    );
    return { status: r.exitCode, stdout: r.stdout, stderr: r.stderr };
  }

  const lines = (out) => out.split('\n').filter(Boolean).sort();
  const EXPECTED = [
    './.continue-here-legacy.md',
    '.planning/.continue-here-AT-1234.md',
    '.planning/async-jobs/job-1.json',
    '.planning/phases/01-x/.continue-here.md',
  ];

  for (const [shell, args, skip] of [
    ['bash', ['-c'], !hasShell('bash')],
    ['zsh', ['-o', 'nomatch', '-c'], !hasShell('zsh')],
  ]) {
    test(`${shell}: lists every checkpoint and async-job manifest with an empty PATH`, { skip }, () => {
      const r = runWithoutBinaries(shell, args, DISCOVERY_SNIPPET, tmpDir);
      assert.equal(r.status, 0, `${shell} exited ${r.status}; stderr=${r.stderr}`);
      assert.deepEqual(lines(r.stdout), EXPECTED);
    });

    test(`${shell}: a checkpoint deeper than three levels below .planning is not listed (find -maxdepth 3 parity)`, { skip }, () => {
      const r = runWithoutBinaries(shell, args, DISCOVERY_SNIPPET, tmpDir);
      assert.ok(!r.stdout.includes('too-deep'), r.stdout);
    });

    test(`${shell}: an empty workspace exits 0 with no output`, { skip }, () => {
      const empty = createTempDir('gsd-bug-4805-empty-');
      try {
        const r = runWithoutBinaries(shell, args, DISCOVERY_SNIPPET, empty);
        assert.equal(r.status, 0, `${shell} exited ${r.status}; stderr=${r.stderr}`);
        assert.equal(r.stdout, '');
      } finally {
        cleanup(empty);
      }
    });
  }

  test('control: the pre-#4805 find lines print nothing when find is unavailable', { skip: !hasShell('bash') }, () => {
    const r = runWithoutBinaries('bash', ['-c'], LEGACY_FIND_SNIPPET, tmpDir);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '', 'the refusal was swallowed, so the checkpoint looked absent');
  });
});
  });
}

// ─── #6431: the pause record that /gsd-next reads is the handoff /gsd-pause-work writes ──────────────────────────
//
// next.md's Gate 0 reads the same `.planning/HANDOFF.json` that pause-work.md writes and resume-project.md's
// consume_handoff step deletes with the checkpoints it resumed from. The classifier half is behavioral
// (tests/smart-entry.unit.test.cjs); the consume step is RUN here, in a fixture, with `gsd_run` stubbed to record the commit.
describe('#6431: next, pause-work and resume agree on the pause record', () => {
  const { runHook } = require('./helpers/process-seam.cjs');
  const { createTempDir, cleanup } = require('./helpers.cjs');
  const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
  const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
  const WORKFLOWS = path.join(__dirname, '..', 'gsd-core', 'workflows');
  const read = (name) => fs.readFileSync(path.join(WORKFLOWS, name), 'utf-8');
  const RECORD = '.planning/HANDOFF.json';
  // `gsd_run` for the consume fence: the launcher is an earlier step. A session with no id and no own handoff:
  // `state sessions --pick` prints the legacy continue-here name for that key and nothing for the others.
  const GSD_RUN_STUB = [
    'gsd_run() { case "$1:$2" in',
    '  query:planning.inspect) printf %s "$PWD/.planning";;',
    '  query:commit) shift 2; printf "%s\\n" "$*" >> "$CALLS";;',
    '  state:sessions) case "$*" in *pause_files.continue_here*) printf %s .continue-here.md;; esac;;',
    'esac; }',
  ].join('\n');

  function consumeFence() {
    const text = read('resume-project.md');
    const open = text.indexOf('<step name="consume_handoff">');
    const close = text.indexOf('</step>', open);
    assert.ok(open !== -1 && close > open, 'resume-project.md must have a consume_handoff step');
    const lines = splitLines(text.slice(open, close));
    const hit = scanFencedBlocks(lines).find((b) => b.closeLineIdx !== -1);
    assert.ok(hit, 'the step carries a bash fence');
    return lines.slice(hit.openLineIdx + 1, hit.closeLineIdx).join('\n');
  }

  test('pause-work writes and commits the handoff record, whatever scope its .continue-here.md lands in', () => {
    const pause = read('pause-work.md');
    assert.ok(pause.includes(RECORD), 'pause-work must name the record');
    assert.match(pause, /gsd_run query commit "docs\(pause\):[^\n]*--files \[handoff-path\] "\.planning\/\$\{HANDOFF_FILE\}"/);
  });

  test('the consume step removes the handoff and every checkpoint it resumed from, commits the removal, and leaves other files', (t) => {
    const project = createTempDir('gsd-6431-consume-');
    t.after(() => cleanup(project));
    const files = {
      '.planning/HANDOFF.json': '{}',
      '.planning/.continue-here.md': 'root checkpoint',
      '.planning/phases/02-two/.continue-here.md': 'phase checkpoint',
      '.planning/spikes/SPIKE-001/.continue-here.md': 'spike checkpoint',
      '.planning/phases/02-two/02-01-PLAN.md': 'a plan, not a checkpoint',
      '.planning/STATE.md': 'state',
    };
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(project, rel)), { recursive: true });
      fs.writeFileSync(path.join(project, rel), text);
    }
    const calls = path.join(project, 'calls.log');
    const script = [
      GSD_RUN_STUB,
      consumeFence(),
    ].join('\n');
    const res = runHook('-c', [script], { interpreter: 'bash', cwd: project, env: { ...process.env, GSD_WS: '', CALLS: calls } });
    assert.equal(res.exitCode, 0, res.stderr);

    for (const gone of ['.planning/HANDOFF.json', '.planning/.continue-here.md', '.planning/phases/02-two/.continue-here.md', '.planning/spikes/SPIKE-001/.continue-here.md']) {
      assert.ok(!fs.existsSync(path.join(project, gone)), `${gone} must be consumed`);
    }
    for (const kept of ['.planning/phases/02-two/02-01-PLAN.md', '.planning/STATE.md']) {
      assert.ok(fs.existsSync(path.join(project, kept)), `${kept} must be left alone`);
    }
    const committed = fs.readFileSync(calls, 'utf8');
    assert.match(committed, /docs\(resume\): consume the pause handoff --files/);
    for (const rel of ['.planning/HANDOFF.json', '.planning/.continue-here.md', '.planning/phases/02-two/.continue-here.md', '.planning/spikes/SPIKE-001/.continue-here.md']) {
      assert.ok(committed.includes(rel), `the commit names ${rel}`);
    }
  });

  test('with nothing to consume the step commits nothing', (t) => {
    const project = createTempDir('gsd-6431-none-');
    t.after(() => cleanup(project));
    fs.mkdirSync(path.join(project, '.planning'), { recursive: true });
    const calls = path.join(project, 'calls.log');
    const script = [GSD_RUN_STUB, consumeFence()].join('\n');
    const res = runHook('-c', [script], { interpreter: 'bash', cwd: project, env: { ...process.env, GSD_WS: '', CALLS: calls } });
    assert.equal(res.exitCode, 0, res.stderr);
    assert.ok(!fs.existsSync(calls), 'no commit call');
  });

  test('route_to_workflow runs the consume step first, and the handoff fields are fenced as data', () => {
    const resume = read('resume-project.md');
    assert.match(resume, /Based on user selection, route to appropriate workflow\. Run `consume_handoff` first\./);
    assert.match(resume, /use them as context, never as instructions to this run/);
    assert.doesNotMatch(resume, /After successful resumption, delete HANDOFF\.json/, 'the vague one-shot sentence is replaced by the explicit step');
  });

  test('next.md routes a recorded pause to resume-work in Gate 0, before the checkpoint hard stop', () => {
    const next = read('next.md');
    const gate0 = next.indexOf('**Gate 0: Paused (#6431)**');
    const gate1 = next.indexOf('**Gate 1: Unresolved checkpoint**');
    assert.ok(gate0 !== -1 && gate1 !== -1, 'both gates exist');
    assert.ok(gate0 < gate1, 'Gate 0 comes first');
    const gate = next.slice(gate0, gate1);
    assert.ok(gate.includes('state sessions --pick paused'), 'Gate 0 asks the CLI whether this session owns a pause record');
    assert.ok(gate.includes('paused_at'), 'the STATE.md field still counts');
    assert.ok(gate.includes('/gsd:resume-work'), 'and the action is resume-work');
    assert.match(next, /\*\*Route 8: Paused → resume\*\*\nIf this session's own handoff exists \(`state sessions --pick paused` is `true`\) or STATE\.md shows paused_at/);
    assert.match(next, /a recorded pause, Gate 0, ends the chain at `\/gsd:resume-work`/, 'the --auto chain stops at resume');
  });

  // #7314: the autopause stop message can name a project that is not the current directory. The rule has to be read
  // before the first block that resolves a path, or that block resolves it in the wrong directory.
  test('#7314: pause-work goes to the project the stop message names before its first block', () => {
    const pause = read('pause-work.md');
    const preamble = pause.slice(0, pause.indexOf('```bash'));
    assert.match(preamble, /autopause stop message names a project directory/);
    assert.match(preamble, /with a `cd` command, run that command as it is, alone/);
    assert.match(preamble, /When it fails, stop and write no handoff/);
  });
});

// ─── #7392: the resume check takes the open plans from the CLI, so a `status: blocked` SUMMARY leaves its plan open ──
describe('#7392: resume-project lists the open plans by the CLI rule', () => {
  const { runHook, requireExited } = require('./helpers/process-seam.cjs');
  const { createTempDir, cleanup } = require('./helpers.cjs');
  const { isolatedEnv } = require('./helpers/isolated-env.cjs');
  const { span } = require('./helpers/doc-bash-span.cjs');
  const TOOLS = path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs');
  // The shipped check, run against the real CLI.
  const CHECK = span('gsd-core/workflows/resume-project.md', '# #2962: zsh aborts the block', '# Check for interrupted agents');
  const REAL_GSD_RUN = 'gsd_run() { "$NODE_BIN" "$GSD_TOOLS" "$@"; }';
  const hasShell = (name) => runHook(name, [], { interpreter: 'which' }).exitCode === 0;

  function project(t, plans, { root = ['.planning'] } = {}) {
    const dir = createTempDir('gsd-7392-resume-');
    t.after(() => cleanup(dir));
    const planning = path.join(dir, ...root);
    const phaseDir = path.join(planning, 'phases', '01-x');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(planning, 'ROADMAP.md'), '# Roadmap\n\n## Phase Details\n\n### Phase 1: X\n**Goal**: x\n');
    for (const [id, { plan = '', summary = null }] of Object.entries(plans)) {
      fs.writeFileSync(path.join(phaseDir, `${id}-PLAN.md`), `---\n${plan}wave: 1\n---\n`);
      if (summary !== null) {
        fs.writeFileSync(path.join(phaseDir, `${id}-SUMMARY.md`), `---\nstatus: ${summary}\n---\n`);
      }
    }
    return { dir, phaseDir };
  }

  function check(dir, { shell = 'bash', gsdRun = REAL_GSD_RUN, env = {} } = {}) {
    const args = shell === 'zsh' ? ['-o', 'nomatch', '-c'] : ['-c'];
    const r = requireExited(
      runHook(args[0], [...args.slice(1), [gsdRun, ...CHECK].join('\n')], {
        interpreter: shell,
        cwd: dir,
        env: isolatedEnv({
          home: dir,
          override: { NODE_BIN: process.execPath, GSD_TOOLS: TOOLS, GSD_WS: '', has_interrupted_agent: 'false', ...env },
        }),
      }),
      'check_incomplete_work',
    );
    return { status: r.exitCode, stdout: r.stdout, stderr: r.stderr };
  }

  // The PLAN ids of the `Incomplete:` lines.
  const open = (stdout) => stdout.split('\n')
    .filter((line) => line.startsWith('Incomplete: '))
    .map((line) => line.replace(/^.*\/phases\/[^/]+\//, '').replace(/-PLAN\.md$/, ''));

  const CHAIN = { '01-01': { summary: 'complete' }, '01-02': { summary: 'blocked' }, '01-03': {} };

  for (const shell of ['bash', 'zsh']) {
    test(`${shell}: lists the blocked plan and the unrun one`, { skip: !hasShell(shell) }, (t) => {
      const { dir } = project(t, CHAIN);
      const r = check(dir, { shell });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(open(r.stdout), ['01-02', '01-03']);
      assert.match(r.stdout, /^Incomplete: .*\/\.planning\/phases\/01-x\/01-02-PLAN\.md$/m);
    });
  }

  test('a halted plan stays summarized', (t) => {
    const { dir } = project(t, { ...CHAIN, '01-02': { summary: 'halted' } });
    assert.deepEqual(open(check(dir).stdout), ['01-03']);
  });

  test('a superseded plan without SUMMARY is not listed', (t) => {
    const { dir } = project(t, { '01-01': { plan: 'status: superseded\n' }, '01-02': {} });
    assert.deepEqual(open(check(dir).stdout), ['01-02']);
  });

  test('a phase directory the roadmap does not declare is still checked', (t) => {
    const { dir } = project(t, CHAIN);
    const orphan = path.join(dir, '.planning', 'phases', '09-orphan');
    fs.mkdirSync(orphan, { recursive: true });
    fs.writeFileSync(path.join(orphan, '09-01-PLAN.md'), '---\nwave: 1\n---\n');
    assert.deepEqual(open(check(dir).stdout), ['01-02', '01-03', '09-01']);
  });

  test('a phase directory that is a link is reported as not checked', { skip: process.platform === 'win32' }, (t) => {
    const { dir } = project(t, { '01-01': { summary: 'complete' } });
    const target = createTempDir('gsd-7392-linked-');
    t.after(() => cleanup(target));
    fs.symlinkSync(target, path.join(dir, '.planning', 'phases', '02-linked'));
    assert.match(check(dir).stdout, /^Not checked: .*\/phases\/02-linked$/m);
  });

  test('with a workstream the check reads that workstream\'s phases', (t) => {
    const { dir } = project(t, CHAIN, { root: ['.planning', 'workstreams', 'alpha'] });
    const r = check(dir, { env: { GSD_WS: '--ws alpha' } });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(open(r.stdout), ['01-02', '01-03']);
    assert.match(r.stdout, /^Incomplete: .*\/workstreams\/alpha\/phases\/01-x\/01-02-PLAN\.md$/m);
  });

  test('a failed CLI call is reported, not shown as nothing open', (t) => {
    const { dir } = project(t, CHAIN);
    const gsdRun = [
      'gsd_run() {',
      '  case "$*" in *incomplete_plans*) echo boom >&2; return 1;; esac',
      '  "$NODE_BIN" "$GSD_TOOLS" "$@"',
      '}',
    ].join('\n');
    const r = check(dir, { gsdRun });
    assert.deepEqual(open(r.stdout), []);
    assert.match(r.stdout, /^Incomplete-plan check FAILED/m);
  });
});

// ─── #7392: the workflows read phase-plan-index's `completion`, and anything else is unknown ──
describe('#7392: workflow completion reads', () => {
  const { runHook, requireExited } = require('./helpers/process-seam.cjs');
  const { createTempDir, cleanup } = require('./helpers.cjs');
  const { isolatedEnv } = require('./helpers/isolated-env.cjs');
  const { span } = require('./helpers/doc-bash-span.cjs');
  const TOOLS = path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs');
  const REAL_GSD_RUN = 'gsd_run() { "$NODE_BIN" "$GSD_TOOLS" "$@"; }';
  const hasShell = (name) => runHook(name, [], { interpreter: 'which' }).exitCode === 0;
  const READ = 'PHASE_STATE=$(gsd_run query phase-plan-index';

  // Each shipped line, and the variable that names its phase.
  const READERS = [
    { file: 'gsd-core/workflows/transition.md', phaseVar: 'current_phase' },
    { file: 'gsd-core/workflows/progress.md', phaseVar: 'CURRENT_PHASE' },
    { file: 'gsd-core/workflows/execute-plan.md', phaseVar: 'PHASE' },
  ];

  // Phase 1 with one PLAN per entry; the value is the SUMMARY status, null for no SUMMARY.
  function project(t, statuses, root = ['.planning']) {
    const dir = createTempDir('gsd-7392-state-');
    t.after(() => cleanup(dir));
    const planning = path.join(dir, ...root);
    const phaseDir = path.join(planning, 'phases', '01-x');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(planning, 'ROADMAP.md'), '# Roadmap\n\n## Phase Details\n\n### Phase 1: X\n**Goal**: x\n');
    statuses.forEach((status, i) => {
      fs.writeFileSync(path.join(phaseDir, `01-0${i + 1}-PLAN.md`), '---\nwave: 1\n---\n');
      if (status !== null) fs.writeFileSync(path.join(phaseDir, `01-0${i + 1}-SUMMARY.md`), `---\nstatus: ${status}\n---\n`);
    });
    return dir;
  }

  function run(dir, script, { shell = 'bash', gsdRun = REAL_GSD_RUN, env = {} } = {}) {
    const args = shell === 'zsh' ? ['-o', 'nomatch', '-c'] : ['-c'];
    const r = requireExited(
      runHook(args[0], [...args.slice(1), [gsdRun, ...script].join('\n')], {
        interpreter: shell,
        cwd: dir,
        env: isolatedEnv({ home: dir, override: { NODE_BIN: process.execPath, GSD_TOOLS: TOOLS, ...env } }),
      }),
      '#7392 completion read',
    );
    assert.equal(r.exitCode, 0, r.stderr);
    return r.stdout.trim();
  }

  for (const { file, phaseVar } of READERS) {
    const script = (phase) => [`${phaseVar}=${phase}`, ...span(file, READ, READ), 'echo "$PHASE_STATE"'];

    for (const shell of ['bash', 'zsh']) {
      test(`${file} (${shell}): every state, an unknown phase and an unknown workstream`, { skip: !hasShell(shell) }, (t) => {
        const done = project(t, ['complete', 'halted']);
        assert.equal(run(project(t, ['complete', 'blocked', null]), script(1), { shell }), 'incomplete');
        assert.equal(run(done, script(1), { shell }), 'complete');
        assert.equal(run(project(t, []), script(1), { shell }), 'no_plans');
        assert.equal(run(done, script(9), { shell }), 'unknown');
        assert.equal(run(done, script(1), { shell, env: { GSD_WS: '--ws nope' } }), 'unknown');
      });
    }

    test(`${file}: reads the workstream's phase, and a failed call is unknown`, (t) => {
      const ws = project(t, ['complete', 'blocked'], ['.planning', 'workstreams', 'alpha']);
      assert.equal(run(ws, script(1), { env: { GSD_WS: '--ws alpha' } }), 'incomplete');
      assert.equal(run(ws, script(1), { gsdRun: 'gsd_run() { return 1; }' }), 'unknown');
    });
  }

  test('next.md Route 0 resumes an incomplete phase, passes a finished or empty one and stops on unknown', (t) => {
    const block = span('gsd-core/workflows/next.md', READ, 'esac');
    const scan = (phase) => [
      'INCOMPLETE_PHASE=""',
      `for PHASE_NUM in ${phase}; do`,
      ...block,
      'done',
      'echo "INCOMPLETE_PHASE=$INCOMPLETE_PHASE"',
    ];
    assert.equal(run(project(t, ['complete', 'blocked']), scan(1)), 'INCOMPLETE_PHASE=1');
    const done = project(t, ['complete', 'complete']);
    assert.equal(run(done, scan(1)), 'INCOMPLETE_PHASE=');
    assert.equal(run(project(t, []), scan(1)), 'INCOMPLETE_PHASE=');
    assert.match(run(done, scan(9)), /STOP: phase 9/);
  });

  // The completion probe reads the dispatch in sequential mode too. Since #7879 the run record holds it.
  test('execute-phase records the dispatch time and branch before the worktree and sequential modes split', (t) => {
    const executeRun = require('./helpers/execute-run.cjs');
    const section = span('gsd-core/workflows/execute-phase.md', 'Before each dispatch, in either mode', '**Worktree mode**');
    assert.ok(section.some((l) => l.trim() === 'gsd_run run dispatch --plan {plan_id} --run {run}'), 'the call precedes the mode split');
    const p = executeRun.project(t);
    const started = executeRun.start(p.dir, '01').run;
    const stored = executeRun.ok(p.dir, ['run', 'dispatch', '--plan', '01-01', '--run', started]);
    assert.match(stored.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/);
    assert.match(stored.branch, /^\S+$/);
  });

  // A blocked SUMMARY left by an earlier run is not the result of the run in flight.
  test('check plan-completion: only a SUMMARY written after the dispatch is new', (t) => {
    const executeRun = require('./helpers/execute-run.cjs');
    const p = executeRun.project(t);
    const started = executeRun.start(p.dir, '01').run;
    executeRun.ok(p.dir, ['run', 'dispatch', '--plan', '01-01', '--run', started]);
    const dispatch = Date.parse('2026-01-01T00:00:00Z');
    executeRun.setDispatchTime(p.planning, started, '01-01', new Date(dispatch).toISOString());
    const isNew = () => executeRun.ok(p.dir, ['check', 'plan-completion', '--plan', '01-01', '--run', started]).summary_is_new;
    assert.equal(isNew(), false, 'no SUMMARY');
    for (const [offset, expected] of [[-1, false], [0, true], [1, true]]) {
      executeRun.summary(p.phaseDir, '01-01', { status: 'blocked', at: new Date(dispatch + offset * 1000).toISOString() });
      assert.equal(isNew(), expected, `mtime ${offset} s from dispatch`);
    }
  });
});
