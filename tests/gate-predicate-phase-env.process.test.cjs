'use strict';

/**
 * Parity test for the gate shell boundary (#5482): `evaluateCheckPredicate` hands ${GSD_GATE_PHASE_DIR},
 * ${GSD_GATE_PHASE_NUMBER} and ${GSD_GATE_PHASE_REQ_IDS} to the real `sh -c` as environment values. A value that holds
 * shell syntax is data, whatever the gate's caller (ship.md step 6, `milestone complete`) derived it from.
 * The owner is `evaluateCommandExitZero`; a caller keeps no guard of its own.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { evaluateCheckPredicate } = require('../gsd-core/bin/lib/gate-predicate.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
const { createTempProject, cleanup } = require('./helpers.cjs');

const predicateArgs = (command, phaseDir, phaseNumber = '01', phaseReqIds = '') => [
  '--predicate', JSON.stringify({ kind: 'command-exit-zero', command }),
  '--phase-dir', phaseDir,
  '--phase-number', phaseNumber,
  '--phase-req-ids', phaseReqIds,
];

describe('command-exit-zero placeholders reach sh as data (#5482)', () => {
  let root;
  before(() => { root = createTempProject(); });
  after(() => cleanup(root));

  const evaluate = (command, phaseDir, phaseNumber, phaseReqIds) =>
    evaluateCheckPredicate({ ctx: resolveProjectContext(root), args: predicateArgs(command, phaseDir, phaseNumber, phaseReqIds) });

  test('a phase directory reached through a symlinked ancestor holding $(...) runs no command', (t) => {
    const hostile = path.join(root, 'ph$(touch PWNED)');
    fs.mkdirSync(path.join(hostile, '01-x'), { recursive: true });
    const phases = path.join(root, '.planning', 'phases');
    fs.renameSync(phases, `${phases}.real`);
    t.after(() => {
      cleanup(phases);
      fs.renameSync(`${phases}.real`, phases);
    });
    fs.symlinkSync(hostile, phases, 'junction');
    const result = evaluate('test -d "${GSD_GATE_PHASE_DIR}"', path.join(phases, '01-x'));
    assert.equal(result.block, false, JSON.stringify(result));
    assert.equal(fs.existsSync(path.join(root, 'PWNED')), false);
  });

  test('a phase directory name that splits into find arguments stays one word when quoted', () => {
    const name = '01-x . -exec touch PWNED3 {} +';
    const dir = path.join(root, '.planning', 'phases', name);
    fs.mkdirSync(dir, { recursive: true });
    const result = evaluate('find "${GSD_GATE_PHASE_DIR}" -maxdepth 0 -type d', dir);
    assert.equal(result.block, false, JSON.stringify(result));
    assert.equal(fs.existsSync(path.join(root, 'PWNED3')), false);
  });

  test('a hostile directory name is the exact value the gate reads', () => {
    const dir = path.join(root, '.planning', 'phases', '01-$(touch PWNED) `id` ; # \'s\'');
    fs.mkdirSync(dir, { recursive: true });
    const result = evaluate('touch "${GSD_GATE_PHASE_DIR}/ok"', dir);
    assert.equal(result.block, false, JSON.stringify(result));
    assert.equal(fs.existsSync(path.join(dir, 'ok')), true);
    assert.equal(fs.existsSync(path.join(root, 'PWNED')), false);
  });

  test('a hostile phase number or requirement list is the exact value the gate reads', () => {
    const dir = path.join(root, '.planning', 'phases', '01-x');
    fs.mkdirSync(dir, { recursive: true });
    const hostile = '1 $(touch PWNED) `id` ; # \'s\' "q"';
    assert.equal(evaluate('printf %s "${GSD_GATE_PHASE_NUMBER}" > "${GSD_GATE_PHASE_DIR}/number"', dir, hostile).block, false);
    assert.equal(fs.readFileSync(path.join(dir, 'number'), 'utf-8'), hostile);
    assert.equal(evaluate('printf %s "${GSD_GATE_PHASE_REQ_IDS}" > "${GSD_GATE_PHASE_DIR}/reqs"', dir, '01', hostile).block, false);
    assert.equal(fs.readFileSync(path.join(dir, 'reqs'), 'utf-8'), hostile);
    assert.equal(fs.existsSync(path.join(root, 'PWNED')), false);
  });

  test('a single-quoted placeholder fails closed, whatever its value, instead of testing literal text', () => {
    const dir = path.join(root, '.planning', 'phases', '01 x');
    fs.mkdirSync(dir, { recursive: true });
    const quoted = evaluate("test ! -f '${GSD_GATE_PHASE_DIR}/OPEN_WORK'", dir);
    assert.equal(quoted.failure?.code, 'usage', JSON.stringify(quoted));
    const ordinary = path.join(root, '.planning', 'phases', '02-y');
    fs.mkdirSync(ordinary, { recursive: true });
    assert.equal(evaluate("test '${GSD_GATE_PHASE_NUMBER}' = 02", ordinary, '02').failure?.code, 'usage');
    assert.equal(evaluate('test ! -f "${GSD_GATE_PHASE_DIR}/OPEN_WORK"', dir).block, false);
    // An apostrophe anywhere in a text that holds a placeholder refuses the text: no quote is read.
    assert.equal(evaluate(`echo "it's"; test ! -f "\${GSD_GATE_PHASE_DIR}/OPEN_WORK"`, dir).failure?.code, 'usage');
  });

  test('an unset placeholder expands to the empty string', () => {
    const args = ['--predicate', JSON.stringify({ kind: 'command-exit-zero', command: 'test -z "${GSD_GATE_PHASE_DIR}${GSD_GATE_PHASE_NUMBER}${GSD_GATE_PHASE_REQ_IDS}"' })];
    const result = evaluateCheckPredicate({ ctx: resolveProjectContext(root), args });
    assert.equal(result.block, false, JSON.stringify(result));
  });
});
