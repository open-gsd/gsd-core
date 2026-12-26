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
const { evaluatePredicate, PHASE_ENV_NAMES, PHASE_REFUSAL_REASON } = require('../gsd-core/bin/lib/gate-predicate-evaluator.cjs');
const { spell, ALLOWED, PAIRS } = require('./helpers/gate-placeholder-rows.cjs');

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
const REFUSAL = { reason: PHASE_REFUSAL_REASON.UNPROVABLE_PLACEHOLDER };

describe('the placeholder check against the real shell', () => {
  // A `words` row reaches the shell as a probe that prints each word: the docs spelling with a printing body.
  const SPLITS = {
    [PAIRS[0].refused]: { name: 'GSD_GATE_PHASE_REQ_IDS', value: 'R-1 R-2', probe: String.raw`for id in $GSD_GATE_PHASE_REQ_IDS; do echo "[$id]"; done`, rewriteProbe: 'echo "${GSD_GATE_PHASE_REQ_IDS}"', pieces: ['[R-1]', '[R-2]', ''] },
    [PAIRS[1].refused]: { name: 'GSD_GATE_PHASE_DIR', value: 'a b', probe: String.raw`sh -c 'printf "%s\n" $GSD_GATE_PHASE_DIR'`, rewriteProbe: 'echo "${GSD_GATE_PHASE_DIR}"', pieces: ['a', 'b', ''] },
    [PAIRS[5].refused]: { name: 'GSD_GATE_PHASE_DIR', value: 'a b', probe: String.raw`echo "${'$'}{GSD_GATE_PHASE_DIR}" | xargs printf '%s\n'`, rewriteProbe: 'echo "${GSD_GATE_PHASE_DIR}"', pieces: ['a', 'b', ''] },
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
      const env = isolatedEnv({ home: dir, override: { GSD_GATE_PHASE_DIR: 'x$(touch PWNED)' } });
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
  test('the real shell expands every allowed row: it prints what the same row prints with the value written out', () => {
    const VALUES = { GSD_GATE_PHASE_NUMBER: 'SENT-NUM', GSD_GATE_PHASE_DIR: 'SENT-DIR', GSD_GATE_PHASE_REQ_IDS: 'SENT-REQ' };
    const env = isolatedEnv({ home: os.tmpdir(), override: VALUES });
    for (const name of PHASE_ENV_NAMES) {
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
    fs.writeFileSync(path.join(dir, 'check.sh'), `test "$1" = '${phaseDir}'\n`);
    assert.equal(realRun('test "${GSD_GATE_PHASE_NUMBER}" = 07 && sh check.sh "${GSD_GATE_PHASE_DIR}"').block, false);
    assert.equal(realRun('test "${GSD_GATE_PHASE_NUMBER}" = 08').block, true);
    // Negative proof: the `$(touch PWNED)` in the value ran as no command in the gate's working directory.
    assert.equal(fs.existsSync(path.join(dir, 'PWNED')), false);
  });
});

// One row per consumer that parses its argument as shell again. `@` is the placeholder. The refused spelling pastes
// the value into that text; the supported one hands it to a script as an argument.
describe('a consumer that re-parses its argument never runs the phase directory name', () => {
  const PAYLOAD_DIR = 'x$(touch PWNED)';
  const SUPPORTED = 'sh check.sh "@"';
  const CONSUMERS = [
    ['eval', 'eval "test -e \\"@/BLOCKER\\""'],
    ['sh -c', 'sh -c "test -e @/BLOCKER"'],
    ['bash -c', 'bash -c "test -e @/BLOCKER"'],
    ['trap', 'trap "test -e @/BLOCKER" EXIT'],
    // `xargs -I{}` pastes each input line into the script text.
    ['xargs sh -c', 'echo "@" | xargs -I{} sh -c "test -e {}/BLOCKER"'],
    ['find -exec sh -c', 'find . -maxdepth 0 -exec sh -c "test -e @/BLOCKER" \\;'],
  ];
  const spell = (template) => template.replaceAll('@', '${GSD_GATE_PHASE_DIR}');
  const marker = (dir) => fs.existsSync(path.join(dir, 'PWNED'));
  const realRunIn = (cwd) => (command, phaseDir = PAYLOAD_DIR) => evaluatePredicate({ kind: 'command-exit-zero', command }, { cwd, phaseNumber: '01', phaseDir, phaseReqIds: 'R-1' }, buildPredicateDeps());

  for (const [consumer, refused] of CONSUMERS) {
    test(`${consumer}: the real shell runs the payload from the refused spelling, the evaluator refuses it and creates nothing`, () => {
      const slug = consumer.replaceAll(' ', '_');
      const control = subdir(`${slug}-control`);
      const guarded = subdir(`${slug}-guarded`);
      fs.writeFileSync(path.join(guarded, 'check.sh'), 'test -n "$1"\n');
      const env = isolatedEnv({ home: control, override: { GSD_GATE_PHASE_DIR: PAYLOAD_DIR } });
      runShellText(spell(refused), { interpreter: 'sh', env, cwd: control });
      assert.equal(marker(control), true, 'positive control: this spelling executes the directory name');

      assert.throws(() => realRunIn(guarded)(spell(refused)), REFUSAL);
      assert.equal(marker(guarded), false);
      assert.equal(realRunIn(guarded)(spell(SUPPORTED)).block, false, 'the supported spelling runs and passes');
      assert.equal(marker(guarded), false);
    });
  }
});
