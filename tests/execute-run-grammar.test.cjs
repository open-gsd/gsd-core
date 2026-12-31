'use strict';

// #7879 (#7603): the grammars of execute-phase and verify-work, the continue command and the typed run state.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');

const { parseArguments } = require('../gsd-core/bin/lib/run-context.cjs');
const { cleanup } = require('./helpers.cjs');
const { cli, ok, project, start, record, recordFile } = require('./helpers/execute-run.cjs');

const parse = (text) => parseArguments('execute-phase', text);
const values = (text) => {
  const result = parse(text);
  assert.equal(result.ok, true, `${text}: ${result.message}`);
  return result.value.values;
};

/** The words of a printed resume command, parsed by the grammar of the run. */
function reparse(command) {
  const at = command.indexOf(' ');
  return parseArguments('execute-phase', command.slice(at + 1));
}

const resume = (p, run, ...options) => String(ok(p.dir, ['run', 'resume-command', '--run', run, ...options]));

describe('#7879: the continue command', () => {
  test('#7603: --force-mvp-gate with its reason, --wave and --ws are in the command and parse back', (t) => {
    const p = project(t);
    fs.cpSync(p.planning, path.join(p.dir, 'ws-seed'), { recursive: true });
    fs.cpSync(path.join(p.dir, 'ws-seed'), path.join(p.planning, 'workstreams', 'a'), { recursive: true });
    const run = start(p.dir, '01 --force-mvp-gate "slow but accepted" --wave 2 --ws a').run;
    const command = resume(p, run);
    assert.match(command, /--force-mvp-gate "slow but accepted"/);
    const again = reparse(command);
    assert.equal(again.ok, true, again.message);
    assert.equal(again.value.ws, 'a');
    assert.equal(again.value.run, run);
    assert.equal(again.value.values.phase, '01');
    assert.equal(again.value.values.wave, '2');
    assert.equal(again.value.values.force_mvp_gate, 'slow but accepted');
  });

  test('--wave can be left out for the remaining waves and replaced for the next one; no flag without the run value', (t) => {
    const p = project(t);
    const run = start(p.dir, '01 --wave 1 --interactive --gaps-only --no-cross-ai').run;
    const rest = reparse(resume(p, run, '--without', '--wave')).value.values;
    assert.equal(rest.wave, undefined);
    assert.equal(rest.interactive, true);
    assert.equal(rest.gaps_only, true);
    assert.equal(rest.no_cross_ai, true);
    assert.equal(reparse(resume(p, run, '--without', '--wave', '--with', '--wave 2')).value.values.wave, '2');
    assert.doesNotMatch(resume(p, run), /--force-mvp-gate/);
    const refused = cli(p.dir, ['run', 'resume-command', '--run', run, '--without', '--nope']);
    assert.notEqual(refused.exitCode, 0, refused.stdout);
  });

  for (const [label, reason] of [['a double quote', 'say "no" twice'], ['$(…)', 'cost $(x)'], ['a backtick', 'run `x` first']]) {
    test(`a reason with ${label} is left out of the command, and --run carries it`, (t) => {
      const p = project(t);
      const run = start(p.dir, `01 --force-mvp-gate '${reason}'`).run;
      assert.equal(record(p.planning, run).values.force_mvp_gate, reason);
      const command = resume(p, run);
      assert.doesNotMatch(command, /--force-mvp-gate/);
      assert.ok(command.includes(`--run ${run}`), command);
    });
  }

  test('the suggestion after a blocked TDD gate carries --ws only in a workstream', (t) => {
    const p = project(t);
    const planning = path.join(p.planning, 'workstreams', 'a');
    fs.mkdirSync(path.join(planning, 'phases', '01-x'), { recursive: true });
    fs.copyFileSync(path.join(p.planning, 'ROADMAP.md'), path.join(planning, 'ROADMAP.md'));
    const suggest = (text) => resume(p, start(p.dir, text).run, '--with', '--force-mvp-gate "<reason>"');
    assert.match(suggest('01 --ws a'), /--ws a( |$)/);
    assert.doesNotMatch(suggest('01'), /--ws\b/);
    assert.match(suggest('01'), /--force-mvp-gate "<reason>"/);
  });

  test('after the record is removed, the command starts a new run with its flags and a notice', (t) => {
    const p = project(t);
    const run = start(p.dir, '01 --interactive').run;
    const command = resume(p, run);
    fs.unlinkSync(recordFile(p.planning, run));
    const again = start(p.dir, command.slice(command.indexOf(' ') + 1));
    assert.notEqual(again.run, run);
    assert.equal(again.values.interactive, true);
    assert.ok(again.notices.some((n) => n.includes(run)), JSON.stringify(again.notices));
  });

  test('property: the command of any run parses back to the same kept values', () => {
    const wave = fc.option(fc.integer({ min: 1, max: 99 }).map(String), { nil: null });
    const reason = fc.option(fc.stringMatching(/^[a-z][a-z .,:-]{0,30}[a-z]$/), { nil: null });
    const flags = fc.uniqueArray(fc.constantFrom('--gaps-only', '--interactive', '--tdd', '--cross-ai'), { maxLength: 4 });
    const p = project({ after: () => {} });
    try {
      fc.assert(fc.property(wave, reason, flags, (w, r, f) => {
        const text = ['01', ...f, ...(w === null ? [] : ['--wave', w]), ...(r === null ? [] : [`--force-mvp-gate "${r.replace(/ {2,}/g, ' ')}"`])].join(' ');
        const started = start(p.dir, text);
        const again = reparse(resume(p, started.run));
        assert.equal(again.ok, true, again.message);
        for (const [key, value] of Object.entries(started.values)) {
          if (value === false || value === null || key === 'auto' || key === 'no_transition') continue;
          assert.equal(again.value.values[key], value, `${text}: ${key}`);
        }
        ok(p.dir, ['run', 'end', '--run', started.run]);
      }), { numRuns: 8 });
    } finally {
      cleanup(p.dir);
    }
  });
});

