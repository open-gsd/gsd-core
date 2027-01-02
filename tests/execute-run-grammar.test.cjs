'use strict';

// #7879 (#7603): the grammars of execute-phase and verify-work, the continue command and the typed run state.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');

const { parseArguments, GRAMMARS } = require('../gsd-core/bin/lib/run-context.cjs');
const { cli, ok, project, start, record, recordFile } = require('./helpers/execute-run.cjs');

/** A value of every value flag of the exported grammars. A new value flag needs a line here. */
const SAMPLES = {
  '--wave': fc.integer({ min: 1, max: 99 }).map(String),
  '--jobs': fc.integer({ min: 1, max: 9 }).map(String),
  '--file': fc.constantFrom('tasks.md', 'a b.md'),
  '--resume': fc.constantFrom('260101-abc'),
  '--force-mvp-gate': fc.stringMatching(/^[a-z][a-z .,:-]{0,30}[a-z]$/).map((v) => v.replace(/ {2,}/g, ' ')),
  '--depth': fc.constantFrom('quick', 'standard', 'deep'),
  '--files': fc.constantFrom('src/a.js'),
  '--from': fc.constantFrom('claude', 'codex'),
  '--to': fc.constantFrom('claude', 'codex'),
};

/** An argument text of one grammar: its positionals, then a choice of its flags that do not conflict. */
function textOf(grammar) {
  const words = grammar.positionals.map((p) => (p.type === 'phase'
    ? fc.constant('1')
    : fc.stringMatching(/^[a-z]{1,8}( [a-z]{1,8}){0,3}$/)));
  const flags = Object.entries(grammar.flags).map(([name, flag]) => {
    if (flag.type === 'boolean') return fc.constantFrom('', name);
    assert.ok(SAMPLES[name], `add a sample value for ${name}`);
    return fc.option(SAMPLES[name].map((v) => (v.includes(' ') ? `${name} "${v}"` : `${name} ${v}`)), { nil: '' });
  });
  return fc.tuple(...words, ...flags).map((parts) => parts.filter(Boolean).join(' '));
}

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
  // Old behavior: no verb built the continue command; the step wrote it as prose from shell values that a new shell
  // did not have, so a flag could be dropped. A missing verb is therefore the old behavior.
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

  for (const [label, gap] of [['a line break', '\n'], ['a tab', '\t']]) {
    test(`a reason with ${label} is one line in the record, and the command carries it`, (t) => {
      const p = project(t);
      const run = start(p.dir, `01 --force-mvp-gate "first line${gap}second line"`).run;
      assert.equal(record(p.planning, run).values.force_mvp_gate, 'first line second line');
      const command = resume(p, run);
      assert.match(command, /--force-mvp-gate "first line second line"/);
      assert.doesNotMatch(command, /[\n\t]/);
    });
  }

  test('property: for every grammar, the command of any run parses back to the same kept values', (t) => {
    assert.ok(GRAMMARS, 'run-context exports GRAMMARS');
    const p = project(t, { phase: '01' });
    for (const [workflow, grammar] of Object.entries(GRAMMARS)) {
      let checked = 0;
      fc.assert(fc.property(textOf(grammar), (text) => {
        // A combination that the grammar refuses (a conflict) is not a run.
        fc.pre(parseArguments(workflow, text).ok);
        const started = start(p.dir, text, workflow);
        const command = resume(p, started.run);
        const again = parseArguments(workflow, command.slice(command.indexOf(' ') + 1));
        assert.equal(again.ok, true, `${workflow}: ${command}: ${again.message}`);
        const kept = [
          ...grammar.positionals.map((x) => x.key),
          ...Object.values(grammar.flags).filter((f) => f.onResume !== 'drop').map((f) => f.key),
        ];
        for (const key of kept) {
          const value = started.values[key];
          if (value === undefined || value === null || value === false) continue;
          assert.equal(again.value.values[key], value, `${workflow}: ${text}: ${key}`);
        }
        ok(p.dir, ['run', 'end', '--run', started.run]);
        checked += 1;
      }), { numRuns: 4 });
      assert.ok(checked > 0, `${workflow} was checked`);
    }
  });

  test('every flag of every grammar says what a resume does with it, and a flag it changes is documented', () => {
    assert.ok(GRAMMARS, 'run-context exports GRAMMARS');
    const reference = fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'references', 'run-context.md'), 'utf-8');
    for (const [workflow, grammar] of Object.entries(GRAMMARS)) {
      for (const [name, flag] of Object.entries(grammar.flags)) {
        assert.ok(['keep', 'drop', 'restate'].includes(flag.onResume), `${workflow} ${name}: onResume`);
        if (flag.onResume !== 'keep') assert.ok(reference.includes(name), `run-context.md must name ${workflow} ${name}`);
      }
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
