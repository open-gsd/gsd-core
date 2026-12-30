'use strict';

/**
 * #7971: a step can name only a command that its own capability declares.
 * `ref.command` has the shape that gsd-core/references/loop-hook-dispatch.md names, and its first
 * word is a `commands[].family` of the capability.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { validateCapability } = require('../gsd-core/bin/lib/capability-validator.cjs');

const FAMILY = { family: 'demo', module: 'demo.cjs', router: 'route' };

// `extra` sets the `commands` key; an empty object leaves the manifest with no such key.
function capability(command, extra = { commands: [FAMILY] }) {
  return {
    id: 'demo',
    role: 'feature',
    version: '1.0.0',
    title: 'demo',
    description: 'test capability',
    tier: 'standard',
    requires: [],
    runtimeCompat: { supported: ['*'], unsupported: [] },
    skills: [],
    agents: [],
    hooks: [],
    config: {},
    steps: [{ point: 'plan:pre', ref: { command }, produces: [], consumes: [], onError: 'skip' }],
    contributions: [],
    gates: [],
    ...extra,
  };
}

const refErrors = (cap) => validateCapability(cap, 'demo').filter((e) => e.includes('ref.command'));

describe('steps[].ref.command (#7971)', () => {
  test('a command of an own family is valid', () => {
    for (const command of ['demo', 'demo check', 'demo api-surface again']) {
      assert.deepEqual(validateCapability(capability(command), 'demo'), [], command);
    }
  });

  test('a command of another family is not valid', () => {
    assert.deepEqual(refErrors(capability('other check')), [
      'steps[0].ref.command "other check" is not declared in this capability\'s commands: [demo]',
    ]);
    assert.equal(refErrors(capability('demo-more check')).length, 1);
  });

  test('a capability with no commands declares no family', () => {
    assert.equal(Object.hasOwn(capability('demo check', {}), 'commands'), false);
    for (const extra of [{}, { commands: [] }]) {
      assert.deepEqual(refErrors(capability('demo check', extra)), [
        'steps[0].ref.command "demo check" is not declared in this capability\'s commands: []',
      ]);
    }
  });

  test('a commands value that is not an array gives only the commands error', () => {
    const errors = validateCapability(capability('other check', { commands: {} }), 'demo');
    assert.deepEqual(errors, ['commands must be an array of {family, module, router} objects']);
  });

  test('a command of the wrong shape is not valid', () => {
    for (const command of ['', ' demo', 'demo ', 'demo  check', 'Demo', 'demo;x', 'demo --flag', 'demo\nx', 'demo $X']) {
      const errors = refErrors(capability(command));
      assert.equal(errors.length, 1, JSON.stringify(command));
      assert.ok(errors[0].startsWith('steps[0].ref.command ' + JSON.stringify(command) + ' must match '), errors[0]);
    }
  });
});

describe('first-party manifests (#7971)', () => {
  test('each first-party capability manifest validates', () => {
    const root = path.join(__dirname, '..', 'capabilities');
    const ids = fs.readdirSync(root).filter((id) => fs.existsSync(path.join(root, id, 'capability.json')));
    assert.ok(ids.length > 0);
    for (const id of ids) {
      const cap = JSON.parse(fs.readFileSync(path.join(root, id, 'capability.json'), 'utf8'));
      assert.deepEqual(validateCapability(cap, id), [], id);
    }
  });
});
