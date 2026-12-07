'use strict';

/**
 * The W034 remedy (#5505) run by a real shell. A process file because the advised command, as bash
 * reads it, is the subject. The rule's own cases are in health-diagnostic-rules/config-validation.test.cjs.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');

const { createTempDir, createTempGitProject, cleanup, isolateGitConfigEnv } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { commitJsonFiles, gitOrThrow, isFsLegalName } = require('./helpers/git-fixture.cjs');
const { runHook, OUTCOME } = require('./helpers/process-seam.cjs');
const { HOOK_FANOUT_TIMEOUT_MS, QUICK_SPAWN_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { skipUnless, platformSkip } = require('./helpers/bash-probe.cjs');
const { RULES } = require('../gsd-core/bin/lib/health-diagnostic-rules/config-validation.cjs');
const { buildPlanningSnapshot } = require('../gsd-core/bin/lib/planning-snapshot.cjs');
const { SEVERITY, REMEDY_ACTION } = require('../gsd-core/bin/lib/health-diagnostic.cjs');
const { SCOPE } = require('../gsd-core/bin/lib/planning-scope.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
const { STATE_JSON_PATHSPECS, isStateJsonPublishPath } = require('../gsd-core/bin/lib/core-utils.cjs');

const ruleFor = (code) => RULES.find((r) => r.code === code);

describe('W034 remedy under a real bash (#5505)', () => {
  let restoreGitConfig;
  beforeEach(() => { restoreGitConfig = isolateGitConfigEnv(); });
  afterEach(() => restoreGitConfig());

  // Runs the advised command in the project and lists what git still tracks: the remedy is judged by what it
  // does, not by its wording. The command is the typed `remedy.args.untrack`, built from `remedy.args.paths`.
  function runAdvisedThenListTracked(cwd, diagnostic) {
    const command = diagnostic.remedy.args.untrack;
    const out = runHook('-s', [], { interpreter: 'bash', input: command, timeoutMs: HOOK_FANOUT_TIMEOUT_MS, cwd, env: isolatedEnv({ home: cwd }) });
    assert.equal(out.exitCode, 0, `the advised command runs: ${out.stderr}`);
    return gitOrThrow(['ls-files', '-z'], { cwd }).split('\0').filter(Boolean);
  }

  test('W034 fires naming every tracked publish path, with an idempotent git rm --cached remedy', { skip: skipUnless('bash') }, (t) => {
    const cwd = createTempGitProject('gsd-5505-w034-fire-');
    t.after(() => cleanup(cwd));
    commitJsonFiles(cwd, ['.planning/state.json', '.planning/workstreams/ws1/state.json']);

    const diagnostics = ruleFor('W034').check(buildPlanningSnapshot(resolveProjectContext(cwd)));
    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0].code, 'W034');
    assert.equal(diagnostics[0].severity, SEVERITY.WARNING);
    assert.equal(diagnostics[0].remedy.action, REMEDY_ACTION.ADVISE);
    assert.deepEqual(diagnostics[0].remedy.args.shown, ['.planning/state.json', '.planning/workstreams/ws1/state.json']);
    assert.equal(diagnostics[0].remedy.args.more, 0);
    const tracked = runAdvisedThenListTracked(cwd, diagnostics[0]);
    assert.ok(!tracked.some((rel) => rel.endsWith('state.json')), `the remedy untracked every copy: ${tracked}`);
    assert.ok(fs.existsSync(path.join(cwd, '.planning', 'state.json')), 'the file stays on disk');
    runAdvisedThenListTracked(cwd, diagnostics[0]); // idempotent: --ignore-unmatch makes a rerun succeed
  });

  test('W034 single-quotes a path the shell would split or expand, so the advised command pastes safely', { skip: skipUnless('bash') }, (t) => {
    const cwd = createTempGitProject('gsd-5505-w034-quote-');
    t.after(() => cleanup(cwd));
    commitJsonFiles(cwd, [".planning/my $proj's/state.json", ".planning/my $proj's/STATE.md"]);

    const [diagnostic] = ruleFor('W034').check(buildPlanningSnapshot(resolveProjectContext(cwd)));
    assert.deepEqual(runAdvisedThenListTracked(cwd, diagnostic), ['.planning/PROJECT.md', ".planning/my $proj's/STATE.md"], 'the path with a quote and a dollar sign was untracked, its sibling kept');
  });

  test('W034 escapes control characters in a tracked name: the listing is escaped and the advised command untracks it', { skip: (!isFsLegalName('\n') && platformSkip('Windows rejects a newline in a file name')) || skipUnless('bash') }, (t) => {
    const cwd = createTempGitProject('gsd-5505-w034-ctrl-');
    t.after(() => cleanup(cwd));
    commitJsonFiles(cwd, ['.planning/a\nb/state.json', '.planning/a\nb/STATE.md']);

    const [diagnostic] = ruleFor('W034').check(buildPlanningSnapshot(resolveProjectContext(cwd)));
    assert.equal(diagnostic.code, 'W034');
    assert.equal(diagnostic.severity, SEVERITY.WARNING);
    assert.equal(diagnostic.remedy.action, REMEDY_ACTION.ADVISE);
    assert.deepEqual(diagnostic.remedy.args.shown, ['.planning/a\\nb/state.json'], 'the newline reaches the listing escaped');
    assert.deepEqual(runAdvisedThenListTracked(cwd, diagnostic), ['.planning/PROJECT.md', '.planning/a\nb/STATE.md'], 'the advised command untracks the newline-named path');
  });

  // Property: the quoted remedy argument is read back by bash as exactly the tracked name
  // (U+0080-U+009F as the UTF-8 bytes git tracks, C0/DEL, quotes and backslashes included).
  test('W034 property: quoted remedy round-trips through bash', { skip: skipUnless('bash') }, (t) => {
    const home = createTempDir('gsd-5505-w034-prop-');
    t.after(() => cleanup(home));
    const bash = (script) => runHook('-s', [], { interpreter: 'bash', input: script, timeoutMs: QUICK_SPAWN_TIMEOUT_MS, env: isolatedEnv({ home }) });
    const alphabet = ['a', 'Z', '0', ' ', "'", '\\', '"', '$', '\n', '\t', '\x1b', '\x7f', '\u0080', '\u0085', '\u009f', '\x01', 'é', '-', '/', '`', String.fromCodePoint(0x202e), String.fromCodePoint(0x200d), String.fromCodePoint(0x2028)];
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...alphabet), { minLength: 1, maxLength: 8 }), (chars) => {
        const name = chars.join('');
        const [diagnostic] = ruleFor('W034').check({ stateJsonTracked: { value: [name], scope: SCOPE.COMPLETE, reason: 'ok' } });
        // A shell function stands in for git and prints the path argument bash parsed out of the advised command.
        // The script goes in on stdin: Windows re-quotes argv for a child process, which mangles a newline next to a backslash.
        const out = bash(`git() { shift 5; printf %s "$1"; }\n${diagnostic.remedy.args.untrack}`);
        return out.outcome === OUTCOME.EXITED && out.exitCode === 0 && out.stdout === name;
      }),
      { numRuns: 100, seed: 5505 },
    );
  });

  test('W034 remedy untracks exactly the tracked paths under bash', { skip: skipUnless('bash') }, (t) => {
    const cwd = createTempGitProject('gsd-5505-w034-bash-');
    t.after(() => cleanup(cwd));
    // '*' is a legal POSIX project name: unquoted-literal, its pathspec would also match the unrelated intel/state.json.
    // Names Windows rejects ('*', newline) run only where the filesystem accepts them.
    const rlo = String.fromCodePoint(0x202e);
    const projects = ['my proj', "it's", 'a\nb', 'plain', '*', 'back`tick', `rlo${rlo}name`].filter(isFsLegalName);
    const rels = projects.flatMap((name) => [`.planning/${name}/state.json`, `.planning/${name}/STATE.md`]);
    commitJsonFiles(cwd, [...rels, '.planning/intel/state.json']); // intel/ holds no project marker: not a publish path

    const [diagnostic] = ruleFor('W034').check(buildPlanningSnapshot(resolveProjectContext(cwd)));
    const tracked = runAdvisedThenListTracked(cwd, diagnostic);
    assert.deepEqual(tracked.filter((f) => f.endsWith('/state.json')), ['.planning/intel/state.json'], `still tracked: ${tracked}`);
    assert.deepEqual(tracked.filter((f) => f.endsWith('/STATE.md')).sort(), rels.filter((f) => f.endsWith('/STATE.md')).sort());
    for (const rel of rels) assert.ok(fs.existsSync(path.join(cwd, rel)), `${rel} stays on disk`);
  });
});

describe('W034 path grammar as real git reads it (#5505)', () => {
  let restoreGitConfig;
  beforeEach(() => { restoreGitConfig = isolateGitConfigEnv(); });
  afterEach(() => restoreGitConfig());

  // Property: over every `.planning/<segments>/state.json` shape, git lists a path through the owner's
  // STATE_JSON_PATHSPECS exactly when the owner's matcher accepts it (every possible project directory
  // holds a marker, so only the path shape decides); the pathspecs and the matcher are one grammar.
  test('W034 property: real git lists through STATE_JSON_PATHSPECS exactly what the matcher accepts', (t) => {
    const names = ['p', 'workstreams', 'w'];
    const shapes = [[]];
    for (let depth = 1; depth <= 3; depth++) {
      for (const prefix of shapes.filter((s) => s.length === depth - 1)) for (const n of names) shapes.push([...prefix, n]);
    }
    const candidates = shapes.map((s) => ['.planning', ...s, 'state.json'].join('/'));
    const cwd = createTempGitProject('gsd-5505-w034-grammar-');
    t.after(() => cleanup(cwd));
    fc.assert(
      fc.property(fc.subarray(candidates), (chosen) => {
        cleanup(path.join(cwd, '.planning'));
        for (const rel of chosen) {
          fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
          fs.writeFileSync(path.join(cwd, rel), '{}\n');
        }
        for (const n of names) {
          fs.mkdirSync(path.join(cwd, '.planning', n), { recursive: true });
          fs.writeFileSync(path.join(cwd, '.planning', n, 'config.json'), '{}\n');
        }
        gitOrThrow(['add', '-f', '--', '.planning'], { cwd });
        const listed = gitOrThrow(['ls-files', '-z', '--', ...STATE_JSON_PATHSPECS], { cwd }).split('\0').filter(Boolean).sort();
        gitOrThrow(['rm', '-rq', '--cached', '--', '.planning'], { cwd });
        // The matcher refuses GSD's own directories on purpose. Of those, `names` builds only `workstreams`, so only its path is left out.
        const reserved = '.planning/workstreams/state.json';
        return JSON.stringify(listed.filter((rel) => rel !== reserved)) === JSON.stringify(chosen.filter((rel) => rel !== reserved && isStateJsonPublishPath(resolveProjectContext(cwd), rel)).sort());
      }),
      { numRuns: 25, seed: 5505 },
    );
  });
});
