'use strict';

// #5482: the tests of tests/gate-predicate-evaluator.test.cjs that start a real shell, kept apart from the unit file.
// The placeholder rows are shared through tests/helpers/gate-placeholder-rows.cjs.

const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { buildPredicateDeps } = require('../gsd-core/bin/lib/gate-predicate.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { oracleLines, runShellText } = require('./helpers/oracle-shell.cjs');
const { evaluatePredicate, INTERPOLATION_VAR_NAMES } = require('../gsd-core/bin/lib/gate-predicate-evaluator.cjs');
const { spell, ALLOWED, PAIRS, CONSERVATIVE } = require('./helpers/gate-placeholder-rows.cjs');

// One directory for the whole file, removed once; each test makes its own subdirectory (a unique `name`) to run its gate in.
const sandbox = createTempDir();
after(() => cleanup(sandbox));
const subdir = (name) => {
  const dir = path.join(sandbox, name);
  fs.mkdirSync(dir);
  return dir;
};
const fakeShell = { runBoundedShell: () => ({ exitCode: 0, stdout: '', stderr: '', signal: null, timedOut: false }) };
const ctx = { cwd: '/proj', phaseNumber: '01', phaseDir: '/a b', phaseReqIds: 'R-1' };
const run = (command) => evaluatePredicate({ kind: 'command-exit-zero', command }, ctx, fakeShell);
const REFUSAL = { reason: 'unprovable-placeholder' };

describe('the placeholder check against the real shell', () => {
  // A `words` row reaches the shell as a probe that prints each word: the docs spelling with a printing body.
  const SPLITS = {
    [PAIRS[0].refused]: { name: 'GSD_PHASE_REQ_IDS', value: 'R-1 R-2', probe: String.raw`for id in $GSD_PHASE_REQ_IDS; do echo "[$id]"; done`, pieces: ['[R-1]', '[R-2]', ''] },
    [PAIRS[1].refused]: { name: 'GSD_PHASE_DIR', value: 'a b', probe: String.raw`sh -c 'printf "%s\n" $GSD_PHASE_DIR'`, rewriteProbe: String.raw`sh -c 'printf "%s\n" "$GSD_PHASE_DIR"'`, pieces: ['a', 'b', ''] },
    [PAIRS[5].refused]: { name: 'GSD_PHASE_DIR', value: 'a b', probe: String.raw`echo "${'$'}{GSD_PHASE_DIR}" | xargs printf '%s\n'`, rewriteProbe: String.raw`printf '%s\0' "${'$'}{GSD_PHASE_DIR}" | xargs -0 printf '%s\n'`, pieces: ['a', 'b', ''] },
  };
  test('the real shell splits the hostile value in each docs spelling that reads it as words, and in none of the rewrites', () => {
    for (const { refused } of PAIRS.filter((pair) => pair.hazard === 'words')) {
      assert.ok(SPLITS[refused], `a real-shell probe for ${refused}`);
      const { name, value, probe, rewriteProbe, pieces } = SPLITS[refused];
      const env = isolatedEnv({ home: os.tmpdir(), override: { [name]: value } });
      assert.throws(() => run(probe), REFUSAL, probe);
      assert.deepEqual(oracleLines(probe, { interpreter: 'sh', env }), pieces, probe);
      if (rewriteProbe) {
        assert.doesNotThrow(() => run(rewriteProbe), rewriteProbe);
        assert.deepEqual(oracleLines(rewriteProbe, { interpreter: 'sh', env }), [value, ''], rewriteProbe);
      }
    }
  });
  describe('a docs spelling that the shell parses again', () => {
    test('the real shell runs the hostile value as a command in each, and in none of the rewrites', () => {
      const dir = subdir('docs-spelling');
      const env = isolatedEnv({ home: dir, override: { GSD_PHASE_DIR: 'x$(touch PWNED)' } });
      const ran = (command) => {
        runShellText(command, { interpreter: 'sh', env, cwd: dir });
        const created = fs.existsSync(path.join(dir, 'PWNED'));
        cleanup(path.join(dir, 'PWNED'));
        return created;
      };
      for (const { refused, rewrite } of PAIRS.filter((pair) => pair.hazard === 'code')) {
        assert.equal(ran(refused), true, `positive control: the shell runs the value in ${refused}`);
        assert.equal(ran(rewrite), false, rewrite);
      }
    });
  });
  describe('a conservative refusal is documented with its rewrite', () => {
    // The phase directory is `a b` in three states. The exit status of a spelling depends on the state, so equal
    // statuses for the refused text and its rewrite show that the shell reads both the same way.
    const STATES = [
      (phaseDir) => fs.mkdirSync(phaseDir),
      (phaseDir) => { fs.mkdirSync(phaseDir); fs.writeFileSync(path.join(phaseDir, 'f'), ''); },
      () => {},
    ];
    test('the evaluator refuses each, a real shell runs it with the status of its rewrite', () => {
      const dir = subdir('conservative');
      const env = isolatedEnv({ home: dir, override: { GSD_PHASE_DIR: 'a b' } });
      const status = (command, state) => {
        cleanup(path.join(dir, 'a b'));
        state(path.join(dir, 'a b'));
        return runShellText(command, { interpreter: 'sh', env, cwd: dir }).exitCode;
      };
      for (const { refused, rewrite } of CONSERVATIVE) {
        assert.throws(() => run(refused), REFUSAL, refused);
        const statuses = STATES.map((state) => status(refused, state));
        assert.deepEqual(statuses, STATES.map((state) => status(rewrite, state)), refused);
        assert.ok(new Set(statuses).size > 1, `positive control: the status of ${refused} depends on the directory`);
      }
    });
  });
  test('the real shell expands every allowed row: it prints what the same row prints with the value written out', () => {
    const VALUES = { GSD_PHASE_NUMBER: 'SENT-NUM', GSD_PHASE_DIR: 'SENT-DIR', GSD_PHASE_REQ_IDS: 'SENT-REQ' };
    const env = isolatedEnv({ home: os.tmpdir(), override: VALUES });
    for (const name of INTERPOLATION_VAR_NAMES) {
      for (const template of ALLOWED) {
        const written = spell(template, name).replaceAll(`\${${name}}`, VALUES[name]).replaceAll(`$${name}`, VALUES[name]);
        const expected = oracleLines(written, { interpreter: 'sh', env });
        assert.notDeepEqual(expected, [''], `${JSON.stringify(template)} prints something`);
        assert.deepEqual(oracleLines(spell(template, name), { interpreter: 'sh', env }), expected, JSON.stringify(template));
      }
    }
  });
});

describe('a gate run by the real shell', () => {
  test('a double-quoted gate sees the phase values, even with shell syntax in them', () => {
    const dir = subdir('gate-run');
    const phaseDir = '/tmp/x $(touch PWNED) `id` y';
    const realRun = (command) => evaluatePredicate({ kind: 'command-exit-zero', command }, { cwd: dir, phaseNumber: '07', phaseDir, phaseReqIds: 'R-1' }, buildPredicateDeps());
    assert.equal(realRun(`test "\${GSD_PHASE_NUMBER}" = 07 && test "\${GSD_PHASE_DIR}" = '${phaseDir}'`).block, false);
    assert.equal(realRun('test "${GSD_PHASE_NUMBER}" = 08').block, true);
    // Negative proof: the `$(touch PWNED)` in the value ran as no command in the gate's working directory.
    assert.equal(fs.existsSync(path.join(dir, 'PWNED')), false);
  });
});

// One row per consumer that parses its argument as shell again. `@` is the placeholder. The refused spelling pastes
// the value into that text; the supported one hands it over as a later argument or a variable.
describe('a consumer that re-parses its argument never runs the phase directory name', () => {
  const PAYLOAD_DIR = 'x$(touch PWNED)';
  const CONSUMERS = [
    ['eval', 'eval "test -e \\"@/BLOCKER\\""', 'd="@"; eval \'test -n "$d"\''],
    ['sh -c', 'sh -c "test -e @/BLOCKER"', 'sh -c \'test -n "$1"\' sh "@"'],
    ['bash -c', 'bash -c "test -e @/BLOCKER"', 'bash -c \'test -n "$1"\' bash "@"'],
    ['bash -eo pipefail -c', 'bash -eo pipefail -c "test -e @/BLOCKER"', 'bash -eo pipefail -c \'test -n "$1"\' bash "@"'],
    ['bash -c -eo pipefail', 'bash -c -eo pipefail "test -e @/BLOCKER"', 'bash -c -eo pipefail \'test -n "$1"\' bash "@"'],
    // An EXIT trap's status never changes the shell's, so the supported trap bodies write TRAPPED when they read the value.
    ['trap', 'trap "test -e @/BLOCKER" EXIT', 'd="@"; trap \'test -n "$d" && touch TRAPPED\' EXIT'],
    ['xargs sh -c', 'echo x | xargs sh -c "test -e @/BLOCKER"', 'printf "x\\0" | xargs -0 sh -c \'test -n "$1"\' sh "@"'],
    ['find -exec sh -c', 'find . -prune -exec sh -c "test -e @/BLOCKER" \\;', 'find . -prune -exec sh -c \'test -n "$1"\' sh "@" \\;'],
  ];
  const spell = (template) => template.replaceAll('@', '${GSD_PHASE_DIR}');
  const marker = (dir) => fs.existsSync(path.join(dir, 'PWNED'));
  const realRunIn = (cwd) => (command, phaseDir = PAYLOAD_DIR) => evaluatePredicate({ kind: 'command-exit-zero', command }, { cwd, phaseNumber: '01', phaseDir, phaseReqIds: 'R-1' }, buildPredicateDeps());

  test('the variable read from the environment in single-quoted text is data for each consumer, and the real shell finds it set', () => {
    const guarded = subdir('single-quoted');
    const realRun = realRunIn(guarded);
    for (const template of ['eval \'test -n "@"\'', 'sh -c \'test -n "@"\'', 'bash -c \'test -n "@"\'']) {
      assert.equal(realRun(spell(template)).block, false, template);
      assert.equal(marker(guarded), false, template);
    }
    assert.equal(realRun(spell('sh -c \'test -z "@"\'')).block, true, 'the inner shell reads the value from its environment');
  });

  test('trap: the trap body reads the value from the environment (an unset variable writes no TRAPPED)', () => {
    const guarded = subdir('trap-body');
    const run = (phaseDir) => realRunIn(guarded)(spell('trap \'test -n "@" && touch TRAPPED\' EXIT'), phaseDir);
    assert.equal(run('').block, false);
    assert.equal(fs.existsSync(path.join(guarded, 'TRAPPED')), false, 'with an empty value the body writes nothing');
    assert.equal(run(PAYLOAD_DIR).block, false);
    assert.equal(fs.existsSync(path.join(guarded, 'TRAPPED')), true);
    assert.equal(marker(guarded), false);
  });

  for (const [consumer, refused, supported] of CONSUMERS) {
    test(`${consumer}: the real shell runs the payload from the refused spelling, the evaluator refuses it and creates nothing`, () => {
      const slug = consumer.replaceAll(' ', '_');
      const control = subdir(`${slug}-control`);
      const guarded = subdir(`${slug}-guarded`);
      const env = isolatedEnv({ home: control, override: { GSD_PHASE_DIR: PAYLOAD_DIR } });
      runShellText(spell(refused), { interpreter: 'sh', env, cwd: control });
      assert.equal(marker(control), true, 'positive control: this spelling executes the directory name');

      const realRun = realRunIn(guarded);
      assert.throws(() => run(spell(refused)), REFUSAL);
      assert.equal(marker(guarded), false);
      assert.equal(realRun(spell(supported)).block, false, 'the supported spelling runs and passes');
      assert.equal(fs.existsSync(path.join(guarded, 'TRAPPED')), consumer === 'trap', 'only the trap row writes TRAPPED, and only when it read the value');
      assert.equal(marker(guarded), false);
    });
  }
});