describe('#7879: the execute-phase grammar', () => {
  test('flags before and after the phase; a flag name inside the quoted reason is text', () => {
    const got = values('--wave 2 --gaps-only 3 --interactive --force-mvp-gate "do not use --auto or --mvp"');
    assert.equal(got.phase, '3');
    assert.equal(got.wave, '2');
    assert.equal(got.gaps_only, true);
    assert.equal(got.interactive, true);
    assert.equal(got.force_mvp_gate, 'do not use --auto or --mvp');
    assert.ok(!got.auto, 'the reason must not switch --auto on');
  });

  test('--wave 1 is accepted; 0, -1, x, 1.5 and no value are refused', () => {
    assert.equal(values('3 --wave 1').wave, '1');
    for (const text of ['3 --wave', '3 --wave 0', '3 --wave -1', '3 --wave x', '3 --wave 1.5']) {
      const result = parse(text);
      assert.equal(result.ok, false, text);
      assert.match(result.message, /--wave/, text);
    }
  });

  test('no phase, --ws without a name, an unknown flag and --mvp are refused, and no record is left', (t) => {
    const p = project(t);
    for (const text of ['', '--gaps-only', '01 --ws', '01 --nope', '01 --mvp']) {
      const result = cli(p.dir, ['run', 'start', 'execute-phase', '--stdin'], { input: `${text}\n` });
      assert.notEqual(result.exitCode, 0, text);
    }
    assert.ok(!fs.existsSync(path.join(p.planning, 'runs'))
      || fs.readdirSync(path.join(p.planning, 'runs')).every((f) => !f.endsWith('.json')));
  });

  test('both cross-ai flags, and a reason that is missing, empty or starts with --, are refused by name', () => {
    for (const [text, name] of [
      ['3 --cross-ai --no-cross-ai', /--(no-)?cross-ai/],
      ['3 --force-mvp-gate', /--force-mvp-gate/],
      ['3 --force-mvp-gate ""', /--force-mvp-gate/],
      ['3 --force-mvp-gate "--auto"', /--force-mvp-gate/],
    ]) {
      const result = parse(text);
      assert.equal(result.ok, false, text);
      assert.match(result.message, name, text);
    }
  });

  test('a continuation drops the wave failures and keeps the dispatches', (t) => {
    const p = project(t);
    const run = start(p.dir, '01').run;
    ok(p.dir, ['run', 'dispatch', '--run', run, '--plan', '01-01']);
    ok(p.dir, ['run', 'wave', '--run', run, '--wave', '1', '--failure', 'test']);
    const again = start(p.dir, `01 --run ${run}`);
    assert.equal(again.resumed, true);
    assert.equal(ok(p.dir, ['run', 'wave', '--run', run, '--wave', '1']).failure_count, 0);
    assert.ok(record(p.planning, run).state.dispatches['01-01'].at);
  });

  // Every flag of the two grammars, from the design table: dropped ones must be named in the reference.
  test('each dropped flag is left out of the command and is named in run-context.md', (t) => {
    const p = project(t);
    const run = start(p.dir, '01 --auto --no-transition').run;
    const command = resume(p, run);
    const reference = fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'references', 'run-context.md'), 'utf-8');
    for (const flag of ['--auto', '--no-transition']) {
      assert.doesNotMatch(command, new RegExp(`${flag}( |$)`), flag);
      assert.ok(reference.includes(flag), `run-context.md must name the dropped flag ${flag}`);
    }
  });

  test('a record with a wrong state type, an unknown field, a bad plan id or a bad time is refused and left as it is', (t) => {
    const p = project(t);
    const run = start(p.dir, '01').run;
    ok(p.dir, ['run', 'dispatch', '--run', run, '--plan', '01-01']);
    const good = record(p.planning, run);
    const at = good.state.dispatches['01-01'].at;
    for (const [label, state] of [
      ['a wrong type', { ...good.state, dispatches: [] }],
      ['an unknown field', { ...good.state, extra: {} }],
      ['a bad plan id', { ...good.state, dispatches: { '../x': { at, branch: 'main' } } }],
      ['a bad time', { ...good.state, dispatches: { '01-01': { at: 'yesterday', branch: 'main' } } }],
    ]) {
      const bytes = JSON.stringify({ ...good, state });
      fs.writeFileSync(recordFile(p.planning, run), bytes);
      const result = cli(p.dir, ['run', 'get', '--run', run]);
      assert.notEqual(result.exitCode, 0, label);
      assert.equal(result.json?.reason, 'run_unusable', `${label}: ${result.stderr}`);
      assert.equal(fs.readFileSync(recordFile(p.planning, run), 'utf-8'), bytes, label);
    }
  });
});
