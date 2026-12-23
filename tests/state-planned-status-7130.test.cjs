'use strict';

// #7130: a phase that is only planned was recorded as `status: executing` before any of its plans had started.

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');
const { STATUS_EXACT_TOKENS, STATUS_ANCHORED_PATTERNS, normalizeStateStatus } = require('../gsd-core/bin/lib/state-document.cjs');
const { STATUS_LIFECYCLE_ENUM } = require('../gsd-core/bin/lib/state-md-schema.cjs');
const { parseStateMd, formatGsdState, formatGsdStateCompact } = require('../hooks/gsd-statusline.js');

const ROADMAP = '# Roadmap\n\n## v1 Demo\n\n### Phase 1: Alpha\n**Goal:** a\n**Plans:** 1 plan\n\n### Phase 2: Beta\n**Goal:** b\n**Plans:** 3 plans\n';
const stateDoc = (status, bodyStatus) => `---\nmilestone: v1\nstatus: ${status}\n---\n\n# Project State\n\n## Current Position\n\nPhase: 2 (Beta) — PLANNING\nPlan: Not started\nStatus: ${bodyStatus}\nLast activity: 2026-12-01\n`;

describe('#7130 a planned phase is not reported as executing', () => {
  let dir;
  const planning = (...parts) => path.join(dir, '.planning', ...parts);
  const write = (rel, text) => fs.writeFileSync(planning(rel), text);
  const state = () => fs.readFileSync(planning('STATE.md'), 'utf8');
  const field = (key) => new RegExp(`^\\s*${key}:\\s*(.*)$`, 'm').exec(state().split('\n---')[0])?.[1];
  const run = (...args) => {
    const r = runGsdTools(['query', ...args], dir);
    assert.ok(r.success, r.error);
    return r.output;
  };
  const beginPhase = (n, name, plans) => run('state.begin-phase', '--phase', n, '--name', name, '--plans', plans);
  const planBeta = () => run('state.planned-phase', '--phase', '2', '--name', 'Beta', '--plans', '3');

  beforeEach(() => {
    dir = createTempProject();
    for (const phase of ['01-alpha', '02-beta']) fs.mkdirSync(planning('phases', phase), { recursive: true });
    write('ROADMAP.md', ROADMAP);
    write('STATE.md', stateDoc('planning', 'Ready to plan'));
    for (const i of [1, 2, 3]) write(`phases/02-beta/02-0${i}-PLAN.md`, `---\nphase: 02-beta\nplan: 0${i}\nwave: 1\n---\n`);
  });

  afterEach(() => cleanup(dir));

  test('state planned-phase leaves a planning project not executing, with no plan completed', () => {
    planBeta();
    assert.notStrictEqual(field('status'), 'executing');
    assert.strictEqual(field('completed_plans'), '0');
  });

  test('begin-phase after planned-phase reads executing', () => {
    planBeta();
    beginPhase('2', 'Beta', '3');
    assert.strictEqual(field('status'), 'executing');
  });

  test('a phase that is actually executing still normalizes to executing', () => {
    for (const status of ['EXECUTING', 'In progress']) {
      assert.strictEqual(normalizeStateStatus(status, null), 'executing', status);
    }
  });

  test('the token table and the declared enum name the same set', () => {
    const produced = new Set([...Object.values(STATUS_EXACT_TOKENS), ...STATUS_ANCHORED_PATTERNS.map(([, token]) => token)]);
    assert.deepStrictEqual([...produced].sort(), [...STATUS_LIFECYCLE_ENUM].sort());
  });

  test('state json and the status line do not say executing after planned-phase', () => {
    planBeta();
    assert.notStrictEqual(JSON.parse(run('state.json')).status, 'executing');
    const content = state();
    const bodyOnly = content.replace(/^---\n[\s\S]*?\n---\n/, '');
    for (const parsed of [parseStateMd(content), parseStateMd(bodyOnly)]) {
      assert.ok(parsed.status, 'the status line still has a status to show');
      for (const text of [formatGsdState(parsed), formatGsdStateCompact(parsed)]) {
        assert.doesNotMatch(text, /executing/i);
      }
    }
  });

  test('another executing phase stays executing when a phase is planned (#6509)', () => {
    beginPhase('1', 'Alpha', '1');
    planBeta();
    assert.strictEqual(field('status'), 'executing');
    assert.match(state(), /^Also planned:/m);
  });

  test('a STATE.md written with the old token is corrected by the next sync', () => {
    write('STATE.md', stateDoc('executing', 'Ready to execute'));
    run('state.sync');
    assert.notStrictEqual(field('status'), 'executing');
  });

  test('phase complete into an already planned phase does not say executing', () => {
    planBeta();
    write('phases/01-alpha/01-01-PLAN.md', '---\nphase: 01-alpha\nplan: 01\nwave: 1\n---\n');
    write('phases/01-alpha/01-01-SUMMARY.md', '# Summary\n');
    write('phases/01-alpha/01-VERIFICATION.md', '---\nstatus: passed\n---\n');
    run('phase.complete', '1');
    assert.notStrictEqual(field('status'), 'executing');
  });
});
