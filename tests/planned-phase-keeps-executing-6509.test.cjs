'use strict';

// #6509: `state planned-phase` for a phase other than the one executing made the planned phase current while the
// Plan/Status lines still described the executing one. It now leaves the executing phase's record alone, records
// the planned phase in an `Also planned:` line, and says so in its response.

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

const STATE = (phaseLine = 'Phase: 2 (Beta) — EXECUTING', eol = '\n') => [
  '---',
  'gsd_state_version: "1.0"',
  'current_phase: "2"',
  'current_phase_name: Beta',
  'status: executing',
  'progress:',
  '  total_plans: 4',
  '---',
  '',
  '# Project State',
  '',
  '## Current Position',
  '',
  phaseLine,
  'Plan: 2 of 4 done (02-03 next)',
  'Status: Executing; next 02-03',
  'Total Plans in Phase: 4',
  '',
  '## Session',
  '',
  'Last session: x',
  '',
].join(eol);

describe('#6509 state planned-phase leaves a different executing phase alone', () => {
  let dir;
  const statePath = () => path.join(dir, '.planning', 'STATE.md');
  const write = (text) => fs.writeFileSync(statePath(), text);
  const read = () => fs.readFileSync(statePath(), 'utf8');
  const plan = (...args) => {
    const r = runGsdTools(['query', 'state.planned-phase', ...args], dir);
    assert.ok(r.success, r.error);
    return JSON.parse(r.output);
  };
  const frontmatter = () => read().split('---')[1];

  beforeEach(() => { dir = createTempProject('gsd-6509-'); });
  afterEach(() => cleanup(dir));

  test('[happy] the executing phase keeps its record and the planned phase is recorded and reported', () => {
    write(STATE());
    const result = plan('--phase', '3', '--name', 'Gamma', '--plans', '5');
    const state = read();
    assert.match(frontmatter(), /current_phase: "?2"?\n/);
    assert.match(frontmatter(), /current_phase_name: Beta\n/);
    assert.match(frontmatter(), /total_plans: 4\n/);
    assert.match(state, /^Phase: 2 \(Beta\) — EXECUTING$/m);
    assert.match(state, /^Plan: 2 of 4 done \(02-03 next\)$/m);
    assert.match(state, /^Status: Executing; next 02-03$/m);
    assert.match(state, /^Total Plans in Phase: 4$/m);
    assert.match(state, /^Also planned: Phase 3 \(Gamma\) — 5 plans$/m);
    assert.equal(result.current_phase_kept, '2');
    assert.deepEqual(result.updated, ['Also planned']);
  });

  test('[negative] with nothing executing the call behaves as before', () => {
    write(STATE('Phase: 2 (Beta) — READY TO EXECUTE'));
    const result = plan('--phase', '3', '--name', 'Gamma', '--plans', '5');
    const state = read();
    assert.match(state, /^Phase: 3 \(Gamma\) — READY TO EXECUTE$/m);
    assert.match(state, /^Total Plans in Phase: 5$/m);
    assert.ok(!/Also planned/.test(state));
    assert.ok(!('current_phase_kept' in result));
  });

  test('[boundary] planning the executing phase itself behaves as before, padded or not', () => {
    for (const spelled of ['2', '02']) {
      write(STATE());
      const result = plan('--phase', spelled, '--name', 'Beta', '--plans', '6');
      assert.ok(!('current_phase_kept' in result), spelled);
      assert.match(read(), /^Total Plans in Phase: 6$/m, spelled);
      assert.ok(!/Also planned/.test(read()), spelled);
    }
  });

  test('[negative] a position line with no executing marker is not an executing phase', () => {
    write(STATE('Phase: 2 (Beta)'));
    const result = plan('--phase', '3', '--name', 'Gamma', '--plans', '5');
    assert.ok(!('current_phase_kept' in result));
    assert.match(read(), /^Total Plans in Phase: 5$/m);
  });

  test('[independence] a second planned phase joins the line and re-planning one replaces its entry', () => {
    write(STATE());
    plan('--phase', '3', '--name', 'Gamma', '--plans', '5');
    plan('--phase', '4', '--name', 'Delta', '--plans', '2');
    plan('--phase', '3', '--name', 'Gamma', '--plans', '6');
    const lines = read().split('\n').filter((l) => l.startsWith('Also planned:'));
    assert.deepEqual(lines, ['Also planned: Phase 4 (Delta) — 2 plans; Phase 3 (Gamma) — 6 plans']);
  });

  test('[happy] without --name the curated name is untouched and the entry carries no name', () => {
    write(STATE());
    plan('--phase', '3', '--plans', '5');
    assert.match(frontmatter(), /current_phase_name: Beta\n/);
    assert.match(read(), /^Also planned: Phase 3 — 5 plans$/m);
  });

  test('[independence] a CRLF STATE.md gets the line with CRLF and keeps the executing fields', () => {
    write(STATE('Phase: 2 (Beta) — EXECUTING', '\r\n'));
    plan('--phase', '3', '--name', 'Gamma', '--plans', '5');
    const state = read();
    assert.match(state, /^Also planned: Phase 3 \(Gamma\) — 5 plans\r$/m);
    assert.match(state, /^Phase: 2 \(Beta\) — EXECUTING\r$/m);
    assert.ok(!/[^\r]\n/.test(state.slice(state.indexOf('## Current Position'))), 'no bare LF was introduced');
  });

  test('[boundary] a decimal executing phase differs from the integer phase planned', () => {
    write(STATE('Phase: 2.1 (Hotfix) — EXECUTING'));
    const result = plan('--phase', '2', '--name', 'Beta', '--plans', '3');
    assert.equal(result.current_phase_kept, '2.1');
    assert.match(read(), /^Also planned: Phase 2 \(Beta\) — 3 plans$/m);
  });
});
