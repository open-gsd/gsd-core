'use strict';

/**
 * The real-git band of the state contract (#5505): what git ignores, stages and commits after a boundary
 * command. It runs real `git` per case, so it stays out of the `state-contract` Stryker shard (its own file name keeps it out).
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { SCOPE } = require('../gsd-core/bin/lib/planning-scope.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
const fc = require('./helpers/fast-check-setup.cjs');

const { createTempProject, createTempGitProject, withTempGitProject, createTempDir, cleanup, runGsdTools, runGsdToolsCaptured, homeSandboxEnv, isolateGitConfigEnv, toPosixPath, TOOLS_PATH } = require('./helpers.cjs');
const { skipUnless, platformSkip } = require('./helpers/bash-probe.cjs');
const { runHook, requireExited } = require('./helpers/process-seam.cjs');
const { gitOrThrow, excludeFile, excludeSize, isIgnored, writeInfoAttributes, readExclude, failedGit, interceptGit: interceptGitIn, isFsLegalName, canSymlink, symlinkSkip } = require('./helpers/git-fixture.cjs');
const { isolatedEnv, setEnvForTest } = require('./helpers/isolated-env.cjs');
const { excludeFromGit, inspectIgnoreRule, GIT_PROBE_TIMEOUT_MS } = require('../gsd-core/bin/lib/git-info-exclude.cjs');
const { resolveCommitDocsPolicy } = require('../gsd-core/bin/lib/commands.cjs');
const { planningPaths } = require('../gsd-core/bin/lib/planning-workspace.cjs');
const { loadConfig, isGitIgnored, loadConfigResolved } = require('../gsd-core/bin/lib/config-loader.cjs');
const { CONFIG_MAX_BYTES } = require('../gsd-core/bin/lib/config-file-read.cjs');
const { buildStateJsonTracked, listStagedStateJsonRemovals, buildPlanningSnapshot } = require('../gsd-core/bin/lib/planning-snapshot.cjs');
const { RULES } = require('../gsd-core/bin/lib/health-diagnostic-rules/config-validation.cjs');

const { publishStateContract } = require('../gsd-core/bin/lib/state-contract.cjs');
const { beginPhaseFence } = require('./helpers/begin-phase-fence.cjs');

const git = (cwd, ...args) => gitOrThrow(args, { cwd });
// `isIgnored` asks git, so a developer's global ignore must not reach any test of this file (#5470).
let restoreGitConfig;
beforeEach(() => { restoreGitConfig = isolateGitConfigEnv(); });
afterEach(() => restoreGitConfig());
// The paths the newest commit carries.
const committedPaths = (tmpDir) => git(tmpDir, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n');
// Whether the index holds the path (`ls-files -v` marks a tracked path `H`).
const isTracked = (cwd, rel = '.planning/state.json') => git(cwd, 'ls-files', '-v', '--', rel).trim() === `H ${rel}`;
// The user's `commit` of docs that must succeed.
const commitDocs = (tmpDir, files) => {
  const c = runGsdTools(['commit', 'docs: final', ...files], tmpDir);
  assert.ok(c.success, `final commit must succeed: ${c.error}`);
};
// Every path the index holds staged, whatever the user's `diff.relative`.
const stagedPaths = (cwd) => git(cwd, '-c', 'diff.relative=false', 'diff', '--cached', '--name-only').split('\n').filter(Boolean);
// The user's edit of one STATE.md, so the next commit has something to carry.
const editStateMd = (dir, rel) => fs.appendFileSync(path.join(dir, rel, 'STATE.md'), '\nedited\n');

// ─── Fixture helpers ──────────────────────────────────────────────────────────

function planningDirOf(cwd) {
  return path.join(cwd, '.planning');
}

function statePathOf(cwd) {
  return path.join(planningDirOf(cwd), 'state.json');
}

describe('state.json never dirties the tree, as real git judges it (#5505)', () => {
  const w035 = (cwd) => {
    const result = runGsdTools(['validate', 'health'], cwd);
    const { warnings } = commitResult(result);
    assert.ok(Array.isArray(warnings), result.output);
    return warnings.find((w) => w.code === 'W035');
  };
  // The same rule in-process: the CLI output flattens the remedy to prose, the diagnostic keeps typed `remedy.args`.
  const w035Remedy = (cwd) => RULES.find((r) => r.code === 'W035').check(buildPlanningSnapshot(stubProjectContext(cwd)))[0].remedy.args;
  // The CLI's JSON result.
  const commitResult = (c) => JSON.parse(c.output);
  // The user's final commit of one STATE.md edit; `--files` defaults to that file, pass `[]` for the default mode.
  const finalScopedCommit = (tmpDir, rel, files = ['--files', `${rel}/STATE.md`]) => {
    editStateMd(tmpDir, rel);
    commitDocs(tmpDir, files);
  };
  const BEGIN = ['state', 'begin-phase', '--phase', '2', '--name', 'Hardening', '--plans', '2'];
  const STATE_MD = '# Project State\n\n**Current Phase:** 2\n**Current Phase Name:** Hardening\n**Total Phases:** 3\n**Current Plan:** 0\n**Total Plans in Phase:** 0\n**Status:** Ready to plan\n**Last Activity:** 2024-01-01\n';

  // Seeds a committed repo, runs one boundary command, returns paths.
  function boundary(t, { wsName, preTracked, commitDocsOff, priorIgnore, noBoundary } = {}) {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    // autocrlf=true would stage a CRLF rule file as LF and change what the carry check sees
    git(tmpDir, 'config', 'core.autocrlf', 'false');
    // commit_docs false keeps GSD from touching the index, so a tracked copy stays tracked (what W035 reports)
    if (commitDocsOff) fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), '{"commit_docs": false}\n');
    const dir = wsName ? path.join(tmpDir, '.planning', 'workstreams', wsName) : path.join(tmpDir, '.planning');
    fs.mkdirSync(dir, { recursive: true });
    const rel = toPosixPath(path.relative(tmpDir, dir));
    fs.writeFileSync(path.join(dir, 'STATE.md'), STATE_MD);
    if (preTracked) fs.writeFileSync(path.join(dir, 'state.json'), '{}\n');
    if (priorIgnore !== undefined) fs.writeFileSync(path.join(dir, '.gitignore'), priorIgnore === true ? 'scratch/\n' : priorIgnore);
    git(tmpDir, 'add', '-A');
    git(tmpDir, 'commit', '-q', '-m', 'seed');
    if (noBoundary) return { tmpDir, rel };
    const r = runGsdTools(wsName ? [...BEGIN, '--ws', wsName] : BEGIN, tmpDir);
    assert.ok(r.success, `boundary command must succeed: ${r.error}`);
    assert.ok(fs.existsSync(path.join(dir, 'state.json')), 'state.json published');
    return { tmpDir, rel };
  }

  test('freshStateJsonIsIgnoredAndTheScopedFinalCommitLeavesACleanTree', (t) => {
    const { tmpDir, rel } = boundary(t);
    git(tmpDir, 'check-ignore', '-q', `${rel}/state.json`);
    commitDocs(tmpDir, ['--files', `${rel}/STATE.md`]);
    assert.strictEqual(git(tmpDir, 'status', '--porcelain'), '');
  });

  // A scoped commit and a default-mode commit must both carry the migration (the staged removal and the rule file).
  for (const [mode, files] of [['scoped final commit', (rel) => ['--files', `${rel}/STATE.md`]], ['default-mode commit', () => []]]) {
    test(`trackedModifiedStateJsonMigrates: ${mode}`, (t) => {
      const { tmpDir, rel } = boundary(t, { preTracked: true });
      assert.ok(!isTracked(tmpDir, `${rel}/state.json`), 'the boundary untracked the copy');
      assert.ok(fs.existsSync(path.join(tmpDir, rel, 'state.json')), 'the file stays on disk');
      finalScopedCommit(tmpDir, rel, files(rel));
      assert.strictEqual(git(tmpDir, 'status', '--porcelain'), '', 'no GSD-written file is left behind');
      assert.ok(!isTracked(tmpDir, `${rel}/state.json`), 'the removal was committed');
      assert.ok(isTracked(tmpDir, `${rel}/.gitignore`), 'the committed rule was carried');
      assert.strictEqual(publishStateContract(stubProjectContext(tmpDir)).published, true);
      assert.strictEqual(git(tmpDir, 'status', '--porcelain'), '', 'a second boundary is a no-op');
    });
  }

  test('trackedModifiedStateJsonMigratesBesideATrackedGitignore', (t) => {
    const { tmpDir, rel } = boundary(t, { preTracked: true, priorIgnore: true });
    assert.strictEqual(git(tmpDir, 'diff', '--cached', '--name-status', '--', `${rel}/.gitignore`), `M\t${rel}/.gitignore\n`, 'the boundary staged an edit of the tracked rule file');
    finalScopedCommit(tmpDir, rel);
    assert.strictEqual(git(tmpDir, 'status', '--porcelain'), '', 'the edited rule file was carried');
    assert.ok(isIgnored(tmpDir, `${rel}/state.json`), 'the committed rule hides the copy');
  });

  test('aStagedEditOfATrackedStateJsonIsNotCarried', (t) => {
    const { tmpDir, rel } = boundary(t, { preTracked: true });
    fs.mkdirSync(path.join(tmpDir, rel, 'workstreams', 'kept'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, rel, 'workstreams', 'kept', 'STATE.md'), STATE_MD);
    fs.writeFileSync(path.join(tmpDir, rel, 'workstreams', 'kept', 'state.json'), '{}\n');
    git(tmpDir, 'add', '-f', `${rel}/workstreams/kept`);
    git(tmpDir, 'commit', '-q', '-m', 'track kept', '--', `${rel}/workstreams/kept`);
    fs.writeFileSync(path.join(tmpDir, rel, 'workstreams', 'kept', 'state.json'), '{"a":1}\n');
    git(tmpDir, 'add', `${rel}/workstreams/kept/state.json`);
    finalScopedCommit(tmpDir, rel);
    assert.deepStrictEqual(committedPaths(tmpDir), [`${rel}/STATE.md`]);
  });

  // A whitespace-only edit of an existing rule line is the user's own: it must not ride into the unscoped commit.
  for (const [label, edited] of [['trailing spaces', 'scratch/  \n'], ['CRLF', 'scratch/\r\n']]) {
    test(`aStagedEditOfAnExistingRuleLineIsNotCarried: ${label}`, (t) => {
      const { tmpDir, rel } = boundary(t, { preTracked: true, priorIgnore: 'scratch/\n' });
      fs.writeFileSync(path.join(tmpDir, rel, '.gitignore'), `${edited}/state.json\n`);
      git(tmpDir, 'add', `${rel}/.gitignore`);
      finalScopedCommit(tmpDir, rel);
      assert.deepStrictEqual(committedPaths(tmpDir), [`${rel}/STATE.md`]);
    });
  }

  test('theMigrationIsCarriedWhenTheTrackedRuleFileHadNoFinalNewline', (t) => {
    const { tmpDir, rel } = boundary(t, { preTracked: true, priorIgnore: 'scratch/' });
    finalScopedCommit(tmpDir, rel);
    assert.strictEqual(git(tmpDir, 'status', '--porcelain'), '');
  });

  // execGit trims stdout: a rule file ending in a blank line, or an empty one, must still read as "only the added rule"
  for (const [shape, priorIgnore] of [['a trailing blank line', 'scratch/\n\n'], ['an empty file', '']]) {
    test(`theMigrationIsCarriedWhenTheTrackedRuleFileIs: ${shape}`, (t) => {
      const { tmpDir, rel } = boundary(t, { preTracked: true, priorIgnore });
      finalScopedCommit(tmpDir, rel);
      assert.strictEqual(git(tmpDir, 'status', '--porcelain'), '');
    });
  }

  // The carry check reads the rule file's diff text: under color.ui=always (and an external diff driver) the text carries ANSI codes
  // and the check must still see the one added line.
  test('theMigrationIsCarriedUnderColorAlwaysAndAnExternalDiffDriver', (t) => {
    const { tmpDir, rel } = boundary(t, { preTracked: true, priorIgnore: 'scratch/\n' });
    git(tmpDir, 'config', 'color.ui', 'always');
    git(tmpDir, 'config', 'diff.external', 'false');
    finalScopedCommit(tmpDir, rel);
    assert.strictEqual(git(tmpDir, 'status', '--porcelain'), '');
  });

  // textconv rewrites the diff text too: a user `diff=<driver>` attribute on the rule file must not reach the parsed text.
  test('theMigrationIsCarriedUnderAUserTextconvDriverOnTheRuleFile', (t) => {
    const { tmpDir, rel } = boundary(t, { preTracked: true, priorIgnore: 'scratch/\n' });
    writeInfoAttributes(tmpDir, '.gitignore diff=scrub\n');
    git(tmpDir, 'config', 'diff.scrub.textconv', 'echo scrubbed #');
    finalScopedCommit(tmpDir, rel);
    assert.strictEqual(git(tmpDir, 'status', '--porcelain'), '');
  });

  // A `-diff` attribute makes git print "Binary files differ" with no hunk: the parsed text must not depend on it.
  test('theMigrationIsCarriedUnderADiffAttributeOnTheRuleFile', (t) => {
    const { tmpDir, rel } = boundary(t, { preTracked: true, priorIgnore: 'scratch/\n' });
    writeInfoAttributes(tmpDir, '.gitignore -diff\n');
    finalScopedCommit(tmpDir, rel);
    assert.strictEqual(git(tmpDir, 'status', '--porcelain'), '');
  });

  // Property: whatever the rule file held before, a scoped commit carries the migration iff the staged change of the rule file is
  // the single added `/state.json` line. Any extra staged line (blank, trailing spaces, CR) is the user's own and stays staged.
  test('theRuleFileIsCarriedIffItsStagedChangeIsOnlyTheAddedStateJsonLine', async (t) => {
    const line = fc.constantFrom('scratch/', '*.log', '');
    const extra = fc.constantFrom('', 'mine/', 'x  ', 'y\r');
    await fc.assert(fc.asyncProperty(
      fc.array(line, { maxLength: 2 }), fc.boolean(), fc.constantFrom('\n', '\r\n'), fc.array(extra, { maxLength: 3 }),
      async (prior, finalNewline, eol, extras) => {
        const body = prior.join(eol);
        const { tmpDir, rel } = boundary(t, { preTracked: true, priorIgnore: body && finalNewline ? body + eol : body });
        fs.appendFileSync(path.join(tmpDir, rel, '.gitignore'), extras.map((l) => `${l}\n`).join(''));
        git(tmpDir, 'add', `${rel}/.gitignore`);
        finalScopedCommit(tmpDir, rel);
        const committed = committedPaths(tmpDir);
        if (extras.length === 0) {
          assert.strictEqual(git(tmpDir, 'status', '--porcelain'), '', 'the migration was carried');
        } else {
          assert.deepStrictEqual(committed, [`${rel}/STATE.md`], 'the user\'s staged lines stay out of the commit');
        }
      },
    ), { seed: 5550, numRuns: 12, examples: [[[], true, '\n', []], [['scratch/'], true, '\n', ['', 'mine/', 'x  ']]] });
  });

  test('trackedModifiedStateJsonMigratesForAWorkstreamCopyToo', (t) => {
    const { tmpDir, rel } = boundary(t, { wsName: 'ws1', preTracked: true });
    commitDocs(tmpDir, ['--files', `${rel}/STATE.md`]);
    assert.strictEqual(git(tmpDir, 'status', '--porcelain'), '');
  });

  // The migration is per scope: a sibling workstream copy is untracked only when its own scope allows it.
  test('theMigrationUntracksEverySiblingCopyButThoseWhoseScopeOptsOutOrNegatesTheRule', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    const ws = (name) => path.join(tmpDir, '.planning', 'workstreams', name);
    const project = (name) => path.join(tmpDir, '.planning', name);
    for (const name of ['pA', 'pB', 'pC']) {
      fs.mkdirSync(project(name), { recursive: true });
      fs.writeFileSync(path.join(project(name), 'STATE.md'), STATE_MD);
      fs.writeFileSync(path.join(project(name), 'state.json'), '{}\n');
    }
    fs.writeFileSync(path.join(project('pA'), 'config.json'), '{"commit_docs": false}\n');
    for (const name of ['ws1', 'ws2', 'ws3', 'ws4', 'ws5', 'ws6', 'ws7', 'ws8']) {
      fs.mkdirSync(ws(name), { recursive: true });
      fs.writeFileSync(path.join(ws(name), 'STATE.md'), STATE_MD);
      fs.writeFileSync(path.join(ws(name), 'state.json'), '{}\n');
    }
    fs.writeFileSync(path.join(ws('ws2'), 'config.json'), '{"commit_docs": false}\n');
    fs.writeFileSync(path.join(ws('ws3'), '.gitignore'), '!/state.json\n');
    fs.writeFileSync(path.join(ws('ws8'), '.gitignore'), '!state.json\n'); // git reads this spelling as a negation too
    fs.appendFileSync(excludeFile(tmpDir), '!/.planning/pB/state.json\n'); // a negation in info/exclude, not in the copy's own .gitignore
    fs.writeFileSync(path.join(ws('ws4'), 'config.json'), '{"commit_docs": 0}\n'); // the commit policy reads every falsy value as off
    fs.writeFileSync(path.join(ws('ws5'), 'config.json'), '{"commit_docs": null}\n');
    fs.writeFileSync(path.join(ws('ws6'), 'config.json'), '{"commit_docs": ""}\n');
    // The project-and-workstream shape `planningDir(ctx, ws, project)` builds: the path-to-scope parse must split it the same way.
    for (const [name, config] of [['pWsOut', '{"commit_docs": false}\n'], ['pWsIn', '{"commit_docs": true}\n']]) {
      const dir = path.join(project('pA'), 'workstreams', name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'STATE.md'), STATE_MD);
      fs.writeFileSync(path.join(dir, 'state.json'), '{}\n');
      fs.writeFileSync(path.join(dir, 'config.json'), config);
    }
    git(tmpDir, 'add', '-A');
    git(tmpDir, 'commit', '-q', '-m', 'seed');
    assert.ok(runGsdTools([...BEGIN, '--ws', 'ws1'], tmpDir).success);
    assert.ok(!isTracked(tmpDir, '.planning/workstreams/ws1/state.json'), 'the active scope migrates');
    assert.ok(!isTracked(tmpDir, '.planning/workstreams/ws7/state.json'), 'a sibling with no opt-out migrates too');
    assert.ok(!isTracked(tmpDir, '.planning/pC/state.json'), 'a project sibling with no opt-out migrates');
    assert.ok(isTracked(tmpDir, '.planning/pA/workstreams/pWsOut/state.json'), 'a project-and-workstream copy answers for its own scope');
    assert.ok(!isTracked(tmpDir, '.planning/pA/workstreams/pWsIn/state.json'), 'a project-and-workstream copy with no opt-out migrates');
    for (const rel of ['workstreams/ws2', 'workstreams/ws3', 'workstreams/ws8', 'pB', 'workstreams/ws4', 'workstreams/ws5', 'workstreams/ws6', 'pA']) {
      assert.ok(isTracked(tmpDir, `.planning/${rel}/state.json`), `${rel} keeps its copy tracked`);
    }
  });

  test('aNegatedActiveCopyStillMigratesItsSiblingCopy', (t) => {
    // git lets the later line win, so the second spelling negates too.
    for (const rules of ['!/state.json\n', '/state.json\n!/state.*\n']) {
      const tmpDir = createTempGitProject();
      t.after(() => cleanup(tmpDir));
      const wsDir = path.join(tmpDir, '.planning', 'workstreams', 'ws1');
      fs.mkdirSync(wsDir, { recursive: true });
      for (const dir of [path.join(tmpDir, '.planning'), wsDir]) {
        fs.writeFileSync(path.join(dir, 'STATE.md'), STATE_MD);
        fs.writeFileSync(path.join(dir, 'state.json'), '{}\n');
      }
      fs.writeFileSync(path.join(tmpDir, '.planning', '.gitignore'), rules);
      git(tmpDir, 'add', '-A');
      git(tmpDir, 'commit', '-q', '-m', 'seed');
      assert.ok(runGsdTools(BEGIN, tmpDir).success);
      assert.ok(isTracked(tmpDir, '.planning/state.json'), 'the negated copy stays tracked');
      assert.ok(!isTracked(tmpDir, '.planning/workstreams/ws1/state.json'), 'the sibling copy migrates');
    }
  });

  test('aStagedEditOfTheUsersOwnGitignoreIsNotCarriedIntoAScopedCommit', (t) => {
    const { tmpDir, rel } = boundary(t, { preTracked: true, priorIgnore: true });
    fs.appendFileSync(path.join(tmpDir, rel, '.gitignore'), 'mine/\n');
    git(tmpDir, 'add', `${rel}/.gitignore`);
    finalScopedCommit(tmpDir, rel);
    assert.deepStrictEqual(committedPaths(tmpDir), [`${rel}/STATE.md`]);
    assert.strictEqual(git(tmpDir, 'diff', '--cached', '--name-only', '--', `${rel}/.gitignore`), `${rel}/.gitignore\n`, 'the user\'s staged edit is still staged');
  });

  // The carry makes the commit unscoped, so a staged gitlink the user's diff settings hide must turn it off too.
  test('aStagedSubmoduleBumpHiddenByDiffIgnoreSubmodulesIsNotCarried', (t) => {
    const { tmpDir, rel } = boundary(t, { preTracked: true });
    git(tmpDir, 'config', 'diff.ignoreSubmodules', 'all');
    git(tmpDir, 'update-index', '--add', '--cacheinfo', `160000,${git(tmpDir, 'rev-parse', 'HEAD').trim()},vendor`);
    finalScopedCommit(tmpDir, rel);
    assert.deepStrictEqual(committedPaths(tmpDir), [`${rel}/STATE.md`]);
  });

  // The carry makes the commit unscoped, so a path the user staged outside a project nested in its repo must turn it off,
  // also under the user's `diff.relative=true` (it makes a plain `git diff --cached` list paths relative to cwd too).
  for (const relative of ['false', 'true']) {
    test(`aFileStagedOutsideANestedProjectIsNotCarriedBesideTheMigration: diff.relative=${relative}`, (t) => {
      const tmpDir = createTempGitProject();
      t.after(() => cleanup(tmpDir));
      const sub = path.join(tmpDir, 'sub');
      fs.mkdirSync(path.join(sub, '.planning'), { recursive: true });
      fs.writeFileSync(path.join(sub, '.planning', 'STATE.md'), STATE_MD);
      fs.writeFileSync(path.join(sub, '.planning', 'state.json'), '{}\n');
      git(tmpDir, 'add', '-A');
      git(tmpDir, 'commit', '-q', '-m', 'seed');
      git(tmpDir, 'config', 'diff.relative', relative);
      assert.ok(runGsdTools(BEGIN, sub).success);
      assert.ok(stagedPaths(tmpDir).includes('sub/.planning/.gitignore'), 'the boundary staged the migration');
      fs.writeFileSync(path.join(tmpDir, 'outside.txt'), 'mine\n');
      git(tmpDir, 'add', 'outside.txt');
      editStateMd(sub, '.planning');
      commitDocs(sub, ['--files', '.planning/STATE.md']);
      assert.deepStrictEqual(committedPaths(tmpDir), ['sub/.planning/STATE.md']);
      assert.ok(stagedPaths(tmpDir).includes('outside.txt'), 'the user\'s staged file is still staged');
      // Control: with nothing of the user's staged, the same scoped commit carries the migration, and the
      // named, ignored state.json is skipped. Both resolve against the project, not the worktree root.
      git(tmpDir, 'rm', '--cached', '-q', 'outside.txt');
      fs.appendFileSync(path.join(sub, '.planning', 'STATE.md'), '\nmore\n');
      commitDocs(sub, ['--files', '.planning/STATE.md', '.planning/state.json']);
      assert.deepStrictEqual(committedPaths(tmpDir).sort(), ['sub/.planning/.gitignore', 'sub/.planning/STATE.md', 'sub/.planning/state.json']);
      assert.deepStrictEqual(stagedPaths(tmpDir), []);
    });
  }

  // Real git and a real bash: begin-phase stages the untrack, so only a commit after it in the same fence leaves the wave merge a clean index.
  test('theBeginPhaseFenceCommitsTheMigrationItStagedInARealGitRepo', { skip: skipUnless('bash') }, (t) => {
    const { tmpDir } = boundary(t, { preTracked: true, noBoundary: true });
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '01-foundation');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '01-01-PLAN.md'), '# Plan\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), '# Roadmap\n\n### Phase 1: Foundation\n- [ ] w\n');
    git(tmpDir, 'add', '-A');
    git(tmpDir, 'commit', '-q', '-m', 'phase');
    const script = `set -u\nGSD_WS=\ngsd_run() { "${toPosixPath(process.execPath)}" "${toPosixPath(TOOLS_PATH)}" "$@"; }\n${beginPhaseFence()}`;
    const run = requireExited(runHook('-s', [], { interpreter: 'bash', input: script, cwd: tmpDir, env: isolatedEnv({ home: tmpDir, path: process.env.PATH }) }), 'begin-phase fence');
    assert.strictEqual(run.exitCode, 0, run.stderr);
    assert.ok(!isTracked(tmpDir), 'the index no longer holds state.json');
    assert.strictEqual(committedPaths(tmpDir).includes('.planning/state.json'), true, 'HEAD holds the removal');
    assert.deepStrictEqual(stagedPaths(tmpDir), []);
  });

  test('stagedMigrationIgnoresDeclaredRemovals', (t) => {
    const { tmpDir } = boundary(t, { preTracked: true });
    fs.unlinkSync(path.join(tmpDir, '.planning', 'STATE.md'));
    const run = runGsdTools(['commit', 'docs: untrack state.json', '--staged-migration', '--files-removed', '.planning/STATE.md'], tmpDir);
    assert.strictEqual(JSON.parse(run.output).committed, true, run.error);
    assert.deepStrictEqual(committedPaths(tmpDir).sort(), ['.planning/.gitignore', '.planning/state.json']);
  });

  // The wave merge (`git merge --no-ff`) refuses a changed index, so execute-phase commits the migration its begin-phase staged.
  test('executePhaseCommitsTheStagedMigrationBeforeTheWaveMerge', { skip: skipUnless('bash') }, (t) => {
    const { tmpDir } = boundary(t, { preTracked: true });
    // allow-test-rule: source-text-is-the-product (#5505) the shipped workflow line is what runs
    const workflow = fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-phase.md'), 'utf8');
    const lines = workflow.split(/\r?\n/);
    const commit = lines.find((l) => l.startsWith('gsd_run query commit') && l.includes('--staged-migration'));
    assert.ok(commit, 'execute-phase.md holds the migration commit line');
    const line = `${lines.find((l) => l.startsWith('W='))}\n${commit}`;
    const bash = (gsdRun) => {
      const run = requireExited(runHook('-s', [], { interpreter: 'bash', input: `${gsdRun}\n${line}\n`, cwd: tmpDir, env: isolatedEnv({ home: tmpDir, path: process.env.PATH, override: { GIT_LITERAL_PATHSPECS: '1' } }) }), 'migration commit line');
      assert.strictEqual(run.exitCode, 0, run.stderr);
      return run.stdout;
    };
    const runLine = () => bash(`gsd_run() { "${toPosixPath(process.execPath)}" "${toPosixPath(TOOLS_PATH)}" "$@"; }`);
    // The commit reads `commit_docs` of the workstream that begin-phase wrote to.
    const argv = bash(`gsd_run() { printf '%s\\n' "$@"; }\nGSD_WS='--ws alpha'`).split(/\r?\n/);
    assert.ok(argv.includes('--ws=alpha'));
    // Beside a staged file of the user's the commit would carry no removal, so the line makes none.
    const userFile = path.join(tmpDir, 'user.txt');
    fs.writeFileSync(userFile, 'x\n');
    git(tmpDir, 'add', 'user.txt');
    const unmigrated = git(tmpDir, 'rev-parse', 'HEAD');
    runLine();
    assert.strictEqual(git(tmpDir, 'rev-parse', 'HEAD'), unmigrated);
    git(tmpDir, 'rm', '-q', '-f', 'user.txt');
    // Nor beside the user's own staged line in the rule file the migration wrote.
    const ruleFile = path.join(tmpDir, '.planning', '.gitignore');
    const rule = fs.readFileSync(ruleFile);
    fs.appendFileSync(ruleFile, 'mine\n');
    git(tmpDir, 'add', '.planning/.gitignore');
    runLine();
    assert.strictEqual(git(tmpDir, 'rev-parse', 'HEAD'), unmigrated);
    fs.writeFileSync(ruleFile, rule);
    git(tmpDir, 'add', '.planning/.gitignore');
    // Nor for the rule line alone: with no staged removal there is no migration to commit.
    git(tmpDir, 'reset', '-q', 'HEAD', '--', '.planning/state.json');
    runLine();
    assert.strictEqual(git(tmpDir, 'rev-parse', 'HEAD'), unmigrated);
    git(tmpDir, 'rm', '-q', '--cached', '.planning/state.json');
    // A project no git repo owns has no staged migration: a skip, not the not-a-repo refusal.
    const plain = createTempProject();
    t.after(() => cleanup(plain));
    const skip = runGsdTools(['commit', 'docs: untrack state.json', '--staged-migration', '--files', '.planning/STATE.md'], plain);
    assert.strictEqual(JSON.parse(skip.output).reason, 'no_staged_migration');
    // The commit holds the migration alone: the begin-phase edit of STATE.md and any other planning edit stay out.
    fs.appendFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '\nbegin-phase edit\n');
    // The default path: no `execute:pre` hook is active, the fragment hands back to the host, and the migration still commits.
    assert.deepStrictEqual(JSON.parse(runGsdTools(['loop', 'render-hooks', 'execute:pre', '--raw'], tmpDir).output).activeHooks, []);
    assert.strictEqual(JSON.parse(runLine()).committed, true);
    assert.deepStrictEqual(committedPaths(tmpDir).sort(), ['.planning/.gitignore', '.planning/state.json']);
    git(tmpDir, 'checkout', '-q', '--', '.planning/STATE.md');
    // With nothing staged the line adds no commit, even when STATE.md has an edit of its own.
    const head = git(tmpDir, 'rev-parse', 'HEAD');
    const stateMd = path.join(tmpDir, '.planning', 'STATE.md');
    const before = fs.readFileSync(stateMd);
    fs.appendFileSync(stateMd, '\nmore\n');
    runLine();
    assert.strictEqual(git(tmpDir, 'rev-parse', 'HEAD'), head);
    // Nor with only a file of the user's staged: the line asks for a staged state.json removal.
    fs.writeFileSync(path.join(tmpDir, 'user.txt'), 'x\n');
    git(tmpDir, 'add', 'user.txt');
    runLine();
    assert.strictEqual(git(tmpDir, 'rev-parse', 'HEAD'), head);
    assert.deepStrictEqual(stagedPaths(tmpDir), ['user.txt']);
    git(tmpDir, 'rm', '-q', '-f', 'user.txt');
    fs.writeFileSync(stateMd, before);
    const wave = path.join(createTempDir('gsd-5505-wave-'), 'wt');
    t.after(() => cleanup(path.dirname(wave)));
    git(tmpDir, 'worktree', 'add', '-q', '-b', 'wave', wave);
    fs.writeFileSync(path.join(wave, 'work.txt'), 'x\n');
    git(wave, 'add', 'work.txt');
    git(wave, 'commit', '-q', '-m', 'wave');
    git(tmpDir, 'merge', 'wave', '--no-ff', '--no-edit');
    assert.strictEqual(git(tmpDir, 'status', '--porcelain'), '');
  });

  // `--files-removed` alone is a commit of the caller's own, so it takes the staged migration too.
  test('aRemovalOnlyCommitCarriesTheStagedMigration', (t) => {
    const { tmpDir, rel } = boundary(t, { preTracked: true });
    const doc = path.join(tmpDir, rel, 'todo.md');
    fs.writeFileSync(doc, 'x\n');
    git(tmpDir, 'add', `${rel}/todo.md`);
    git(tmpDir, 'commit', '-q', '-m', 'todo', '--', `${rel}/todo.md`);
    cleanup(doc);
    commitDocs(tmpDir, ['--files-removed', `${rel}/todo.md`]);
    assert.deepStrictEqual(stagedPaths(tmpDir), []);
  });

  // The carry's own `:(glob)` probe must not read a parent's GIT_LITERAL_PATHSPECS as plain names, or the migration stays staged beside the commit.
  test('aParentsLiteralPathspecsSettingStillCarriesTheMigrationIntoAScopedCommit', (t) => {
    const { tmpDir, rel } = boundary(t, { preTracked: true });
    setEnvForTest(t, { GIT_LITERAL_PATHSPECS: '1' });
    finalScopedCommit(tmpDir, rel);
    assert.strictEqual(git(tmpDir, 'status', '--porcelain'), '');
  });

  // A `.planning/<dir>/` that is no project matches the migration's pathspecs too: a staged state.json removal or rule-file edit there is the user's.
  test('aStagedStateJsonRemovalUnderANonProjectPlanningDirIsNotCarriedIntoAScopedCommit', (t) => {
    const { tmpDir, rel } = boundary(t, { preTracked: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'intel'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.planning', 'intel', 'state.json'), '{}\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'intel', '.gitignore'), 'x/\n');
    git(tmpDir, 'add', '.planning/intel');
    git(tmpDir, 'commit', '-q', '-m', 'intel', '--', '.planning/intel');
    git(tmpDir, 'rm', '-q', '--cached', '.planning/intel/state.json');
    finalScopedCommit(tmpDir, rel);
    assert.deepStrictEqual(committedPaths(tmpDir), [`${rel}/STATE.md`]);
    assert.ok(stagedPaths(tmpDir).includes('.planning/intel/state.json'), 'the user\'s staged removal is still staged');
  });

  // A probe that hits its bound is unknown, not "not ignored": neither the exclude entry nor the untrack may follow.
  test('aTimedOutIgnoreProbeLeavesTheExcludeAndTheTrackedCopyAlone', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    fs.writeFileSync(path.join(planningDirOf(tmpDir), 'STATE.md'), STATE_MD);
    fs.writeFileSync(statePathOf(tmpDir), '{}\n');
    // an explicit true skips loadConfig's own probe, so the publisher's probe is the one that times out
    fs.writeFileSync(path.join(planningDirOf(tmpDir), 'config.json'), '{"commit_docs": true}\n');
    git(tmpDir, 'add', '-A');
    git(tmpDir, 'commit', '-q', '-m', 'seed');
    const before = readExclude(tmpDir);
    interceptGitIn(t, (args) => (args.includes('check-ignore') && args.includes('-q')
      ? { ...failedGit(''), status: null, signal: 'SIGTERM', error: Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' }) }
      : undefined));
    const written = [];
    t.mock.method(process.stderr, 'write', (chunk) => { written.push(String(chunk)); return true; });
    assert.strictEqual(publishStateContract(stubProjectContext(tmpDir)).published, true);
    assert.deepStrictEqual(written, []);
    assert.strictEqual(readExclude(tmpDir), before);
    assert.ok(isTracked(tmpDir));
  });

  test('aTimedOutIgnoreProbeDoesNotTurnCommitDocsOn', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    fs.writeFileSync(path.join(planningDirOf(tmpDir), 'config.json'), '{}');
    interceptGitIn(t, (args) => (args.includes('check-ignore') && args.includes('-q')
      ? { ...failedGit(''), status: null, signal: 'SIGTERM', error: Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' }) }
      : undefined));
    assert.strictEqual(loadConfig(stubProjectContext(tmpDir), { persist: false }).commit_docs, false);
  });

  test('aUserNegationKeepsATrackedStateJsonTracked', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), STATE_MD);
    fs.writeFileSync(path.join(tmpDir, '.planning', 'state.json'), '{}\n');
    fs.appendFileSync(excludeFile(tmpDir), '!/.planning/state.json\n');
    git(tmpDir, 'add', '-A');
    git(tmpDir, 'commit', '-q', '-m', 'seed');
    assert.ok(runGsdTools(BEGIN, tmpDir).success);
    assert.ok(isTracked(tmpDir));
  });

  test('newProjectIgnoreRuleIsWrittenBeforeAnyBoundaryCommand', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    cleanup(path.join(tmpDir, '.planning', 'config.json'));
    const before = readExclude(tmpDir);
    const r = runGsdTools(['config-new-project', '{}'], tmpDir, homeSandboxEnv(tmpDir));
    assert.ok(r.success, r.error || r.output);
    git(tmpDir, 'check-ignore', '-q', '.planning/state.json');
    git(tmpDir, 'check-ignore', '-q', '.planning/workstreams/ws1/state.json');
    assert.strictEqual(readExclude(tmpDir), before, 'the rule is committed content, not a per-clone exclude');
  });

  test('newProjectIgnoreRuleUnderAnEnvWorkstreamSitsAtThePlanningRoot', { skip: skipUnless('bash') }, (t) => {
    // allow-test-rule: source-text-is-the-product (#5505) the shipped workflow line is what runs
    const commitLines = ['new-project.md', 'new-project/steps/auto-mode-config.md'].map((f) => fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'workflows', f), 'utf8')
      .split(/\r?\n/).find((l) => l.startsWith('gsd_run query commit "chore: add project config"')));
    assert.strictEqual(commitLines[1], commitLines[0]);
    for (const [scope, root] of [[{ GSD_WORKSTREAM: 'ws1' }, '.planning'], [{ GSD_PROJECT: 'proj', GSD_WORKSTREAM: 'ws1' }, '.planning/proj']]) {
      const tmpDir = createTempGitProject();
      t.after(() => cleanup(tmpDir));
      cleanup(path.join(tmpDir, '.planning', 'config.json'));
      const env = { ...homeSandboxEnv(tmpDir), ...scope };
      const r = runGsdTools(['config-new-project', '{}'], tmpDir, env);
      assert.ok(r.success, r.error || r.output);
      git(tmpDir, 'check-ignore', '-q', `${root}/state.json`);
      git(tmpDir, 'check-ignore', '-q', `${root}/workstreams/ws2/state.json`);
      const init = JSON.parse(runGsdTools(['init', 'new-project'], tmpDir, env).output);
      const line = commitLines[0].replaceAll('{config_path}', init.config_path).replaceAll('{config_gitignore_path}', init.config_gitignore_path).replaceAll('{project_gitignore_path}', init.project_gitignore_path);
      const run = requireExited(runHook('-s', [], { interpreter: 'bash', input: `gsd_run() { "${toPosixPath(process.execPath)}" "${toPosixPath(TOOLS_PATH)}" "$@"; }\n${line}\n`, cwd: tmpDir, env: isolatedEnv({ home: tmpDir, path: process.env.PATH, override: scope }) }), 'new-project commit line');
      assert.strictEqual(run.exitCode, 0, run.stderr);
      assert.ok(committedPaths(tmpDir).includes(`${root}/.gitignore`), run.stdout);
    }
  });

  test('newProjectIgnoreRuleIsNotWrittenWhenPlanningIsAlreadyIgnored', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    cleanup(path.join(tmpDir, '.planning', 'config.json'));
    fs.appendFileSync(excludeFile(tmpDir), '.planning\n');
    const r = runGsdTools(['config-new-project', '{}'], tmpDir, homeSandboxEnv(tmpDir));
    assert.ok(r.success, r.error || r.output);
    assert.ok(!fs.existsSync(path.join(tmpDir, '.planning', '.gitignore')));
  });

  test('newProjectIgnoreRuleNeverWritesThroughADanglingSymlinkedGitignore', (t) => {
    const tmpDir = createTempGitProject();
    const outside = createTempDir('gsd-5505-newproject-dangling-');
    t.after(() => { cleanup(tmpDir); cleanup(outside); });
    cleanup(path.join(tmpDir, '.planning', 'config.json'));
    const target = path.join(outside, 'missing.txt');
    const rule = path.join(tmpDir, '.planning', '.gitignore');
    if (!canSymlink(target, rule)) return t.skip(symlinkSkip());
    const r = runGsdTools(['config-new-project', '{}'], tmpDir, homeSandboxEnv(tmpDir));
    assert.ok(r.success, r.error || r.output);
    assert.strictEqual(fs.existsSync(target), false, 'the link target is still absent');
    // control: with a plain rule file the same command writes the rule
    fs.unlinkSync(rule);
    cleanup(path.join(tmpDir, '.planning', 'config.json'));
    assert.ok(runGsdTools(['config-new-project', '{}'], tmpDir, homeSandboxEnv(tmpDir)).success);
    git(tmpDir, 'check-ignore', '-q', '.planning/state.json');
  });

  test('newProjectIgnoreRuleNeverWritesThroughASymlinkedGitignore', (t) => {
    const tmpDir = createTempGitProject();
    const outside = createTempDir('gsd-5505-newproject-');
    t.after(() => { cleanup(tmpDir); cleanup(outside); });
    cleanup(path.join(tmpDir, '.planning', 'config.json'));
    const target = path.join(outside, 'target.txt');
    fs.writeFileSync(target, 'outside-original\n');
    const rule = path.join(tmpDir, '.planning', '.gitignore');
    if (!canSymlink(target, rule)) return t.skip(symlinkSkip());
    const r = runGsdTools(['config-new-project', '{}'], tmpDir, homeSandboxEnv(tmpDir));
    assert.ok(r.success, r.error || r.output);
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'outside-original\n', 'the link target is untouched');
    // control: with a plain rule file the same command writes the rule
    fs.unlinkSync(rule);
    cleanup(path.join(tmpDir, '.planning', 'config.json'));
    assert.ok(runGsdTools(['config-new-project', '{}'], tmpDir, homeSandboxEnv(tmpDir)).success);
    git(tmpDir, 'check-ignore', '-q', '.planning/state.json');
  });

  test('newProjectIgnoreRuleKeepsAFreshCloneCleanBeforeAnyBoundaryCommand', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    cleanup(path.join(tmpDir, '.planning', 'config.json'));
    assert.ok(runGsdTools(['config-new-project', '{}'], tmpDir, homeSandboxEnv(tmpDir)).success);
    const c = runGsdTools(['commit', 'chore: add project config', '--files', '.planning/config.json', '.planning/.gitignore'], tmpDir);
    assert.ok(c.success && commitResult(c).committed, `config commit: ${c.error || c.output}`);
    const cloneRoot = createTempDir('gsd-clone-');
    t.after(() => cleanup(cloneRoot));
    const clone = path.join(cloneRoot, 'clone');
    gitOrThrow(['clone', '-q', tmpDir, clone], { cwd: cloneRoot });
    fs.mkdirSync(path.join(clone, '.planning', 'workstreams', 'ws1'), { recursive: true });
    fs.writeFileSync(path.join(clone, '.planning', 'state.json'), '{}\n');
    fs.writeFileSync(path.join(clone, '.planning', 'workstreams', 'ws1', 'state.json'), '{}\n');
    assert.strictEqual(git(clone, 'status', '--porcelain'), '');
  });

  test('aParentsLiteralPathspecsSettingStillHidesTheCopy', (t) => {
    const { tmpDir } = boundary(t, { noBoundary: true });
    setEnvForTest(t, { GIT_LITERAL_PATHSPECS: '1' });
    assert.ok(runGsdTools(BEGIN, tmpDir).success);
    setEnvForTest(t, { GIT_LITERAL_PATHSPECS: undefined }); // the test's own git must not inherit it either
    assert.ok(isIgnored(tmpDir, '.planning/state.json'), 'the copy is hidden');
  });

  test('aBoundaryHidesTheUntrackedCopiesOfTheOtherScopes', (t) => {
    const { tmpDir } = boundary(t, { wsName: 'a', noBoundary: true });
    for (const ws of ['b', 'c']) fs.mkdirSync(path.join(tmpDir, '.planning', 'workstreams', ws), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.planning', 'workstreams', 'c', 'config.json'), '{"commit_docs": false}\n');
    for (const rel of ['state.json', 'workstreams/b/state.json', 'workstreams/c/state.json']) fs.writeFileSync(path.join(tmpDir, '.planning', rel), '{}\n');
    assert.ok(runGsdTools([...BEGIN, '--ws', 'a'], tmpDir).success);
    assert.ok(isIgnored(tmpDir, '.planning/state.json'), 'the root copy is hidden');
    assert.ok(isIgnored(tmpDir, '.planning/workstreams/b/state.json'), 'the sibling copy is hidden');
    assert.ok(!isIgnored(tmpDir, '.planning/workstreams/c/state.json'), 'the opted-out copy is left alone');
  });

  test('anIgnoredRuleFileBlocksNeitherTheProjectCommitNorTheMigration', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    fs.writeFileSync(path.join(tmpDir, '.gitignore'), '.*\n!.planning/\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), STATE_MD);
    fs.writeFileSync(statePathOf(tmpDir), '{}\n');
    git(tmpDir, 'add', '-f', '.gitignore', '.planning');
    git(tmpDir, 'commit', '-q', '-m', 'seed');
    assert.ok(runGsdTools(BEGIN, tmpDir).success);
    assert.ok(!isTracked(tmpDir), 'the copy migrates');
    commitDocs(tmpDir, ['--files', '.planning/STATE.md', '.planning/.gitignore']);
    assert.strictEqual(git(tmpDir, 'status', '--porcelain'), '');
  });

  test('w035NamesAnUnmergedStateJsonOnce', (t) => {
    const { tmpDir } = boundary(t, { preTracked: true, commitDocsOff: true });
    const blob = git(tmpDir, 'rev-parse', 'HEAD:.planning/state.json').trim();
    git(tmpDir, 'rm', '-q', '--cached', '.planning/state.json');
    gitOrThrow(['update-index', '--index-info'], { cwd: tmpDir, input: [1, 2, 3].map((n) => `100644 ${blob} ${n}\t.planning/state.json\n`).join('') });
    assert.deepStrictEqual(w035Remedy(tmpDir).paths, ['.planning/state.json']);
  });

  test('caseBHealthW035NamesATrackedStateJsonABoundaryLeftModifiedAndIsSilentForAnUntrackedExcludedCopy', (t) => {
    const { tmpDir, rel } = boundary(t, { wsName: 'ws1', preTracked: true, commitDocsOff: true });
    const p = `${rel}/state.json`;
    assert.strictEqual(git(tmpDir, 'status', '--porcelain', '--', p), ` M ${p}\n`, 'the boundary left the tracked copy modified');
    const warning = w035(tmpDir);
    assert.ok(warning, 'validate health must report W035');
    const args = w035Remedy(tmpDir);
    assert.deepStrictEqual(args.paths, [p]);
    assert.strictEqual(args.untrack, `git --literal-pathspecs rm --cached --ignore-unmatch -- ${p}`);

    const fresh = boundary(t, { wsName: 'ws1' });
    assert.ok(fs.existsSync(path.join(fresh.tmpDir, p)), 'excluded copy is present');
    assert.strictEqual(w035(fresh.tmpDir), undefined, 'an untracked, excluded copy raises no W035');
  });

  test('caseBW035PathsForANestedProjectAreRelativeToTheProjectDirectory', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    const sub = path.join(tmpDir, 'sub');
    fs.mkdirSync(path.join(sub, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(sub, '.planning', 'STATE.md'), STATE_MD);
    fs.writeFileSync(path.join(sub, '.planning', 'state.json'), '{}\n');
    git(tmpDir, 'add', '-A');
    git(tmpDir, 'commit', '-q', '-m', 'seed');
    const warning = w035(sub);
    assert.ok(warning, 'validate health must report W035');
    // paths are relative to the project directory, not the repo root: that is what the "from the project directory" advice rests on
    const args = w035Remedy(sub);
    assert.deepStrictEqual(args.paths, ['.planning/state.json']);
    assert.strictEqual(args.untrack, 'git --literal-pathspecs rm --cached --ignore-unmatch -- .planning/state.json');
  });

  test('commitFilesOnAnUntrackedIgnoredStateJsonSkipsItAndStillCommitsTheRest', (t) => {
    const { tmpDir, rel } = boundary(t);
    editStateMd(tmpDir, rel);
    const c = runGsdTools(['commit', 'docs: mixed', '--files', `${rel}/state.json`, `${rel}/STATE.md`], tmpDir);
    assert.ok(c.success, `commit must not abort on the ignored path: ${c.error}`);
    const out = commitResult(c);
    assert.strictEqual(out.committed, true);
    assert.deepStrictEqual(out.skipped_files, [`${rel}/state.json`]);
    assert.strictEqual(git(tmpDir, 'status', '--porcelain'), '');
  });

  // The skip decision uses the normalized path; `check-ignore` gets the spelling as given. Both must agree.
  const SPELLINGS = [
    ['an empty path segment', (p) => p.replace('/state.json', '//state.json')],
    ['a leading dot segment', (p) => `./${p}`],
    ['a trailing slash', (p) => `${p}/`],
    ['a parent segment', (p) => p.replace('/state.json', `/../${path.basename(path.dirname(p))}/state.json`)],
    ['an absolute path', (p, tmpDir) => path.join(fs.realpathSync.native(tmpDir), p)],
    // null: the host forbids symlinks; the test skips.
    ['a symlinked absolute path', (p, tmpDir) => {
      const l = `${tmpDir}-link`;
      return canSymlink(tmpDir, l, process.platform === 'win32' ? 'junction' : 'dir') ? path.join(l, p) : null;
    }],
  ];
  for (const [label, spell] of SPELLINGS) {
    test(`commitFilesSkipsTheIgnoredStateJsonSpelledWith: ${label}`, (t) => {
      const { tmpDir, rel } = boundary(t);
      t.after(() => cleanup(`${tmpDir}-link`));
      editStateMd(tmpDir, rel);
      const given = spell(`${rel}/state.json`, tmpDir);
      if (given === null) return t.skip(symlinkSkip());
      const c = runGsdTools(['commit', 'docs: spelling', '--files', given, `${rel}/STATE.md`], tmpDir);
      const out = commitResult(c);
      assert.strictEqual(out.committed, true, c.output);
      assert.deepStrictEqual(out.skipped_files, [given]);
      assert.deepStrictEqual(committedPaths(tmpDir), [`${rel}/STATE.md`]);
    });
  }

  // git adds a symlink itself, not its target, so the leaf stays lexical: a state.json that links outside the project is still the publish path.
  test('commitFilesSkipsAnIgnoredStateJsonThatIsASymlinkOutsideTheProject', (t) => {
    const { tmpDir, rel } = boundary(t);
    const outside = `${tmpDir}-outside.json`;
    t.after(() => cleanup(outside));
    fs.writeFileSync(outside, '{}\n');
    const link = path.join(tmpDir, rel, 'state.json');
    cleanup(link);
    if (!canSymlink(outside, link, 'file')) return t.skip(symlinkSkip());
    editStateMd(tmpDir, rel);
    const out = commitResult(runGsdTools(['commit', 'docs: link', '--files', `${rel}/state.json`, `${rel}/STATE.md`], tmpDir));
    assert.strictEqual(out.committed, true, JSON.stringify(out));
    assert.deepStrictEqual(out.skipped_files, [`${rel}/state.json`]);
  });

  test('commitFilesSkipsAnotherWorkstreamsIgnoredStateJsonWhenTheEnvSelectsNone', (t) => {
    const { tmpDir, rel } = boundary(t, { wsName: 'ws1' });
    editStateMd(tmpDir, rel);
    const c = runGsdTools(['commit', 'docs: ws', '--files', `${rel}/state.json`, `${rel}/STATE.md`], tmpDir);
    assert.ok(c.success, `commit must not abort on the ignored path: ${c.error}`);
    assert.deepStrictEqual(commitResult(c).skipped_files, [`${rel}/state.json`]);
  });

  test('commitFilesStillFailsClosedOnAnIgnoredUntrackedPathThatIsNotTheDerivedStateJson', (t) => {
    const { tmpDir, rel } = boundary(t);
    fs.appendFileSync(path.join(tmpDir, '.gitignore'), '*.log\n');
    fs.writeFileSync(path.join(tmpDir, rel, 'secret.log'), 'x\n');
    const c = runGsdTools(['commit', 'docs: y', '--files', `${rel}/secret.log`], tmpDir);
    const out = commitResult(c);
    assert.strictEqual(out.committed, false, 'naming an ignored file must not silently succeed');
    assert.strictEqual(out.reason, 'staging_failed');
    assert.strictEqual(out.skipped_files, undefined);
  });

  test('commitFilesStillFailsClosedOnAnIgnoredStateJsonInADirectoryThatIsNotAProject', (t) => {
    const { tmpDir } = boundary(t);
    fs.mkdirSync(path.join(tmpDir, '.planning', 'intel'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.planning', 'intel', 'state.json'), '{}\n');
    fs.appendFileSync(excludeFile(tmpDir), '.planning/intel/\n');
    const out = commitResult(runGsdTools(['commit', 'docs: z', '--files', '.planning/intel/state.json'], tmpDir));
    assert.strictEqual(out.committed, false);
    assert.strictEqual(out.reason, 'staging_failed');
    assert.strictEqual(out.skipped_files, undefined);
  });

  test('commitFilesStillStagesATrackedStateJsonThatIsAlsoIgnored', (t) => {
    const { tmpDir, rel } = boundary(t);
    fs.writeFileSync(path.join(tmpDir, rel, 'state.json'), '{}\n');
    git(tmpDir, 'add', '-f', `${rel}/state.json`);
    git(tmpDir, 'commit', '-q', '-m', 'track');
    fs.appendFileSync(path.join(tmpDir, rel, 'state.json'), '\n');
    git(tmpDir, 'check-ignore', '--no-index', '-q', '--', `${rel}/state.json`);
    const c = runGsdTools(['commit', 'docs: n', '--files', `${rel}/state.json`], tmpDir);
    assert.ok(c.success, `tracked-and-ignored state.json must stage: ${c.error}`);
    const out = commitResult(c);
    assert.strictEqual(out.committed, true);
    assert.strictEqual(out.skipped_files, undefined);
    assert.strictEqual(git(tmpDir, 'show', `HEAD:${rel}/state.json`), '{}\n\n', 'the edit committed; the file stays tracked');
  });

  // Input matrix of the `--files` parse the skip branch sits behind: a value that is blank or full of shell
  // metacharacters is data (skipped like any missing file), never a command. An empty value fails closed (below).
  const ODD_FILES = [
    ['a blank value', '   '],
    ['shell metacharacters', '$(touch pwned); `touch pwned2` | x'],
    ['a unicode path', 'dokumente/übersicht-日本語.md'],
    ['a very long value', `${'x'.repeat(300)}/${'y'.repeat(5000)}.md`],
  ];
  for (const [label, value] of ODD_FILES) {
    test(`commitFilesBesideTheIgnoredStateJsonSkipsItAndCommitsOnlyTheNamedFile: ${label}`, (t) => {
      const { tmpDir, rel } = boundary(t);
      editStateMd(tmpDir, rel);
      const c = runGsdTools(['commit', 'docs: odd', '--files', value, `${rel}/state.json`, `${rel}/STATE.md`], tmpDir);
      const out = commitResult(c);
      assert.strictEqual(out.committed, true, c.output);
      assert.ok(Array.isArray(out.skipped_files), c.output);
      assert.ok(out.skipped_files.includes(`${rel}/state.json`), c.output);
      assert.deepStrictEqual(committedPaths(tmpDir), [`${rel}/STATE.md`]);
      assert.ok(!fs.existsSync(path.join(tmpDir, 'pwned')) && !fs.existsSync(path.join(tmpDir, 'pwned2')), 'no shell ran');
      assert.strictEqual(git(tmpDir, 'status', '--porcelain'), '');
    });
  }

  // A malformed `--files` spelling is refused: nothing is staged or committed.
  const MALFORMED_FILES = [
    ['an equals assignment', (rel) => [`--files=${rel}/STATE.md`]],
    ['an empty equals assignment', () => ['--files=']],
    ['a doubled equals assignment', () => ['--files==x']],
  ];
  for (const [label, argv] of MALFORMED_FILES) {
    test(`commitFilesWithAMalformedSpellingCommitsNothing: ${label}`, (t) => {
      const { tmpDir, rel } = boundary(t);
      editStateMd(tmpDir, rel);
      const head = git(tmpDir, 'rev-parse', 'HEAD');
      const c = runGsdTools(['commit', 'docs: malformed', ...argv(rel)], tmpDir);
      assert.strictEqual(c.success, false, 'the CLI refuses the spelling with its own error');
      assert.strictEqual(git(tmpDir, 'rev-parse', 'HEAD'), head, 'no commit was made');
      assert.deepStrictEqual(stagedPaths(tmpDir), [], 'the index is unchanged');
      assert.strictEqual(git(tmpDir, 'diff', '--name-only'), `${rel}/STATE.md\n`, 'the edit stays uncommitted');
    });
  }

  // No usable list (a bare `--files`, or a value that is a flag) is the default `.planning/` commit, as on the base.
  const NO_LIST_FILES = [
    ['a missing value', () => ['--files']],
    ['a flag-shaped value', () => ['--files', '--no-verify']],
  ];
  for (const [label, argv] of NO_LIST_FILES) {
    test(`commitFilesWithNoUsableListCommitsTheDefaultScope: ${label}`, (t) => {
      const { tmpDir, rel } = boundary(t);
      editStateMd(tmpDir, rel);
      // A second dirty file tells the default scope from a commit scoped to STATE.md.
      fs.writeFileSync(path.join(tmpDir, rel, 'extra.md'), 'x\n');
      const c = runGsdTools(['commit', 'docs: no list', ...argv(rel)], tmpDir);
      assert.strictEqual(commitResult(c).committed, true, c.output);
      assert.deepStrictEqual(committedPaths(tmpDir), [`${rel}/STATE.md`, `${rel}/extra.md`]);
      assert.strictEqual(git(tmpDir, 'status', '--porcelain'), '');
    });
  }

  test('commitFilesWithAnEmptyValueFailsClosedAndStagesNothing', (t) => {
    const { tmpDir, rel } = boundary(t);
    editStateMd(tmpDir, rel);
    const out = commitResult(runGsdTools(['commit', 'docs: empty', '--files', '', `${rel}/STATE.md`], tmpDir));
    assert.strictEqual(out.committed, false);
    assert.strictEqual(out.reason, 'staging_failed');
    assert.deepStrictEqual(stagedPaths(tmpDir), [], 'the index is unchanged');
  });

  test('commitFilesWithABareSlashIsRefusedAsOutsideTheWorktreeAndStagesNothing', (t) => {
    const { tmpDir, rel } = boundary(t);
    editStateMd(tmpDir, rel);
    const c = runGsdTools(['commit', 'docs: slash', '--files', '/', `${rel}/STATE.md`, '--json-errors'], tmpDir);
    assert.strictEqual(c.success, false);
    const out = commitResult({ output: c.error.trim().split('\n').pop(), error: c.error });
    assert.strictEqual(out.committed, false);
    assert.strictEqual(out.reason, 'outside_worktree');
    assert.deepStrictEqual(stagedPaths(tmpDir), [], 'the index is unchanged');
  });

  test('aRepeatedFilesFlagMergesItsRunsAndTheSkipStillAppliesToEach', (t) => {
    const { tmpDir, rel } = boundary(t);
    editStateMd(tmpDir, rel);
    const c = runGsdTools(['commit', 'docs: twice', '--files', `${rel}/state.json`, '--files', `${rel}/STATE.md`], tmpDir);
    const out = commitResult(c);
    assert.strictEqual(out.committed, true, c.output);
    assert.deepStrictEqual(out.skipped_files, [`${rel}/state.json`]);
    assert.strictEqual(git(tmpDir, 'status', '--porcelain'), '');
  });

  test('workstreamStateJsonIsIgnored', (t) => {
    const { tmpDir, rel } = boundary(t, { wsName: 'ws1' });
    git(tmpDir, 'check-ignore', '-q', `${rel}/state.json`);
    assert.strictEqual(git(tmpDir, 'status', '--porcelain', '--', `${rel}/state.json`), '');
  });

  test('commitFilesOfOnlyTheIgnoredUntrackedStateJsonCommitsNothingAndReportsItSkipped', (t) => {
    const { tmpDir, rel } = boundary(t);
    const out = commitResult(runGsdTools(['commit', 'docs: only', '--files', `${rel}/state.json`], tmpDir));
    assert.strictEqual(out.committed, false);
    assert.strictEqual(out.reason, 'nothing_to_commit');
    assert.deepStrictEqual(out.skipped_files, [`${rel}/state.json`]);
  });
});

// ─── Git-ignore of the derived cache (#5505) ─────────────────────────────

describe('state contract — real git ignores state.json via info/exclude (#5505)', () => {
  // this file runs real git and has Windows-only branches: it passes its own child_process so the conformance tier keeps it
  const interceptGit = (t, intercept) => interceptGitIn(t, intercept, require('node:child_process'));
  // A project nested in an enclosing repo is edited only when that repo tracks a file under it.
  const trackUnder = (repo, sub) => { fs.writeFileSync(path.join(sub, 'tracked.txt'), 'x'); git(repo, '--literal-pathspecs', 'add', '--', path.join(sub, 'tracked.txt')); };

  test('writesTheRepoExcludeFile', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    const before = excludeSize(tmpDir);
    assert.strictEqual(isIgnored(tmpDir, '.planning/state.json'), false);
    assert.strictEqual(publishStateContract(stubProjectContext(tmpDir)).published, true);
    assert.strictEqual(isIgnored(tmpDir, '.planning/state.json'), true);
    assert.ok(excludeSize(tmpDir) > before, 'the entry went into info/exclude');
  });

  test('isIdempotentEvenOnACrlfExclude', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    publishStateContract(stubProjectContext(tmpDir));
    const exclude = excludeFile(tmpDir);
    fs.writeFileSync(exclude, readExclude(tmpDir).replace(/\r?\n/g, '\r\n'));
    const before = excludeSize(tmpDir);
    publishStateContract(stubProjectContext(tmpDir));
    assert.strictEqual(excludeSize(tmpDir), before);
  });

  test('linkedWorktreeWritesTheCommonExclude', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    const wt = path.join(tmpDir, 'linked');
    git(tmpDir, 'worktree', 'add', '-q', '-b', 'wt', wt);
    fs.mkdirSync(planningDirOf(wt), { recursive: true });
    publishStateContract(stubProjectContext(wt));
    git(wt, 'check-ignore', '-q', '.planning/state.json');
  });

  test('globCharsInThePrefixAreEscaped', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    // The entry is always `/<prefix>state.json` and the prefix starts with `d`, so `#`, `!` and space
    // sit mid-pattern. Windows forbids backslash, `*` and `?` in file names (isFsLegalName).
    const meta = fc.constantFrom('\\', '*', '?', ' ', '[', ']', '#', '!', 'a', 'b');
    const names = fc.array(meta, { minLength: 1, maxLength: 6 }).map((cs) => `d${cs.join('')}`).filter(isFsLegalName);
    fc.assert(fc.property(names, (name) => {
      const sub = path.join(tmpDir, name);
      fs.mkdirSync(planningDirOf(sub), { recursive: true });
      trackUnder(tmpDir, sub);
      publishStateContract(stubProjectContext(sub));
      git(tmpDir, 'check-ignore', '-q', `${name}/.planning/state.json`);
      // An escaped entry matches only its own directory, never a glob sibling.
      assert.strictEqual(isIgnored(tmpDir, 'dX/.planning/state.json'), false);
    }), { seed: 5505, numRuns: 15 });
  });

  test('aLeadingSpaceInThePrefixSurvivesGitOutputTrimming', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    const sub = path.join(tmpDir, ' notes');
    fs.mkdirSync(planningDirOf(sub), { recursive: true });
    trackUnder(tmpDir, sub);
    publishStateContract(stubProjectContext(sub));
    git(tmpDir, 'check-ignore', '-q', ' notes/.planning/state.json');
  });

  test('aNewlineInThePlanningPathIsRejected', { skip: isFsLegalName('a\nb') ? false : platformSkip('this platform rejects a newline in a directory name') }, (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    const before = readExclude(tmpDir);
    const sub = path.join(tmpDir, 'a\nb');
    fs.mkdirSync(planningDirOf(sub), { recursive: true });
    trackUnder(tmpDir, sub);
    assert.strictEqual(publishStateContract(stubProjectContext(sub)).published, true);
    // gitignore cannot express a newline in a pattern: the path is rejected, no truncated entry is written.
    assert.strictEqual(readExclude(tmpDir), before);
  });

  test('ignoresInheritedGitDirEnv', (t) => {
    const tmpDir = createTempGitProject();
    const other = createTempGitProject();
    t.after(() => { cleanup(tmpDir); cleanup(other); });
    const before = readExclude(other);
    setEnvForTest(t, { GIT_DIR: path.join(other, '.git') });
    publishStateContract(stubProjectContext(tmpDir));
    setEnvForTest(t, { GIT_DIR: undefined });
    assert.ok(isIgnored(tmpDir, '.planning/state.json'));
    assert.strictEqual(readExclude(other), before);
  });

  const trackStateJson = (repo) => {
    fs.writeFileSync(statePathOf(repo), '{}\n');
    git(repo, 'add', '-f', '--', '.planning/state.json');
    git(repo, 'commit', '-q', '-m', 'track');
  };
  // Under an ignored `.planning`, git refuses to stage the rule file, so the migration rolls its removal back.
  // The rule file it wrote on the way is what shows that the gate was open.
  const wroteRuleFile = (repo) => fs.existsSync(path.join(planningDirOf(repo), '.gitignore'));

  // The commit_docs gate must also read the cwd repo: an inherited GIT_DIR must not flip it.
  for (const [name, cwdIgnores] of [['otherRepoIgnoresOnly', false], ['cwdRepoIgnoresOnly', true]]) {
    test(`commitDocsGateIgnoresInheritedGitDir:${name}`, (t) => {
      const tmpDir = createTempGitProject();
      const other = createTempGitProject();
      t.after(() => { cleanup(tmpDir); cleanup(other); });
      fs.writeFileSync(path.join(planningDirOf(tmpDir), 'config.json'), '{}'); // no config at all skips the ignore tier, as loadConfig does
      fs.appendFileSync(excludeFile(cwdIgnores ? tmpDir : other), '.planning\n');
      // An ignored file gets no new exclude entry either way: a tracked copy is what lets an open gate act.
      if (cwdIgnores) trackStateJson(tmpDir);
      const before = readExclude(tmpDir);
      setEnvForTest(t, { GIT_DIR: path.join(other, '.git') });
      publishStateContract(stubProjectContext(tmpDir));
      setEnvForTest(t, { GIT_DIR: undefined });
      // .planning ignored in the cwd repo means commit_docs is off: its exclude and its tree stay untouched.
      if (cwdIgnores) {
        assert.strictEqual(readExclude(tmpDir), before);
        assert.strictEqual(wroteRuleFile(tmpDir), false, 'the gate is shut, so no migration starts');
      }
      else assert.ok(isIgnored(tmpDir, '.planning/state.json'));
    });
  }

  test('anExcludeFailureStillPublishes', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    const exclude = excludeFile(tmpDir);
    fs.mkdirSync(exclude, { recursive: true });
    assert.strictEqual(publishStateContract(stubProjectContext(tmpDir)).published, true);
    // No partial write: the blocking directory is left as it was, empty.
    assert.deepStrictEqual(fs.readdirSync(exclude), []);
    assert.strictEqual(fs.existsSync(statePathOf(tmpDir)), true);
  });

  for (const [name, flags, status, reply] of [
    ['duplicate', ['--staged-migration', '--staged-migration'], true, 'no_staged_migration'],
    ['withAmend', ['--staged-migration', '--amend'], true, 'no_staged_migration'],
    ['emptyAssignment', ['--staged-migration=', '--json-errors'], false, 'usage'],
  ]) {
    test(`stagedMigrationFlagNegativeForm:${name}`, (t) => {
      const tmpDir = createTempGitProject();
      t.after(() => cleanup(tmpDir));
      fs.writeFileSync(path.join(planningDirOf(tmpDir), 'STATE.md'), 'edit\n');
      const head = git(tmpDir, 'rev-parse', 'HEAD');
      const run = runGsdTools(['commit', 'docs: x', ...flags, '--files', '.planning/STATE.md'], tmpDir);
      assert.strictEqual(run.success, status);
      assert.strictEqual(JSON.parse(status ? run.output : run.error).reason, reply);
      assert.strictEqual(git(tmpDir, 'rev-parse', 'HEAD'), head);
      assert.deepStrictEqual(stagedPaths(tmpDir), []);
    });
  }

  // ADR-3473: a probe git cannot answer is not an empty migration.
  test('aStagedMigrationCommitOnAnIndexGitCannotReadSaysSoNotNoMigration', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    fs.writeFileSync(path.join(tmpDir, '.git', 'index'), 'not an index\n');
    const run = runGsdTools(['commit', 'docs: x', '--staged-migration'], tmpDir);
    assert.strictEqual(run.success, true, run.error);
    assert.strictEqual(JSON.parse(run.output).reason, 'staged_migration_unreadable');
  });

  test('aPlainCommitOnAnIndexGitCannotReadWarnsThenReportsTheStagingFailure', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    fs.writeFileSync(path.join(planningDirOf(tmpDir), 'STATE.md'), 'edit\n');
    fs.writeFileSync(path.join(tmpDir, '.git', 'index'), 'not an index\n');
    const run = runGsdToolsCaptured(['commit', 'docs: x', '--files', '.planning/STATE.md'], tmpDir);
    assert.notStrictEqual(run.stderr, '', 'the unreadable index is reported, not dropped silently');
    assert.strictEqual(JSON.parse(run.stdout).reason, 'staging_failed', run.stdout);
  });

  test('aMigrationRuleFileThatCannotBeWrittenKeepsTheCopyTrackedAndPublishes', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    trackStateJson(tmpDir);
    fs.mkdirSync(path.join(planningDirOf(tmpDir), '.gitignore'));
    assert.strictEqual(publishStateContract(stubProjectContext(tmpDir)).published, true);
    assert.ok(isTracked(tmpDir), 'no rule, no untrack');
    assert.deepStrictEqual(stagedPaths(tmpDir), [], 'nothing is staged');
    assert.strictEqual(fs.existsSync(statePathOf(tmpDir)), true);
  });

  test('aNonGitProjectPublishesWithoutCreatingDotGit', (t) => {
    const tmpDir = createTempProject();
    t.after(() => cleanup(tmpDir));
    assert.strictEqual(publishStateContract(stubProjectContext(tmpDir)).published, true);
    assert.ok(!fs.existsSync(path.join(tmpDir, '.git')));
  });

  test('aFailingRevParseLeavesTheRepoAloneAndStillPublishes', (t) => {
    const tmpDir = createTempProject();
    t.after(() => cleanup(tmpDir));
    fs.mkdirSync(path.join(tmpDir, '.git')); // an empty .git: git rev-parse exits non-zero
    assert.strictEqual(publishStateContract(stubProjectContext(tmpDir)).published, true);
    assert.deepStrictEqual(fs.readdirSync(path.join(tmpDir, '.git')), []);
  });

  test('aPublishAfterTheRepoVanishesDoesNotRecreateIt', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    publishStateContract(stubProjectContext(tmpDir));
    cleanup(path.join(tmpDir, '.git'));
    publishStateContract(stubProjectContext(tmpDir));
    assert.ok(!fs.existsSync(path.join(tmpDir, '.git')));
  });

  test('linkedWorktreesShareOneExcludeEntry', (t) => {
    const tmpDir = createTempGitProject();
    const linked = `${tmpDir}-linked`;
    t.after(() => { cleanup(linked); cleanup(tmpDir); });
    git(tmpDir, 'worktree', 'add', '-q', '-b', 'linked', linked);
    fs.mkdirSync(planningDirOf(linked), { recursive: true });
    publishStateContract(stubProjectContext(tmpDir));
    const before = excludeSize(tmpDir);
    publishStateContract(stubProjectContext(linked));
    git(linked, 'check-ignore', '-q', '.planning/state.json');
    assert.strictEqual(excludeSize(tmpDir), before);
  });

  // The read-check-append is not atomic across linked worktrees: a racing second append leaves a duplicate line, which git reads as one rule.
  test('aDuplicatedExcludeEntryIsHarmless', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    fs.appendFileSync(excludeFile(tmpDir), '/.planning/state.json\n/.planning/state.json\n');
    const before = excludeSize(tmpDir);
    publishStateContract(stubProjectContext(tmpDir));
    git(tmpDir, 'check-ignore', '-q', '.planning/state.json');
    assert.strictEqual(excludeSize(tmpDir), before);
  });

  // Grammar: the prefix alphabet (every gitignore-significant character) crossed with every spelling of a
  // user's negation. The entry is written iff no spelling names the file, and git agrees with the outcome.
  test('prefixEscapeAndNegationProperty', () => {
    const esc = (x) => x.replace(/[\\*?[]/g, '\\$&');
    const chars = fc.constantFrom('\\', '*', '?', '[', ']', '#', '!', ' ', 'a', 'b');
    // Windows strips a trailing space from a directory name and rejects the glob characters; POSIX keeps every case (isFsLegalName).
    const legal = isFsLegalName;
    // Samples the generator: the project at the repo root (empty), a one-character prefix and longer prefixes. The module caps no name length.
    const names = fc.oneof(
      fc.constant(''),
      ...[1, 6, 7].map((n) => fc.array(chars, { minLength: n - 1, maxLength: n - 1 }).map((cs) => `d${cs.join('')}`).filter(legal)),
    );
    const spellings = fc.constantFrom('none', 'anchoredRel', 'rel', 'filename');
    fc.assert(fc.property(names, spellings, (name, spelling) => withTempGitProject((repo) => {
      const sub = name ? path.join(repo, name) : repo;
      fs.mkdirSync(planningDirOf(sub), { recursive: true });
      if (name) trackUnder(repo, sub);
      const rel = `${esc(name ? `${name}/` : '')}.planning/state.json`;
      const negation = { none: null, anchoredRel: `!/${rel}`, rel: `!${rel}`, filename: '!state.json' }[spelling];
      const exclude = excludeFile(repo);
      if (negation) fs.appendFileSync(exclude, `${negation}\n`);
      publishStateContract(stubProjectContext(sub));
      const target = `${name ? `${name}/` : ''}.planning/state.json`;
      assert.strictEqual(isIgnored(repo, target), negation === null);
    })), { seed: 5505, numRuns: 40 });
  });

  test('anExplicitNegationOfTheEntryIsLeftAlone', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    const exclude = excludeFile(tmpDir);
    fs.appendFileSync(exclude, '!/.planning/state.json\n');
    const before = readExclude(tmpDir);
    publishStateContract(stubProjectContext(tmpDir));
    assert.strictEqual(readExclude(tmpDir), before);
  });

  test('excludeFromGitHonoursAnExplicitNegation', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    const exclude = excludeFile(tmpDir);
    fs.appendFileSync(exclude, '!/.planning/x\n');
    const before = readExclude(tmpDir);
    assert.strictEqual(excludeFromGit(tmpDir, planningDirOf(tmpDir), 'x'), false);
    assert.strictEqual(readExclude(tmpDir), before);
  });

  test('ourRuleBesideABangLineStaysPresentUnlessTheProbeFails', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    const dir = planningDirOf(tmpDir);
    const rules = '/state.json\n!keep.txt\n';
    fs.writeFileSync(path.join(dir, '.gitignore'), rules);
    assert.strictEqual(inspectIgnoreRule(dir, 'state.json').state, 'present');
    interceptGitIn(t, (args) => (args.includes('check-ignore') ? { ...failedGit(''), status: 128 } : undefined));
    assert.strictEqual(inspectIgnoreRule(dir, 'state.json').state, 'unsafe');
  });

  test('aNegationAfterOurOwnExcludeEntryStillWins', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    const exclude = excludeFile(tmpDir);
    fs.appendFileSync(exclude, '/.planning/x\n!/.planning/x\n');
    const before = readExclude(tmpDir);
    assert.strictEqual(excludeFromGit(tmpDir, planningDirOf(tmpDir), 'x'), false);
    assert.strictEqual(readExclude(tmpDir), before);
  });

  test('planningRootIsTheGitRoot', (t) => {
    const tmpDir = createTempProject();
    t.after(() => cleanup(tmpDir));
    const planning = planningDirOf(tmpDir);
    git(planning, 'init', '-q');
    publishStateContract(stubProjectContext(tmpDir));
    git(planning, 'check-ignore', '-q', 'state.json');
  });

  test('commitDocsFalseLeavesTheEnclosingRepoAlone', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    fs.writeFileSync(path.join(planningDirOf(tmpDir), 'config.json'), JSON.stringify({ planning: { commit_docs: false } }));
    const before = readExclude(tmpDir);
    assert.strictEqual(publishStateContract(stubProjectContext(tmpDir)).published, true);
    assert.strictEqual(readExclude(tmpDir), before);
  });

  // Parity: the publisher's exclude gate must agree with loadConfig's commit_docs for every
  // config shape (one resolver; a divergence reopens #5505's "never edit a repo that keeps planning out of git").
  const gateShapes = {
    flatFalseNestedTrue: { root: { commit_docs: false, planning: { commit_docs: true } } },
    flatTrueNestedFalse: { root: { commit_docs: true, planning: { commit_docs: false } } },
    nestedFalse: { root: { planning: { commit_docs: false } } },
    nonBooleanTruthy: { root: { commit_docs: 'no' } },
    nonBooleanFalsy: { root: { commit_docs: 0 } },
    empty: { root: {} },
    noConfigFile: { root: null },
    noConfigIgnoredPlanning: { root: null, ignored: true },
    emptyConfigIgnoredPlanning: { root: {}, ignored: true },
    rootFlatFalseWsNestedTrue: { ws: 'ws1', root: { commit_docs: false }, own: { planning: { commit_docs: true } } },
    rootTrueWsAbsent: { ws: 'ws1', root: { commit_docs: true }, own: {} },
    wsOnlyFalse: { ws: 'ws1', root: {}, own: { commit_docs: false } },
    legacyMultiRepoWithSubRepo: { root: { multiRepo: true }, subRepo: true },
    unusableOwnConfigUnderWs: { ws: 'ws1', root: {}, ownRaw: '{ not json' },
    unusableRootConfigUnderWs: { ws: 'ws1', rootRaw: '{ not json', own: { commit_docs: true } },
    absentWsDir: { ws: 'ws1', root: {}, noWsDir: true },
    // GSD_PROJECT + GSD_WORKSTREAM with no workstream config: loadConfig falls back to the PROJECT's config, not the planning root's.
    projectWsConfigAbsent: { project: 'proj', ws: 'ws1', root: { commit_docs: false }, noOwnConfig: true },
  };
  const put = (file, obj, raw) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, raw ?? JSON.stringify(obj));
  };
  for (const [name, shape] of Object.entries(gateShapes)) {
    test(`commitDocsGateMatchesCommitPolicy:${name}`, (t) => {
      const tmpDir = createTempGitProject();
      t.after(() => cleanup(tmpDir));
      setEnvForTest(t, { GSD_PROJECT: shape.project });
      setEnvForTest(t, { GSD_WORKSTREAM: shape.ws });
      const planning = planningDirOf(tmpDir);
      if (shape.root || shape.rootRaw) put(path.join(planning, 'config.json'), shape.root, shape.rootRaw);
      if (shape.subRepo) {
        fs.mkdirSync(path.join(tmpDir, 'sub'));
        git(path.join(tmpDir, 'sub'), 'init', '-q');
      }
      if (shape.ignored) {
        fs.appendFileSync(excludeFile(tmpDir), '.planning\n');
        trackStateJson(tmpDir);
      }
      if (shape.ws && !shape.noWsDir) {
        const wsDir = path.join(planning, ...(shape.project ? [shape.project] : []), 'workstreams', shape.ws);
        if (shape.noOwnConfig) fs.mkdirSync(wsDir, { recursive: true });
        else put(path.join(wsDir, 'config.json'), shape.own, shape.ownRaw);
      }
      const expected = resolveCommitDocsPolicy(loadConfig(stubProjectContext(tmpDir), { persist: false }), null, () => isGitIgnored(stubProjectContext(tmpDir), '.planning')).resolved;
      const before = excludeSize(tmpDir);
      publishStateContract(stubProjectContext(tmpDir));
      // With no workstream directory the publisher writes no state.json and so no entry.
      const published = path.join(planningPaths(stubProjectContext(tmpDir)).planning, 'state.json');
      assert.strictEqual(fs.existsSync(published), !shape.noWsDir);
      if (expected && !shape.noWsDir) assert.ok(isIgnored(tmpDir, toPosixPath(path.relative(tmpDir, published))));
      else assert.strictEqual(excludeSize(tmpDir), before);
      if (shape.ignored) assert.strictEqual(wroteRuleFile(tmpDir), expected, 'the migration starts only through an open gate');
    });
  }

  // The exact budget, which the state contract feature doc states
  // in words and points here for: ten bounded git calls per boundary. A nested project trades the state-head `rev-parse HEAD` for the ownership `ls-files`, so it spends the
  // same ten. The fixture is clean, has an upstream and keeps commit_docs truthy, so every call the budget lists runs. `projectDir` is the project's
  // directory under the repo ('' for a project at the repo root).
  const countedBoundary = (t, projectDir) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    const bare = createTempDir('gsd-upstream-');
    t.after(() => cleanup(bare));
    git(bare, 'init', '-q', '--bare');
    const project = path.join(tmpDir, projectDir);
    const planning = path.join(project, '.planning');
    fs.mkdirSync(planning, { recursive: true });
    fs.writeFileSync(path.join(planning, 'STATE.md'), '# State\n');
    fs.writeFileSync(path.join(planning, 'PROJECT.md'), '# Project\n');
    fs.writeFileSync(path.join(planning, 'config.json'), '{}');
    git(tmpDir, 'add', '-A');
    git(tmpDir, 'commit', '-q', '-m', 'planning');
    git(tmpDir, 'remote', 'add', 'origin', bare);
    git(tmpDir, 'push', '-q', '-u', 'origin', 'HEAD');
    const calls = [];
    interceptGit(t, (args, opts) => { calls.push({ args, timeout: opts && opts.timeout }); });
    assert.strictEqual(publishStateContract(stubProjectContext(project)).published, true);
    // Windows asks git for the layout of a repo outside the user's home (ownedByThisUser), and from a nested project git's
    // spelling of the git dir can differ from the start's, which adds `worktree list` (readGitFacts); those calls are not the budget's.
    return process.platform === 'win32' ? calls.filter(({ args }) => !args.includes('--git-common-dir') && !args.includes('worktree')) : calls;
  };

  for (const [label, projectDir, budget] of [['a project at the repo root', '', 10], ['a project nested in its repo', 'sub', 10]]) {
    test(`aBoundaryCommandSpawnsExactlyTheBudgetedGitCalls: ${label}`, (t) => {
      const calls = countedBoundary(t, projectDir);
      assert.strictEqual(calls.length, budget, JSON.stringify(calls.map(({ args }) => args.join(' '))));
      // the calls this change adds to every boundary command (the ignore probes, the exclude rev-parse, the tracked-copy
      // listing and the staged-removal listing) are bounded by an explicit timeout
      const added = calls.filter(({ args }) => args.includes('check-ignore') || args.includes('info/exclude') || args.includes('ls-files') || args.includes('--diff-filter=D'));
      assert.ok(added.length >= 2);
      assert.ok(added.every(({ timeout }) => timeout > 0 && timeout <= GIT_PROBE_TIMEOUT_MS), JSON.stringify(added));
    });
  }

  test('publishLeavesALegacyConfigUnrewritten', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    const cfg = path.join(planningDirOf(tmpDir), 'config.json');
    fs.writeFileSync(cfg, '{"branching_strategy":"none"}');
    assert.strictEqual(publishStateContract(stubProjectContext(tmpDir)).published, true);
    // publish writes only state.json: loadConfig's legacy migration would rewrite this file.
    assert.strictEqual(fs.readFileSync(cfg, 'utf8'), '{"branching_strategy":"none"}');
  });

  test('publishWithAStateMdLeavesALegacyConfigUnrewrittenAndSilent', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    fs.writeFileSync(path.join(planningDirOf(tmpDir), 'STATE.md'), '# State\n');
    const cfg = path.join(planningDirOf(tmpDir), 'config.json');
    fs.writeFileSync(cfg, '{"branching_strategy":"none"}');
    const written = [];
    t.mock.method(process.stderr, 'write', (chunk) => { written.push(String(chunk)); return true; });
    assert.strictEqual(publishStateContract(stubProjectContext(tmpDir)).published, true);
    // classifyProject reads sub_repos through loadConfig: that read must neither migrate the file nor warn.
    assert.strictEqual(fs.readFileSync(cfg, 'utf8'), '{"branching_strategy":"none"}');
    assert.deepStrictEqual(written, []);
  });

  test('aNestedProjectOwnershipProbeIsBounded', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    const sub = path.join(tmpDir, 'sub');
    fs.mkdirSync(planningDirOf(sub), { recursive: true });
    trackUnder(tmpDir, sub);
    const probes = [];
    interceptGit(t, (args, opts, fn) => { if (fn === 'spawnSync' && args.includes('ls-files')) probes.push(opts.timeout); });
    publishStateContract(stubProjectContext(sub));
    // the ownership probe, then the untracked-copy and tracked-copy listings: all on the probe bound
    assert.deepStrictEqual(probes, [GIT_PROBE_TIMEOUT_MS, GIT_PROBE_TIMEOUT_MS, GIT_PROBE_TIMEOUT_MS]);
  });

  test('publishStaysSilentOnStderrWithAMalformedConfig', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    fs.writeFileSync(path.join(planningDirOf(tmpDir), 'config.json'), '{ not json');
    const written = [];
    t.mock.method(process.stderr, 'write', (chunk) => { written.push(String(chunk)); return true; });
    assert.strictEqual(publishStateContract(stubProjectContext(tmpDir)).published, true);
    // REQ-SC-04: the publisher is invisible to the parent command's output.
    assert.deepStrictEqual(written, []);
  });

  // REQ-SC-04: every stderr diagnostic of a read sits behind `quiet`. One fixture per guard; the loud
  // read afterwards proves the fixture reaches its guard and that the quiet read did not consume the
  // once-per-process dedupe slot of a later loud read.
  describe('quietReadStaysSilentAtEveryGuard', () => {
    const shapes = {
      rootConfigUnusable: { ws: 'ws', build: ({ planning }) => { put(path.join(planning, 'config.json'), null, '{ not json'); put(path.join(planning, 'workstreams', 'ws', 'config.json'), {}); } },
      rootSectionNotObject: { ws: 'ws', build: ({ planning }) => { put(path.join(planning, 'config.json'), { multiRepo: true, planning: 'x' }); put(path.join(planning, 'workstreams', 'ws', 'config.json'), {}); } },
      ownConfigUnusable: { build: ({ planning }) => put(path.join(planning, 'config.json'), null, '{ not json') },
      ownSectionNotObject: { build: ({ planning }) => put(path.join(planning, 'config.json'), { multiRepo: true, planning: 'x' }) },
      unknownKeys: { build: ({ planning, name }) => put(path.join(planning, 'config.json'), { [`zz_unknown_${name}`]: 1 }) },
      profileOverrides: { build: ({ planning, name }) => put(path.join(planning, 'config.json'), { runtime: `zz-runtime-${name}` }) },
      invalidCommitTimeout: { build: ({ planning, name }) => put(path.join(planning, 'config.json'), { git: { commit_timeout_ms: name } }) },
      unusableGlobalDefaults: { build: ({ planning, home }) => { cleanup(planning); put(path.join(home, '.gsd', 'defaults.json'), null, '{ not json'); } },
    };
    for (const [name, shape] of Object.entries(shapes)) {
      test(`quietReadStaysSilent:${name}`, (t) => {
        const tmpDir = createTempGitProject();
        const home = createTempDir('gsd-quiet-home-');
        t.after(() => { cleanup(tmpDir); cleanup(home); });
        setEnvForTest(t, { GSD_HOME: home });
        setEnvForTest(t, { GSD_PROJECT: undefined });
        setEnvForTest(t, { GSD_WORKSTREAM: shape.ws });
        shape.build({ planning: planningDirOf(tmpDir), home, name });
        const written = [];
        t.mock.method(process.stderr, 'write', (chunk) => { written.push(String(chunk)); return true; });
        loadConfigResolved(stubProjectContext(tmpDir), { persist: false, quiet: true });
        assert.deepStrictEqual(written, []);
        loadConfigResolved(stubProjectContext(tmpDir), { persist: false });
        assert.ok(written.length > 0, 'the same read, loud, warns');
      });
    }
  });

  test('publishReadsTheConfigWithoutRewritingIt', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    const planning = path.join(tmpDir, '.planning');
    fs.writeFileSync(path.join(planning, 'ROADMAP.md'), '## Progress\n\n| Phase | Plans Complete | Status | Completed |\n|---|---|---|---|\n| 1. A | 0/1 | Planned | - |\n');
    // A legacy key: a persisting read normalizes it and writes the file back.
    const config = JSON.stringify({ branching_strategy: 'phase' });
    fs.writeFileSync(path.join(planning, 'config.json'), config);
    publishStateContract(stubProjectContext(tmpDir));
    assert.strictEqual(fs.readFileSync(path.join(planning, 'config.json'), 'utf8'), config);
  });

  test('preTrackedCopyIsMigratedOnceAndStaged', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    trackStateJson(tmpDir);
    publishStateContract(stubProjectContext(tmpDir));
    // The removal and the committed rule are staged; the file stays on disk.
    const staged = () => git(tmpDir, 'status', '--porcelain');
    assert.strictEqual(staged(), 'A  .planning/.gitignore\nD  .planning/state.json\n');
    assert.ok(fs.existsSync(statePathOf(tmpDir)));
    // Idempotent: a second publish changes nothing and spawns no removal or staging call.
    const before = staged();
    const calls = [];
    interceptGit(t, (args) => { calls.push(args); });
    publishStateContract(stubProjectContext(tmpDir));
    assert.deepStrictEqual(calls.filter((args) => args.includes('rm') || args.includes('add')), []);
    assert.ok(calls.some((args) => args.includes('ls-files')), 'control: the intercept saw the boundary');
    assert.strictEqual(staged(), before);
  });

  test('preTrackedCopyWithAUserNegationStaysTracked', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    trackStateJson(tmpDir);
    fs.appendFileSync(excludeFile(tmpDir), '!/.planning/*.json\n');
    publishStateContract(stubProjectContext(tmpDir));
    assert.ok(isTracked(tmpDir), 'the user\'s negation keeps the copy tracked');
    assert.ok(!fs.existsSync(path.join(planningDirOf(tmpDir), '.gitignore')));
  });

  test('aGlobNegationOfTheFileIsRespected', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    fs.appendFileSync(excludeFile(tmpDir), '!/.planning/*.json\n');
    const before = readExclude(tmpDir);
    publishStateContract(stubProjectContext(tmpDir));
    assert.strictEqual(readExclude(tmpDir), before);
  });

  test('aCommittedRuleThatAlreadyHidesTheFileAddsNoExcludeEntry', (t) => {
    const tmpDir = createTempGitProject();
    t.after(() => cleanup(tmpDir));
    fs.writeFileSync(path.join(planningDirOf(tmpDir), '.gitignore'), '/state.json\n');
    const before = readExclude(tmpDir);
    publishStateContract(stubProjectContext(tmpDir));
    assert.strictEqual(readExclude(tmpDir), before);
  });

  // The migration's refusals (#5505 review of 2026-11-18). Each refusal keeps the copy tracked and writes
  // nothing; the control in the same test clears the one cause and shows the migration then runs.
  describe('migrationRefusals', () => {
    const rulePathOf = (cwd) => path.join(planningDirOf(cwd), '.gitignore');
    // What git holds staged for the rule file: the proof the migration wrote and staged it, in place of reading it back.
    const ruleStaged = (cwd) => git(cwd, 'diff', '--cached', '--name-only', '--', '.planning/.gitignore').trim();
    // The user's scoped final commit of STATE.md alone; returns the paths it carried.
    const commitStateMd = (tmpDir) => {
      commitDocs(tmpDir, ['--files', '.planning/STATE.md']);
      return committedPaths(tmpDir);
    };
    /** A project whose state.json (and, when given, `.gitignore`) is committed. */
    function trackedProject(t, ruleText) {
      const tmpDir = createTempGitProject();
      t.after(() => cleanup(tmpDir));
      // Git for Windows defaults to core.autocrlf=true, which would hide a CRLF work tree behind an LF blob
      git(tmpDir, 'config', 'core.autocrlf', 'false');
      trackStateJson(tmpDir);
      if (ruleText !== undefined) {
        fs.writeFileSync(rulePathOf(tmpDir), ruleText);
        git(tmpDir, 'add', '-f', '--', '.planning/.gitignore');
        git(tmpDir, 'commit', '-q', '-m', 'track the rule file');
      }
      return tmpDir;
    }

    test('aStagedRemovalListingGitCannotAnswerIsUnreadableNotEmpty', (t) => {
      const outside = createTempDir('gsd-5505-nogit-');
      t.after(() => cleanup(outside));
      const listing = listStagedStateJsonRemovals(stubProjectContext(outside));
      assert.deepStrictEqual([listing.value, listing.scope, listing.reason], [[], SCOPE.UNREADABLE, 'not_a_git_repo']);
    });

    test('aStagedRemovalPairedWithAStagedAddOfTheSameBytesIsStillListed', (t) => {
      const tmpDir = trackedProject(t);
      const moved = path.join(planningDirOf(tmpDir), 'workstreams', 'ws1', 'state.json');
      fs.mkdirSync(path.dirname(moved), { recursive: true });
      fs.copyFileSync(path.join(planningDirOf(tmpDir), 'state.json'), moved);
      git(tmpDir, 'rm', '--cached', '-q', '--', '.planning/state.json');
      git(tmpDir, 'add', '-f', '--', '.planning/workstreams/ws1/state.json');
      assert.deepStrictEqual(listStagedStateJsonRemovals(stubProjectContext(tmpDir)).value, ['.planning/state.json']);
    });

    // Without the staged list a half-done migration cannot be told from the user's own `git rm --cached`: the call ends.
    for (const [label, result] of [
      ['exits1', failedGit('fatal: bad object')],
      ['timesOut', { ...failedGit(''), status: null, signal: 'SIGTERM', error: Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' }) }],
    ]) {
      test(`aStagedRemovalListingThatFailsLeavesTheCopyTrackedAndNothingStaged:${label}`, (t) => {
        const tmpDir = trackedProject(t);
        let failList = true;
        interceptGit(t, (args) => (failList && args.includes('--diff-filter=D') ? result : undefined));
        publishStateContract(stubProjectContext(tmpDir));
        assert.ok(isTracked(tmpDir), 'the copy stays tracked');
        assert.deepStrictEqual(stagedPaths(tmpDir), [], 'nothing is staged');
        // control: once git answers, the migration runs
        failList = false;
        publishStateContract(stubProjectContext(tmpDir));
        assert.ok(!isTracked(tmpDir));
      });
    }

    // The carry's migration listing fails: nothing is carried and the discarded input is reported.
    test('aCarryProbeThatFailsIsNotCarriedIntoAScopedCommit', (t) => {
      const tmpDir = trackedProject(t);
      fs.writeFileSync(path.join(planningDirOf(tmpDir), 'STATE.md'), '# Project State\n');
      git(tmpDir, 'add', '--', '.planning/STATE.md');
      git(tmpDir, 'commit', '-q', '-m', 'state');
      publishStateContract(stubProjectContext(tmpDir));
      fs.appendFileSync(path.join(planningDirOf(tmpDir), 'STATE.md'), '\nedited\n');
      interceptGit(t, (args) => (args.includes('--name-status') ? failedGit('fatal: bad object') : undefined));
      const c = runGsdToolsCaptured(['commit', 'docs: final', '--files', '.planning/STATE.md'], tmpDir);
      assert.strictEqual(c.exitCode, 0, c.stderr);
      assert.deepStrictEqual(committedPaths(tmpDir), ['.planning/STATE.md']);
      assert.ok(stagedPaths(tmpDir).includes('.planning/state.json'), 'the removal stays staged');
      assert.notStrictEqual(c.stderr, '', 'the discarded input is reported, not dropped silently');
    });

    // A staged deletion of a file with the migration's rule-file bytes pairs with the staged add as a rename: it is still the user's.
    test('aStagedDeletionPairedWithTheMigrationsRuleFileAsARenameIsNotCarried', (t) => {
      const tmpDir = trackedProject(t);
      const wsRule = path.join(planningDirOf(tmpDir), 'workstreams', 'w1', '.gitignore');
      fs.mkdirSync(path.dirname(wsRule), { recursive: true });
      fs.writeFileSync(wsRule, '/state.json\n');
      fs.writeFileSync(path.join(planningDirOf(tmpDir), 'STATE.md'), '# Project State\n');
      git(tmpDir, 'add', '-f', '--', '.planning/workstreams/w1/.gitignore', '.planning/STATE.md');
      git(tmpDir, 'commit', '-q', '-m', 'seed');
      publishStateContract(stubProjectContext(tmpDir));
      git(tmpDir, 'rm', '-q', '--cached', '--', '.planning/workstreams/w1/.gitignore');
      fs.appendFileSync(path.join(planningDirOf(tmpDir), 'STATE.md'), '\nedited\n');
      assert.deepStrictEqual(commitStateMd(tmpDir), ['.planning/STATE.md']);
      const stillStaged = git(tmpDir, 'diff', '--cached', '--name-status', '--no-renames').split('\n').filter(Boolean);
      assert.ok(stillStaged.includes('D\t.planning/workstreams/w1/.gitignore'), 'the user\'s staged deletion is still staged');
    });

    // The carry compares index listings (the pre-staged list and the migration's): both read the unpaired index, or a
    // staged add and delete of the same bytes would show as one rename and the listings would disagree.
    test('everyIndexListingOfTheCommitCarryReadsTheUnpairedIndex', (t) => {
      const tmpDir = trackedProject(t);
      fs.writeFileSync(path.join(planningDirOf(tmpDir), 'STATE.md'), '# Project State\n');
      git(tmpDir, 'add', '--', '.planning/STATE.md');
      git(tmpDir, 'commit', '-q', '-m', 'state');
      publishStateContract(stubProjectContext(tmpDir));
      fs.appendFileSync(path.join(planningDirOf(tmpDir), 'STATE.md'), '\nedited\n');
      const listings = [];
      interceptGit(t, (args) => { if (args.includes('--cached') && args.includes('diff')) listings.push(args); });
      commitStateMd(tmpDir);
      const carry = listings.filter((args) => args.includes('--name-only') || args.includes('--name-status'));
      assert.ok(carry.length >= 2, 'the pre-staged list and the migration list ran');
      assert.deepStrictEqual(carry.filter((args) => !args.includes('--no-renames')), []);
    });

    // Every named file skipped: the call has nothing of its own to commit, so the staged migration is no commit of it.
    test('aCallWhoseNamedFilesAreAllSkippedDoesNotCommitTheStagedMigration', (t) => {
      const tmpDir = trackedProject(t);
      publishStateContract(stubProjectContext(tmpDir));
      const out = JSON.parse(runGsdToolsCaptured(['commit', 'docs: none', '--files', '.planning/missing.md'], tmpDir).stdout);
      assert.deepStrictEqual([out.committed, out.reason], [false, 'nothing_to_commit']);
      assert.ok(stagedPaths(tmpDir).includes('.planning/state.json'), 'the removal stays staged');
    });

    test('aParentsLiteralPathspecsSettingDoesNotHideTheTrackedCopy', (t) => {
      const tmpDir = trackedProject(t);
      setEnvForTest(t, { GIT_LITERAL_PATHSPECS: '1' });
      assert.deepStrictEqual(buildStateJsonTracked(stubProjectContext(tmpDir)).value, ['.planning/state.json']);
    });

    test('aRuleProbeGitCannotAnswerIsUnsafeNotAbsent', (t) => {
      const outside = createTempDir('gsd-5505-nogit-probe-');
      t.after(() => cleanup(outside));
      assert.strictEqual(inspectIgnoreRule(outside, 'state.json').state, 'unsafe');
    });

    test('aSymlinkedRuleFileIsNeverWrittenThrough', (t) => {
      const tmpDir = trackedProject(t);
      const outside = createTempDir('gsd-5505-outside-');
      t.after(() => cleanup(outside));
      // empty, so the user-edit gate (aRuleFileWithTheUsersOwnEditIsNotStaged) cannot be what refuses the link
      const target = path.join(outside, 'target.txt');
      fs.writeFileSync(target, '');
      if (!canSymlink(target, rulePathOf(tmpDir))) return t.skip(symlinkSkip());
      publishStateContract(stubProjectContext(tmpDir));
      assert.strictEqual(fs.readFileSync(target, 'utf8'), '', 'the link target is untouched');
      assert.ok(isTracked(tmpDir), 'the copy stays tracked');
      assert.deepStrictEqual(buildStateJsonTracked(stubProjectContext(tmpDir)).value, ['.planning/state.json'], 'W035 still names it');
      // control: a plain rule file takes the migration
      fs.unlinkSync(rulePathOf(tmpDir));
      publishStateContract(stubProjectContext(tmpDir));
      assert.ok(!isTracked(tmpDir));
      assert.strictEqual(ruleStaged(tmpDir), '.planning/.gitignore');
    });

    test('aDanglingSymlinkedRuleFileIsNeverWrittenThrough', (t) => {
      const tmpDir = trackedProject(t);
      const outside = createTempDir('gsd-5505-dangling-');
      t.after(() => cleanup(outside));
      const target = path.join(outside, 'missing.txt');
      if (!canSymlink(target, rulePathOf(tmpDir))) return t.skip(symlinkSkip());
      publishStateContract(stubProjectContext(tmpDir));
      assert.strictEqual(fs.existsSync(target), false, 'the link target is still absent');
      assert.ok(isTracked(tmpDir), 'the copy stays tracked');
      // control: a dangling link is the only thing that differs from the plain rule file, which takes the migration
      fs.unlinkSync(rulePathOf(tmpDir));
      publishStateContract(stubProjectContext(tmpDir));
      assert.ok(!isTracked(tmpDir));
    });

    // The per-copy probes of one tracked copy over two boundaries: [count of check-ignore -v, git show, rule-file git diff] per boundary.
    // The publisher's own rule probe is one of the check-ignore -v calls, so the per-copy one is the count above 1.
    // `stagedRemoval`: the user's own `git rm --cached` of the copy instead of a tracked one; the edit of the rule file keeps it theirs.
    const perCopyProbes = (t, ruleText, userEdit, stagedRemoval = false) => {
      const tmpDir = trackedProject(t, ruleText);
      if (stagedRemoval) git(tmpDir, 'rm', '--cached', '-q', '--', '.planning/state.json');
      if (userEdit !== undefined) fs.writeFileSync(rulePathOf(tmpDir), userEdit); // an uncommitted edit keeps the copy tracked
      const calls = [];
      const timeouts = [];
      interceptGit(t, (args, opts) => { calls.push(args); timeouts.push(opts && opts.timeout); });
      const perBoundary = [];
      for (let boundary = 0; boundary < 2; boundary++) {
        const before = calls.length;
        publishStateContract(stubProjectContext(tmpDir));
        const spent = calls.slice(before);
        perBoundary.push([
          spent.filter((a) => a.includes('check-ignore') && a.includes('-v')).length,
          spent.some((a) => a.includes('show') && a.includes(':./.planning/.gitignore')),
          spent.some((a) => a.includes('diff') && a.includes('.planning/.gitignore')),
        ]);
      }
      assert.strictEqual(isTracked(tmpDir), !stagedRemoval, 'the copy stays as the user left it');
      // every per-copy git call is bounded by the probe timeout (the doc says "Each call is timeout-bounded")
      const bounded = calls.flatMap((a, i) => (a.some((x) => x.includes('.planning/.gitignore')) ? [timeouts[i]] : []));
      assert.ok(bounded.length >= 4 && bounded.every((ms) => ms > 0 && ms <= GIT_PROBE_TIMEOUT_MS), JSON.stringify(bounded));
      return perBoundary;
    };

    test('aCopyWhoseRuleFileHoldsNoLiteralLineSpendsAllThreePerCopyProbesAtEveryBoundary', (t) => {
      assert.deepStrictEqual(perCopyProbes(t, '# mine\n', '# mine\n# edited\n'), [[2, true, true], [2, true, true]]);
    });

    test('aCopyWhoseRuleFileHoldsOurLiteralLineSpendsOnlyTheShowAndTheDiff', (t) => {
      assert.deepStrictEqual(perCopyProbes(t, '/state.json\n', '/state.json\n# edited\n'), [[1, true, true], [1, true, true]]);
    });

    test('aCopyWhoseRemovalTheUserStagedSpendsTheSameProbesAtEveryBoundary', (t) => {
      assert.deepStrictEqual(perCopyProbes(t, '# mine\n', '# mine\n# edited\n', true), [[2, true, true], [2, true, true]]);
    });

    test('theMigrationsRemovalAndStagingCallsAreTimeoutBounded', (t) => {
      const tmpDir = trackedProject(t);
      const calls = [];
      interceptGit(t, (args, opts) => { calls.push({ args, timeout: opts && opts.timeout }); });
      publishStateContract(stubProjectContext(tmpDir));
      const migration = calls.filter(({ args }) => args.includes('rm') || args.includes('add'));
      assert.ok(migration.some(({ args }) => args.includes('rm')) && migration.some(({ args }) => args.includes('add')), 'control: both calls ran');
      assert.ok(migration.every(({ timeout }) => timeout > 0 && timeout <= GIT_PROBE_TIMEOUT_MS), JSON.stringify(migration));
    });

    test('siblingCopiesSpendOnlyTheProbesTheirCaseNeeds', (t) => {
      const tmpDir = createTempGitProject();
      t.after(() => cleanup(tmpDir));
      const wsDir = (name) => path.join(tmpDir, '.planning', 'workstreams', name);
      // control: a copy with a plain tracked rule file takes the show and the diff; a negation, an opted-out scope,
      // an over-cap rule file and an untracked rule file each take fewer
      const rules = { plain: '# mine\n', literal: '!/state.json\n', other: '!state.json\n', optedOut: '# mine\n', overCap: `${'#'.repeat(CONFIG_MAX_BYTES)}\n` };
      for (const [name, rule] of Object.entries(rules)) {
        fs.mkdirSync(wsDir(name), { recursive: true });
        fs.writeFileSync(path.join(wsDir(name), 'state.json'), '{}\n');
        fs.writeFileSync(path.join(wsDir(name), '.gitignore'), rule);
      }
      fs.mkdirSync(wsDir('untracked'), { recursive: true });
      fs.writeFileSync(path.join(wsDir('untracked'), 'state.json'), '{}\n');
      fs.writeFileSync(path.join(wsDir('optedOut'), 'config.json'), '{"commit_docs":false}\n');
      git(tmpDir, 'config', 'core.autocrlf', 'false');
      git(tmpDir, 'add', '-f', '-A');
      git(tmpDir, 'commit', '-q', '-m', 'seed');
      fs.writeFileSync(path.join(wsDir('untracked'), '.gitignore'), '# mine\n'); // never added: git show of it fails
      fs.appendFileSync(path.join(wsDir('plain'), '.gitignore'), '# edited\n'); // the user's edit keeps the control tracked
      const calls = [];
      interceptGit(t, (args, opts) => { calls.push({ args, cwd: opts && opts.cwd }); });
      publishStateContract(stubProjectContext(tmpDir));
      const spent = (name) => ({
        show: calls.some((c) => c.args.includes('show') && c.args.includes(`:./.planning/workstreams/${name}/.gitignore`)),
        diff: calls.some((c) => c.args.includes('diff') && c.args.includes(`.planning/workstreams/${name}/.gitignore`)),
        verdict: calls.filter((c) => c.args.includes('check-ignore') && c.args.includes('-v') && c.cwd === wsDir(name)).length,
      });
      assert.deepStrictEqual(spent('plain'), { show: true, diff: true, verdict: 1 });
      assert.deepStrictEqual(spent('literal'), { show: false, diff: false, verdict: 0 });
      assert.deepStrictEqual(spent('other'), { show: false, diff: false, verdict: 1 });
      assert.deepStrictEqual(spent('optedOut'), { show: false, diff: false, verdict: 0 });
      assert.deepStrictEqual(spent('overCap'), { show: false, diff: false, verdict: 0 });
      assert.deepStrictEqual(spent('untracked'), { show: true, diff: false, verdict: 1 });
      const names = ['literal', 'other', 'optedOut', 'overCap', 'untracked'];
      const kept = names.map((n) => `.planning/workstreams/${n}/state.json`);
      assert.deepStrictEqual(git(tmpDir, 'ls-files', '--', ...kept).split('\n').filter(Boolean).sort(), [...kept].sort());
    });

    for (const [label, delta, migrates] of [['limit-1', -1, true], ['limit', 0, true], ['limit+1', 1, false]]) {
      test(`aRuleFileOverTheConfigByteCapIsNeverRead:${label}`, (t) => {
        const body = `${'#'.repeat(CONFIG_MAX_BYTES + delta - 1)}\n`;
        const tmpDir = trackedProject(t, body);
        publishStateContract(stubProjectContext(tmpDir));
        assert.strictEqual(isTracked(tmpDir), !migrates);
        assert.strictEqual(ruleStaged(tmpDir), migrates ? '.planning/.gitignore' : '');
      });
    }

    test('aFailedIndexRemovalWritesNoRuleAndKeepsTheCopyTracked', (t) => {
      const tmpDir = trackedProject(t);
      // staged content that differs from both HEAD and the work tree: `git rm --cached` refuses it
      fs.writeFileSync(statePathOf(tmpDir), '{"staged":true}\n');
      git(tmpDir, 'add', '-f', '.planning/state.json');
      publishStateContract(stubProjectContext(tmpDir));
      assert.ok(isTracked(tmpDir), 'the copy stays tracked');
      assert.ok(!fs.existsSync(rulePathOf(tmpDir)), 'no rule file was written');
      // control: with the index back at HEAD the removal succeeds
      git(tmpDir, 'reset', '-q', '--', '.planning/state.json');
      publishStateContract(stubProjectContext(tmpDir));
      assert.ok(!isTracked(tmpDir));
      assert.strictEqual(ruleStaged(tmpDir), '.planning/.gitignore');
    });

    test('aRuleFileWithTheUsersOwnEditIsNotStaged', (t) => {
      const tmpDir = trackedProject(t, 'node_modules\n');
      fs.appendFileSync(rulePathOf(tmpDir), 'user-edit\n');
      publishStateContract(stubProjectContext(tmpDir));
      assert.ok(isTracked(tmpDir), 'the copy stays tracked');
      assert.strictEqual(fs.readFileSync(rulePathOf(tmpDir), 'utf8'), 'node_modules\nuser-edit\n', 'their edit is left as written');
      assert.deepStrictEqual(stagedPaths(tmpDir), [], 'nothing is staged');
      // control: once the edit is committed, only our line is staged
      git(tmpDir, 'add', '.planning/.gitignore');
      git(tmpDir, 'commit', '-q', '-m', 'user edit');
      publishStateContract(stubProjectContext(tmpDir));
      assert.ok(!isTracked(tmpDir));
      assert.strictEqual(git(tmpDir, 'diff', '--cached', '--numstat', '--', '.planning/.gitignore'), '1\t0\t.planning/.gitignore\n', 'only our one line is staged beside their edit');
    });

    test('aRuleFileWithTheUsersOwnEditIsNotStagedUnderADiffAttribute', (t) => {
      const tmpDir = trackedProject(t, 'node_modules\n');
      writeInfoAttributes(tmpDir, '.gitignore -diff\n');
      fs.appendFileSync(rulePathOf(tmpDir), 'user-edit\n');
      publishStateContract(stubProjectContext(tmpDir));
      assert.ok(isTracked(tmpDir), 'the copy stays tracked');
      assert.strictEqual(fs.readFileSync(rulePathOf(tmpDir), 'utf8'), 'node_modules\nuser-edit\n', 'their edit is left as written');
      assert.deepStrictEqual(stagedPaths(tmpDir), [], 'nothing is staged');
    });

    // A tracked rule file differs from the index by a blank line or by line endings: the user's edit, whatever its size.
    for (const [label, edit] of [
      ['aBlankLine', (text) => `${text}\n`],
      ['CrlfOverTheWholeFile', (text) => text.replace(/\n/g, '\r\n')],
    ]) {
      test(`aRuleFileEditedWith:${label}IsNotStaged`, (t) => {
        const tmpDir = trackedProject(t, 'node_modules\nscratch/\n');
        fs.writeFileSync(rulePathOf(tmpDir), edit(fs.readFileSync(rulePathOf(tmpDir), 'utf8')));
        publishStateContract(stubProjectContext(tmpDir));
        assert.ok(isTracked(tmpDir), 'the copy stays tracked');
        assert.deepStrictEqual(stagedPaths(tmpDir), [], 'nothing is staged');
        // control: once the edit is committed, the migration runs
        git(tmpDir, 'add', '.planning/.gitignore');
        git(tmpDir, 'commit', '-q', '-m', 'user edit');
        publishStateContract(stubProjectContext(tmpDir));
        assert.ok(!isTracked(tmpDir));
      });
    }

    // An untracked rule file is the user's unless it is what an interrupted migration wrote (the retry test below).
    for (const [label, body] of [['OnlyABlankLine', '\n'], ['ALineOfTheirOwn', 'scratch/\n']]) {
      test(`anUntrackedRuleFileWith:${label}IsNotStaged`, (t) => {
        const tmpDir = trackedProject(t);
        fs.writeFileSync(rulePathOf(tmpDir), body);
        publishStateContract(stubProjectContext(tmpDir));
        assert.ok(isTracked(tmpDir), 'the copy stays tracked');
        assert.strictEqual(fs.readFileSync(rulePathOf(tmpDir), 'utf8'), body, 'their file is left as written');
        assert.deepStrictEqual(stagedPaths(tmpDir), [], 'nothing is staged');
        // control: with no rule file the migration writes ours
        fs.unlinkSync(rulePathOf(tmpDir));
        publishStateContract(stubProjectContext(tmpDir));
        assert.ok(!isTracked(tmpDir));
        assert.strictEqual(ruleStaged(tmpDir), '.planning/.gitignore');
      });
    }

    // Parity of the two readers of the rule file's diff (the migration's gate and cmdCommit's carry): the next scoped
    // commit takes the rule file exactly when the migration staged it.
    for (const [label, ruleText, edit, migrates] of [
      ['pristine', 'scratch/\n', '', true],
      ['aCommittedTrailingBlankLine', 'scratch/\n\n', '', true],
      ['aFinalLineWithoutNewline', 'scratch', '', true],
      ['aBlankLineAdded', 'scratch/\n', '\n', false],
    ]) {
      test(`theCarryTakesTheRuleFileExactlyWhenTheMigrationStagedIt:${label}`, (t) => {
        const tmpDir = trackedProject(t, ruleText);
        fs.appendFileSync(rulePathOf(tmpDir), edit);
        fs.writeFileSync(path.join(planningDirOf(tmpDir), 'STATE.md'), 'x\n');
        publishStateContract(stubProjectContext(tmpDir));
        assert.strictEqual(ruleStaged(tmpDir) !== '', migrates);
        const committed = commitStateMd(tmpDir);
        assert.strictEqual(committed.includes('.planning/.gitignore'), migrates);
        assert.ok(committed.includes('.planning/STATE.md'));
      });
    }

    // The last line has no newline, so the migration's append shows as that line removed and added. A user's rewrite of
    // that same line, staged after the migration, is an edit: the carry must leave the rule file out (the control above,
    // aFinalLineWithoutNewline, is the same shape with identical text, and does carry it).
    test('aRewriteOfTheUnterminatedLastLineIsNotCarried', (t) => {
      const tmpDir = trackedProject(t, 'scratch');
      fs.writeFileSync(path.join(planningDirOf(tmpDir), 'STATE.md'), 'x\n');
      publishStateContract(stubProjectContext(tmpDir));
      fs.writeFileSync(rulePathOf(tmpDir), 'scratcx\n/state.json\n');
      git(tmpDir, 'add', '.planning/.gitignore');
      assert.deepStrictEqual(commitStateMd(tmpDir), ['.planning/STATE.md']);
    });

    // A diff git cannot answer is an edit we cannot rule out: the gate must refuse, not migrate over it.
    test('aRuleFileDiffThatFailsKeepsTheCopyTracked', (t) => {
      const tmpDir = trackedProject(t, 'scratch/\n');
      let failDiff = true;
      interceptGit(t, (args) => (failDiff && args.includes('--literal-pathspecs') && args.includes('diff')
        ? failedGit('fatal: bad object')
        : undefined));
      publishStateContract(stubProjectContext(tmpDir));
      assert.ok(isTracked(tmpDir), 'the copy stays tracked');
      assert.deepStrictEqual(stagedPaths(tmpDir), [], 'nothing is staged');
      // control: once git answers, the migration runs
      failDiff = false;
      publishStateContract(stubProjectContext(tmpDir));
      assert.ok(!isTracked(tmpDir));
    });

    // One index.lock fails both the `add` and the rollback `reset`: the removal stays staged and nothing is tracked, so the
    // retry must not depend on the tracked listing. A new rule file (untracked, only our line) and a tracked one both finish.
    for (const [label, ruleText] of [['aNewRuleFile', undefined], ['aTrackedRuleFile', 'scratch/\n']]) {
      test(`aFailedStagingAndAFailedRollbackAreFinishedByTheNextBoundary:${label}`, (t) => {
        const tmpDir = trackedProject(t, ruleText);
        let locked = true;
        interceptGit(t, (args) => (locked && args.includes('--literal-pathspecs') && (args.includes('add') || args.includes('reset'))
          ? failedGit('fatal: Unable to create index.lock')
          : undefined));
        publishStateContract(stubProjectContext(tmpDir));
        assert.deepStrictEqual(stagedPaths(tmpDir), ['.planning/state.json'], 'only the removal is staged');
        assert.notStrictEqual(git(tmpDir, 'status', '--porcelain', '--', '.planning/.gitignore'), '', 'the rule is written');
        locked = false;
        publishStateContract(stubProjectContext(tmpDir));
        assert.deepStrictEqual(stagedPaths(tmpDir), ['.planning/.gitignore', '.planning/state.json']);
      });
    }

    test('aUsersOwnStagedRemovalOfTheCopyIsLeftAlone', (t) => {
      const tmpDir = trackedProject(t);
      git(tmpDir, 'rm', '--cached', '-q', '--', '.planning/state.json');
      publishStateContract(stubProjectContext(tmpDir));
      assert.deepStrictEqual(stagedPaths(tmpDir), ['.planning/state.json']);
      assert.ok(!fs.existsSync(rulePathOf(tmpDir)), 'no rule file is written for their removal');
    });

    test('aFailedStagingRollsTheRemovalBackSoTheNextBoundaryRetries', (t) => {
      const tmpDir = trackedProject(t);
      let failAdd = true;
      interceptGit(t, (args) => {
        if (failAdd && args.includes('add') && args.includes('--literal-pathspecs')) {
          failAdd = false;
          return failedGit('fatal: Unable to create index.lock');
        }
        return undefined;
      });
      publishStateContract(stubProjectContext(tmpDir));
      assert.ok(isTracked(tmpDir), 'the removal was rolled back');
      assert.ok(!failAdd, 'the staging call was the one that failed');
      publishStateContract(stubProjectContext(tmpDir));
      assert.ok(!isTracked(tmpDir), 'the retry migrates');
      assert.strictEqual(ruleStaged(tmpDir), '.planning/.gitignore');
    });
  });
});

