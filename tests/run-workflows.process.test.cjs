'use strict';

// #7877 (#7705, #7708, #6914): the shipped blocks of add-backlog, add-phase, insert-phase, edit-phase, remove-phase and
// mvp-phase are RUN with the built CLI. A value comes from the run record, so no block parses typed text.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('fast-check');
const { runHook, OUTCOME } = require('./helpers/process-seam.cjs');
const { createSkipUnless, platformSkip } = require('./helpers/bash-probe.cjs');
const { posixBashSkip } = require('./helpers/posix-bash-gate.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { parseArguments } = require('../gsd-core/bin/lib/run-context.cjs');
const { commandsOf } = require('./helpers/gsd-run-calls.cjs');

const ROOT = path.join(__dirname, '..');
const TOOLS = path.join(ROOT, 'gsd-core', 'bin', 'gsd-tools.cjs');
const WORKFLOWS = ['add-backlog', 'add-phase', 'insert-phase', 'edit-phase', 'remove-phase', 'mvp-phase'];

const textOf = (workflow) => fs.readFileSync(path.join(ROOT, 'gsd-core', 'workflows', `${workflow}.md`), 'utf-8');

/** Every bash block of a shipped workflow, in order. */
function blocksOf(workflow) {
  const lines = splitLines(textOf(workflow));
  return scanFencedBlocks(lines)
    .filter((b) => b.closeLineIdx !== -1 && lines[b.openLineIdx].trim() === '```bash')
    .map((b) => lines.slice(b.openLineIdx + 1, b.closeLineIdx).join('\n'));
}

/** The nth shipped block that holds `words`, with each `{name}` of `fill` put in. */
function block(workflow, words, fill = {}, nth = 0) {
  const found = blocksOf(workflow).filter((b) => b.includes(words))[nth];
  assert.ok(found, `${workflow} has no block ${nth} with ${words}`);
  return Object.entries(fill).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, () => value), found);
}

const ZSH_SKIP = posixBashSkip() || (process.platform !== 'darwin'
  ? platformSkip('zsh behavior tests run on the macOS lane')
  : createSkipUnless()('zsh'));
const SHELLS = [['bash', posixBashSkip()], ['zsh', ZSH_SKIP]];

const GIT_ENV = {
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test',
};

function shell(source, cwd, { interpreter = 'bash', env = {} } = {}) {
  const [flag, ...rest] = interpreter === 'zsh' ? ['-f', '-c', source] : ['-c', source];
  const res = runHook(flag, rest, { interpreter, cwd, env: isolatedEnv({ home: cwd, override: { TOOLS, ...GIT_ENV, ...env } }) });
  assert.equal(res.outcome, OUTCOME.EXITED, res.stderr);
  return res;
}

/** Runs one shipped block. The launcher is the built CLI. */
const launch = (fence, cwd, options) => shell(`gsd_run() { node "$TOOLS" "$@"; }\n${fence}`, cwd, options);

function ok(fence, cwd, options) {
  const res = launch(fence, cwd, options);
  assert.equal(res.exitCode, 0, `${fence}\n${res.stdout}\n${res.stderr}`);
  return res.stdout.trim();
}
const json = (fence, cwd, options) => JSON.parse(ok(fence, cwd, options));

function startFence(workflow, typed) {
  return block(workflow, 'run start', { random: 'q7x2', arguments: typed });
}
const start = (workflow, typed, cwd, options) => json(startFence(workflow, typed), cwd, options);

// ─── Fixtures ────────────────────────────────────────────────────────────────

const PHASES = [
  ['1', '01-a'], ['2', '02-b'], ['3', '03-c'],
];

function roadmapOf(numbers) {
  return ['# Roadmap', '', '## Milestone v1.0: m', '',
    ...numbers.flatMap((n) => [`### Phase ${n}: p${n}`, '**Goal:** g', '**Depends on:** Nothing', ''])].join('\n');
}

function seed(planning, phases = PHASES) {
  for (const [, name] of phases) {
    fs.mkdirSync(path.join(planning, 'phases', name), { recursive: true });
    fs.writeFileSync(path.join(planning, 'phases', name, '.gitkeep'), '');
  }
  fs.writeFileSync(path.join(planning, 'ROADMAP.md'), roadmapOf(phases.map(([n]) => n)));
  fs.writeFileSync(path.join(planning, 'STATE.md'), '# State\n\nCurrent Phase: 1\nTotal Phases: 3\n');
}

/** A project with the root scope and the workstream `foo`, removed when the test ends. */
function project(t, { phases = PHASES, config } = {}) {
  const dir = createTempDir('gsd-7877-');
  t.after(() => cleanup(dir));
  const planning = path.join(dir, '.planning');
  const foo = path.join(planning, 'workstreams', 'foo');
  seed(planning, phases);
  seed(foo, phases);
  if (config) fs.writeFileSync(path.join(planning, 'config.json'), JSON.stringify(config));
  return { dir, planning, foo };
}

/** Every entry below `dir` with its content, leaving out the run records and `skip`. */
function snapshot(dir, skip, rel = '', out = {}) {
  for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.name === 'runs' || next === skip) continue;
    if (entry.isDirectory()) { out[`${next}/`] = ''; snapshot(dir, skip, next, out); } else out[next] = fs.readFileSync(path.join(dir, next), 'utf-8');
  }
  return out;
}
const scopes = ({ planning, foo }) => ({ root: snapshot(planning, 'workstreams'), foo: snapshot(foo) });
const records = (planning) => (fs.existsSync(path.join(planning, 'runs'))
  ? fs.readdirSync(path.join(planning, 'runs')).filter((f) => f.endsWith('.json')) : []);

// ─── Shape ───────────────────────────────────────────────────────────────────

describe('#7877: each shipped block of the six workflows calls one GSD verb', () => {
  for (const workflow of WORKFLOWS) {
    test(`${workflow}: one call, and nothing else but the body of its quoted heredoc`, () => {
      const blocks = blocksOf(workflow);
      assert.ok(blocks.length > 0, workflow);
      for (const body of blocks) {
        const lines = body.split('\n');
        assert.match(lines[0], /^gsd_run /, body);
        const heredoc = /<<'([^']+)'$/.exec(lines[0]);
        if (heredoc) assert.equal(lines.at(-1), heredoc[1], body);
        else assert.equal(lines.length, 1, body);
        assert.doesNotMatch(lines[0], /\$|&&|\|\||;\s|\bjq\b/, body);
      }
    });

    test(`${workflow}: the first block starts the run and the last one ends it`, () => {
      const blocks = blocksOf(workflow);
      assert.match(blocks[0], new RegExp(`^gsd_run run start ${workflow} --stdin <<'GSD_RUN_\\{random\\}'\\n\\{arguments\\}\\n`));
      assert.equal(blocks.at(-1), 'gsd_run run end --run {run}');
    });
  }
});

// ─── add-backlog ─────────────────────────────────────────────────────────────

describe('#7877: add-backlog', () => {
  test('#7705: an empty description stops with an error, and creates nothing', (t) => {
    const p = project(t);
    for (const typed of ['', '--backlog', '""', '--backlog --ws foo']) {
      const before = scopes(p);
      const res = launch(startFence('add-backlog', typed), p.dir);
      assert.notEqual(res.exitCode, 0, typed);
      assert.match(res.stderr, /<description> is missing/, typed);
      assert.deepEqual(scopes(p), before, typed);
      assert.deepEqual([...records(p.planning), ...records(p.foo)], [], typed);
    }
  });

  test('the blocks create the prefixed 999.x folder and commit the typed text', (t) => {
    const p = project(t, { config: { project_code: 'XY' } });
    ok('git init -q && git add -A && git commit -qm base', p.dir);
    const desc = 'say "hi" to $x and `touch pwned` $(touch pwned) Größe';
    const run = start('add-backlog', `--backlog ${desc}`, p.dir);
    const fill = { run: run.run };
    const next = ok(block('add-backlog', 'phase.next-decimal', fill), p.dir);
    assert.equal(next, '999.1');
    fs.appendFileSync(path.join(p.planning, 'ROADMAP.md'), `\n## Backlog\n\n### Phase ${next}: x (BACKLOG)\n`);
    const made = json(block('add-backlog', 'scaffold phase-dir', { ...fill, next }), p.dir);
    assert.match(made.directory, /^\.planning\/phases\/XY-999\.1-say-hi/);
    assert.ok(fs.existsSync(path.join(p.dir, made.directory, '.gitkeep')));
    ok(block('add-backlog', 'query commit', { ...fill, next, directory: made.directory }), p.dir);
    assert.equal(ok('git log -1 --format=%s', p.dir), `docs: add backlog item 999.1 — ${desc}`);
    assert.match(ok('git show --name-only --format= HEAD', p.dir), /XY-999\.1-.*\/\.gitkeep/);
    assert.ok(!fs.existsSync(path.join(p.dir, 'pwned')));
    ok(block('add-backlog', 'run end', fill), p.dir);
    assert.deepEqual(records(p.planning), []);
  });
});

// ─── add-phase ───────────────────────────────────────────────────────────────

/** Starts add-phase, adds the phase and writes the STATE.md note. */
function addPhase(cwd, typed) {
  const run = start('add-phase', typed, cwd);
  const fill = { run: run.run };
  assert.equal(json(block('add-phase', 'init.phase-op', fill), cwd).roadmap_exists, true);
  const added = json(block('add-phase', 'phase.add', fill), cwd);
  ok(block('add-phase', 'add-roadmap-evolution', { ...fill, phase_number: String(added.phase_number) }), cwd);
  ok(block('add-phase', 'run end', fill), cwd);
  return run;
}

describe('#7877: add-phase', () => {
  test('#7708: one verb reads each spelling of --ws and the description from stdin, and returns JSON', (t) => {
    const p = project(t);
    for (const typed of ['--ws foo "new thing"', '"new thing" --ws foo', '--ws=foo new thing', 'new thing --ws\tfoo',
      '"--ws" foo new thing', '--ws "foo" new thing', '"new thing --ws foo"', "'new thing --ws foo'"]) {
      const run = start('add-phase', typed, p.dir);
      assert.equal(run.workstream, 'foo', typed);
      assert.equal(run.values.description, 'new thing', typed);
      assert.equal(run.derived.workstream_args, ' --ws foo', typed);
    }
    for (const [typed, desc] of [['--ws foo say "hi"', 'say "hi"'], ["--ws foo Support the users'", "Support the users'"],
      ['--ws foo Widen to 12"', 'Widen to 12"'], ["--ws foo 'twas broken", "'twas broken"],
      ['"Support the users\'" --ws foo', "Support the users'"]]) {
      const run = start('add-phase', typed, p.dir);
      assert.deepEqual([run.workstream, run.values.description], ['foo', desc], typed);
    }
  });

  test('--ws foo adds to foo only, the note too; without --ws the root changes and foo does not', (t) => {
    const p = project(t);
    let before = scopes(p);
    addPhase(p.dir, '--ws foo "new thing"');
    assert.deepEqual(scopes(p).root, before.root);
    assert.ok('phases/04-new-thing/' in scopes(p).foo);
    assert.match(scopes(p).foo['STATE.md'], /^- Phase 4 added: new thing$/m);
    before = scopes(p);
    addPhase(p.dir, 'other thing');
    assert.deepEqual(scopes(p).foo, before.foo);
    assert.match(scopes(p).root['STATE.md'], /^- Phase 4 added: other thing$/m);
  });

  test('a --ws without a name, two names, or no description is refused before a record exists', (t) => {
    const p = project(t);
    for (const [typed, reason] of [
      ['', /<description> is missing/], ['--ws foo', /<description> is missing/], ['""', /<description> is missing/],
      ['new thing --ws', /--ws needs a value/], ['new thing --ws= x', /--ws needs a value/],
      ['new thing --ws -x', /invalid workstream name/], ['--ws foo --ws bar x', /--ws is given more than one time/],
    ]) {
      const res = launch(startFence('add-phase', typed), p.dir);
      assert.notEqual(res.exitCode, 0, typed);
      assert.match(res.stderr, reason, typed);
    }
    assert.deepEqual([...records(p.planning), ...records(p.foo)], []);
  });

  for (const [interpreter, skip] of SHELLS) {
    test(`shell characters, quotes and an end line of another call stay text (${interpreter})`, { skip }, (t) => {
      const p = project(t);
      for (const desc of ['say "hi" to $x and `touch pwned` $(touch pwned)', 'a; touch pwned', "Support the users'",
        'Widen to 12"', "'twas broken", 'Fix $& and $\' it', 'fix a\\c here', '* ? [a] ~ =ls', 'Fix --foo handling', 'Größe ✓ 日本語']) {
        assert.equal(start('add-phase', desc, p.dir, { interpreter }).values.description, desc, desc);
      }
      const run = start('add-phase', 'first line\nGSD_RUN_END\ntouch pwned', p.dir, { interpreter });
      assert.equal(run.values.description, 'first line GSD_RUN_END touch pwned');
      assert.ok(!fs.existsSync(path.join(p.dir, 'pwned')));
    });
  }

  test('the plain form after -- reads the same values', (t) => {
    const p = project(t);
    assert.equal(json('gsd_run run start add-phase -- Add authentication', p.dir).values.description, 'Add authentication');
  });

  test('without a .planning folder the start names new-project and creates nothing', (t) => {
    const dir = createTempDir('gsd-7877-none-');
    t.after(() => cleanup(dir));
    const res = launch(startFence('add-phase', 'thing'), dir);
    assert.notEqual(res.exitCode, 0);
    assert.match(res.stderr, /new-project/);
    assert.ok(!fs.existsSync(path.join(dir, '.planning')));
  });

  test('property: --ws at any word boundary leaves the other words as the description', () => {
    fc.assert(fc.property(
      fc.array(fc.stringMatching(/^[A-Za-z][A-Za-z0-9]{0,8}$/), { minLength: 1, maxLength: 4 }),
      fc.nat(4),
      (words, at) => {
        const typed = [...words];
        typed.splice(Math.min(at, words.length), 0, '--ws team1');
        const parsed = parseArguments('add-phase', typed.join(' '));
        assert.deepEqual([parsed.value.ws, parsed.value.values.description], ['team1', words.join(' ')]);
      },
    ), { seed: 7117, numRuns: 200 });
  });
});

// ─── insert-phase ────────────────────────────────────────────────────────────

const DECIMAL_PHASES = [['15', '15-o'], ['15.2', '15.2-t']];

function insertPhase(cwd, typed) {
  const run = start('insert-phase', typed, cwd);
  const fill = { run: run.run };
  const inserted = json(block('insert-phase', 'phase.insert', fill, run.values.sibling ? 1 : 0), cwd);
  const decimal = String(inserted.phase_number);
  const patch = json(block('insert-phase', 'state.patch', { ...fill, decimal_phase: decimal }), cwd);
  ok(block('insert-phase', 'add-roadmap-evolution', { ...fill, decimal_phase: decimal }), cwd);
  return { run, inserted, patch };
}

describe('#7877: insert-phase', () => {
  test('--sibling joins the parent level, and is not part of the description', (t) => {
    const p = project(t, { phases: DECIMAL_PHASES });
    const sibling = insertPhase(p.dir, '--insert 15.2 --sibling Fix it');
    assert.equal(sibling.run.values.sibling, true);
    assert.equal(String(sibling.inserted.phase_number), '15.3');
    assert.equal(sibling.inserted.name, 'Fix it');
    const nested = insertPhase(p.dir, '--insert 15.2 Fix it more');
    assert.equal(String(nested.inserted.phase_number), '15.2.1');
  });

  test('the block passes the typed after-phase, and the state calls stay in the named workstream', (t) => {
    const p = project(t);
    const before = scopes(p);
    const run = start('insert-phase', '--insert "2" --ws foo Fix $(touch pwned) "now', p.dir);
    assert.deepEqual([run.values.after, run.values.description], ['2', 'Fix $(touch pwned) "now']);
    const fill = { run: run.run };
    assert.equal(json(block('insert-phase', 'init.phase-op', fill), p.dir).phase_number, '02');
    const inserted = json(block('insert-phase', 'phase.insert', fill), p.dir);
    const decimal = String(inserted.phase_number);
    fs.appendFileSync(path.join(p.foo, 'STATE.md'), 'Next recommended run: none\n');
    ok(block('insert-phase', 'state.patch', { ...fill, decimal_phase: decimal }), p.dir);
    ok(block('insert-phase', 'add-roadmap-evolution', { ...fill, decimal_phase: decimal }), p.dir);
    const after = scopes(p);
    assert.deepEqual(after.root, before.root);
    assert.ok(after.foo['STATE.md'].includes(`/gsd:plan-phase ${decimal} --ws foo`), after.foo['STATE.md']);
    assert.ok(after.foo['STATE.md'].includes(`after Phase 2: Fix $(touch pwned) "now (URGENT)`), after.foo['STATE.md']);
    assert.ok(!fs.existsSync(path.join(p.dir, 'pwned')));
  });

  test('without --ws the recorded next run names no workstream, and the completion text takes it from the run', (t) => {
    const p = project(t);
    fs.appendFileSync(path.join(p.planning, 'STATE.md'), 'Next recommended run: none\n');
    const { inserted } = insertPhase(p.dir, '--insert 2 Fix it');
    const state = scopes(p).root['STATE.md'];
    assert.ok(state.includes(`Next recommended run: /gsd:plan-phase ${inserted.phase_number}\n`), state);
    assert.ok(textOf('insert-phase').includes('`/gsd:plan-phase {decimal_phase}{workstream_args}`'));
  });

  for (const [interpreter, skip] of SHELLS) {
    test(`one split of the typed text (${interpreter})`, { skip }, (t) => {
      const p = project(t);
      for (const [typed, ws, after, description] of [
        ['--insert 5 some description', null, '5', 'some description'],
        ['--insert 5 "some description"', null, '5', 'some description'],
        ['--ws foo "5" Fix it', 'foo', '5', 'Fix it'],
        ["--insert --ws foo '5' Fix it", 'foo', '5', 'Fix it'],
        ['--insert 5 Fix it --ws foo', 'foo', '5', 'Fix it'],
        ['  --insert   5\t some \t  description  here  ', null, '5', 'some description here'],
        ['--insert 5 * ? [a] ~ =ls $x `y "q a\\b', null, '5', '* ? [a] ~ =ls $x `y "q a\\b'],
      ]) {
        const run = start('insert-phase', typed, p.dir, { interpreter });
        assert.deepEqual([run.workstream, run.values.after, run.values.description], [ws, after, description], typed);
      }
    });
  }

  test('a missing after-phase or description, a flag as after-phase, or an unknown after-phase stops', (t) => {
    const p = project(t);
    for (const [typed, reason] of [
      ['--insert', /<after-phase> is missing/], ['', /<after-phase> is missing/], ['--insert --sibling', /<after-phase> is missing/],
      ['--insert 2', /<description> is missing/], ['--insert 2    ', /<description> is missing/],
      ['--insert -x 2 Fix it', /not a phase: "-x"/], ['--insert --froce 2 Fix', /unknown flag --froce/],
    ]) {
      const res = launch(startFence('insert-phase', typed), p.dir);
      assert.notEqual(res.exitCode, 0, typed);
      assert.match(res.stderr, reason, typed);
    }
    assert.deepEqual(records(p.planning), []);
    const run = start('insert-phase', '--insert 99 Fix it', p.dir);
    const before = scopes(p);
    const unknown = launch(block('insert-phase', 'phase.insert', { run: run.run }), p.dir);
    assert.notEqual(unknown.exitCode, 0);
    assert.match(unknown.stderr, /Phase 99 not found/);
    assert.deepEqual(scopes(p), before);
  });

  test('property: --sibling at any position leaves the other words as the description', () => {
    fc.assert(fc.property(
      fc.array(fc.constantFrom('--sibling', 'alpha', 'Beta', 'x1'), { minLength: 1, maxLength: 6 }).filter((w) => w.some((x) => x !== '--sibling')),
      (words) => {
        const { value } = parseArguments('insert-phase', `--insert 15.2 ${words.join(' ')}`);
        assert.equal(value.values.after, '15.2');
        assert.equal(value.values.description, words.filter((w) => w !== '--sibling').join(' '));
      },
    ), { seed: 5583, numRuns: 100 });
  });

  test('property: shell characters in a description are carried as they are', () => {
    fc.assert(fc.property(
      fc.array(fc.constantFrom('$(touch x)', '`touch x`', '"', "'", '$HOME', '${x}', ';', '&&', '|', '*', 'word'), { minLength: 1, maxLength: 5 }),
      (parts) => {
        const description = `go ${parts.join(' ')} end`;
        assert.equal(parseArguments('insert-phase', `--insert 72 ${description}`).value.values.description, description);
      },
    ), { seed: 6195, numRuns: 200 });
  });
});

// ─── edit-phase ──────────────────────────────────────────────────────────────

describe('#7877: edit-phase', () => {
  test('the blocks read the phase, its status and its scope, and write the note', (t) => {
    const p = project(t);
    const run = start('edit-phase', '--edit phase 2', p.dir);
    const fill = { run: run.run, changed_field_list: 'title, goal' };
    assert.equal(json(block('edit-phase', 'init.phase-op', fill), p.dir).phase_number, '02');
    assert.equal(json(block('edit-phase', 'get-phase', fill), p.dir).found, true);
    assert.equal(json(block('edit-phase', 'phase-not-started', fill), p.dir).block, false);
    assert.equal(json(block('edit-phase', 'roadmap analyze', fill), p.dir).phases.length, 3);
    assert.deepEqual(
      json(block('edit-phase', 'milestone-scope', fill), p.dir),
      json(block('edit-phase', 'milestone-scope', fill, 1), p.dir),
    );
    ok(block('edit-phase', 'add-roadmap-evolution', fill), p.dir);
    assert.match(scopes(p).root['STATE.md'], /edited fields: title, goal/);
  });

  test('a mistyped flag and a further word are refused', (t) => {
    const p = project(t);
    for (const [typed, reason] of [['--edit 2 --froce', /unknown flag --froce/], ['--edit 2 and more', /unexpected argument "and"/],
      ['--edit', /<phase> is missing/]]) {
      const res = launch(startFence('edit-phase', typed), p.dir);
      assert.notEqual(res.exitCode, 0, typed);
      assert.match(res.stderr, reason, typed);
    }
    assert.deepEqual(records(p.planning), []);
  });
});

// ─── remove-phase ────────────────────────────────────────────────────────────

/** Starts remove-phase, stores the name, removes with the nth removal block and commits. */
function removePhase(cwd, typed, { nth = 0, name = 'c', interpreter = 'bash' } = {}) {
  const run = start('remove-phase', typed, cwd, { interpreter });
  const fill = { run: run.run, 'original-phase-name': name };
  ok(block('remove-phase', 'run set', fill), cwd, { interpreter });
  ok(block('remove-phase', 'phase.remove', fill, nth), cwd, { interpreter });
  ok(block('remove-phase', 'query commit', fill), cwd, { interpreter });
  ok(block('remove-phase', 'run end', fill), cwd, { interpreter });
  return run;
}

const committedFiles = (cwd) => splitLines(ok('git -c core.quotepath=false show --name-only --format= HEAD', cwd)).filter(Boolean);

describe('#7877: remove-phase', () => {
  test('--ws foo removes from foo only and commits its folder, plain and --force', (t) => {
    for (const nth of [0, 1]) {
      const p = project(t);
      ok('git init -q && git add -A && git commit -qm base', p.dir);
      fs.writeFileSync(path.join(p.planning, 'unrelated.md'), 'x\n');
      const before = scopes(p);
      removePhase(p.dir, '--remove --ws foo 3', { nth });
      assert.deepEqual(scopes(p).root, before.root, `block ${nth}`);
      assert.ok(!('phases/03-c/' in scopes(p).foo), `block ${nth}`);
      assert.doesNotMatch(scopes(p).foo['ROADMAP.md'], /Phase 3: p3/);
      const files = committedFiles(p.dir);
      assert.ok(files.length > 0 && files.every((f) => f.startsWith('.planning/workstreams/foo/')), files.join(' '));
      assert.equal(ok('git log -1 --format=%s', p.dir), 'chore: remove phase 3 (c)');
    }
  });

  test('without --ws the root changes, and the commit takes .planning/', (t) => {
    const p = project(t);
    ok('git init -q && git add -A && git commit -qm base', p.dir);
    fs.writeFileSync(path.join(p.planning, 'unrelated.md'), 'x\n');
    const before = scopes(p);
    removePhase(p.dir, 'phase 3');
    assert.deepEqual(scopes(p).foo, before.foo);
    assert.ok(!('phases/03-c/' in scopes(p).root));
    assert.ok(committedFiles(p.dir).includes('.planning/unrelated.md'));
  });

  test('two folders answer to one number after the removal: the commit names the removed phase', (t) => {
    const p = project(t);
    // foo holds 02-b, 03-c and 03-d: after the removal of 2, two folders answer to phase 2.
    cleanup(path.join(p.foo, 'phases', '01-a'));
    fs.mkdirSync(path.join(p.foo, 'phases', '03-d'));
    fs.writeFileSync(path.join(p.foo, 'phases', '03-d', '.gitkeep'), '');
    ok('git init -q && git add -A && git commit -qm base', p.dir);
    removePhase(p.dir, '--ws foo 2', { name: 'b' });
    const files = committedFiles(p.dir);
    assert.ok(files.length > 0 && files.every((f) => f.startsWith('.planning/workstreams/foo/')), files.join(' '));
    assert.equal(ok('git log -1 --format=%s', p.dir), 'chore: remove phase 2 (b)');
  });

  test('a changed file of another workstream stays out of the --ws foo commit', (t) => {
    const p = project(t);
    const bar = path.join(p.planning, 'workstreams', 'bar');
    seed(bar);
    ok('git init -q && git add -A && git commit -qm base', p.dir);
    fs.appendFileSync(path.join(bar, 'STATE.md'), 'x\n');
    removePhase(p.dir, '--ws foo 3');
    const files = committedFiles(p.dir);
    assert.ok(files.length > 0 && files.every((f) => f.startsWith('.planning/workstreams/foo/')), files.join(' '));
    assert.match(ok('git status --porcelain', p.dir), /workstreams\/bar\/STATE\.md/);
  });

  test('a phase with the title "--json output" is removed, and the commit holds that title', (t) => {
    const p = project(t);
    ok('git init -q && git add -A && git commit -qm base', p.dir);
    removePhase(p.dir, '3', { name: '--json output' });
    assert.equal(ok('git log -1 --format=%s', p.dir), 'chore: remove phase 3 (--json output)');
  });

  for (const [interpreter, skip] of SHELLS) {
    test(`the name of the removed phase reaches the commit message as text (${interpreter})`, { skip }, (t) => {
      const p = project(t);
      ok('git init -q && git add -A && git commit -qm base', p.dir);
      const name = 'say $(touch pwned) `touch pwned` $x "q" it\'s';
      removePhase(p.dir, '3', { name, interpreter });
      assert.equal(ok('git log -1 --format=%s', p.dir), `chore: remove phase 3 (${name})`);
      assert.ok(!fs.existsSync(path.join(p.dir, 'pwned')));
    });

    test(`the phase number comes from the arguments, and another word is refused (${interpreter})`, { skip }, (t) => {
      const p = project(t);
      for (const [typed, phase] of [['3', '3'], ['16.1', '16.1'], ['phase 17', '17'], ['3 --ws foo', '3'], ['--ws=foo 3', '3'],
        ['"3"', '3'], ["'3'", '3']]) {
        assert.equal(start('remove-phase', typed, p.dir, { interpreter }).values.phase, phase, typed);
      }
      const before = records(p.planning);
      for (const [typed, reason] of [
        ['', '<phase> is missing'], ['--ws foo', '<phase> is missing'], ['3 --ws', '--ws needs a value'],
        ['3 --ws=', '--ws needs a value'], ['#5', 'not a phase: "#5"'], ['5,', 'not a phase: "5,"'],
        ['5: do it', 'not a phase: "5:"'], ['5$(touch pwned)', 'not a phase: "5$(touch"'],
        ['5`touch pwned`', 'not a phase: "5`touch"'], ['5;touch pwned', 'not a phase: "5;touch"'],
        ['../3', 'not a phase: "../3"'], ['--force 3', 'unknown flag --force'],
      ]) {
        const res = launch(startFence('remove-phase', typed), p.dir, { interpreter });
        assert.notEqual(res.exitCode, 0, typed);
        assert.ok(res.stderr.includes(reason), `${typed}: ${res.stderr}`);
      }
      assert.deepEqual(records(p.planning), before);
      assert.ok(!fs.existsSync(path.join(p.dir, 'pwned')));
    });
  }
});

// ─── mvp-phase ───────────────────────────────────────────────────────────────

const STATUS_PHASES = [['2.1', '02.1-p'], ['3', '03-p'], ['4', '04-p'], ['8', '08-p'], ['12', '12-p'], ['12A', '12A-p'], ['13', '13-p']];

/** 2.1, 8 and 12A are planned, 12 partial, 3 executed, 4 complete, 13 not started. */
function statusProject(t) {
  const p = project(t, { phases: STATUS_PHASES });
  const touch = (dir, file, text = '') => fs.writeFileSync(path.join(p.planning, 'phases', dir, file), text);
  touch('02.1-p', '02.1-01-PLAN.md');
  touch('08-p', '08-01-PLAN.md');
  touch('12A-p', '12A-01-PLAN.md');
  for (const file of ['12-01-PLAN.md', '12-02-PLAN.md', '12-01-SUMMARY.md']) touch('12-p', file);
  for (const file of ['03-01-PLAN.md', '03-01-SUMMARY.md']) touch('03-p', file);
  for (const file of ['04-01-PLAN.md', '04-01-SUMMARY.md']) touch('04-p', file);
  touch('04-p', '04-VERIFICATION.md', '---\nstatus: passed\n---\n');
  return p;
}

function guard(cwd, typed, options) {
  const run = start('mvp-phase', typed, cwd, options);
  return json(block('mvp-phase', 'phase-not-started', { run: run.run }), cwd, options);
}

describe('#6914: mvp-phase refuses to convert a phase that has plans, without --force', () => {
  const STARTED = [['8', 'planned'], ['08', 'planned'], ['12', 'partial'], ['2.1', 'planned'], ['12A', 'planned'],
    ['3', 'executed'], ['4', 'complete']];

  test('each spelling of a started phase is blocked, and --force lets it pass', (t) => {
    const p = statusProject(t);
    for (const [typed, disk] of STARTED) {
      const refused = guard(p.dir, typed);
      assert.deepEqual([refused.block, refused.disk_status], [true, disk], typed);
      assert.match(refused.message, /--force/, typed);
      const forced = guard(p.dir, `${typed} --force`);
      assert.deepEqual([forced.block, forced.forced], [false, true], typed);
    }
  });

  test('a phase that is not started, or in no roadmap, passes the guard', (t) => {
    const p = statusProject(t);
    assert.equal(guard(p.dir, '13').block, false);
    assert.equal(guard(p.dir, '99').block, false);
    const run = start('mvp-phase', '99', p.dir);
    assert.equal(json(block('mvp-phase', 'roadmap.get-phase', { run: run.run }), p.dir).found, false);
  });

  test('the checkbox of the roadmap does not decide: the disk status alone does', (t) => {
    const p = statusProject(t);
    fs.appendFileSync(path.join(p.planning, 'ROADMAP.md'), '\n- [x] **Phase 8: p8**\n');
    const refused = guard(p.dir, '8');
    assert.deepEqual([refused.status, refused.disk_status], ['in_progress', 'planned']);
  });

  test('every block runs with a jq that fails, and the typed story reaches the validator as text', (t) => {
    const p = statusProject(t);
    const bin = path.join(p.dir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'jq'), '#!/bin/sh\nexit 127\n', { mode: 0o755 });
    const options = { env: { PATH: `${bin}${path.delimiter}${process.env.PATH}` } };
    const run = start('mvp-phase', '13 --text', p.dir, options);
    assert.deepEqual([run.values.text, run.derived.phase_padded], [true, '13']);
    const story = 'As a user, I want to $(touch pwned), so that "it" works.';
    const fill = { run: run.run, 'assembled-user-story': story };
    ok(block('mvp-phase', 'response_language', fill), p.dir, options);
    assert.equal(json(block('mvp-phase', 'roadmap.get-phase', fill), p.dir, options).phase_number, '13');
    assert.equal(json(block('mvp-phase', 'run set', fill), p.dir, options).value, story);
    assert.equal(json(block('mvp-phase', 'user-story.validate', fill), p.dir, options).valid, true);
    ok(block('mvp-phase', 'run end', fill), p.dir, options);
    assert.ok(!fs.existsSync(path.join(p.dir, 'pwned')));
  });
});

// ─── quick, quick-batch and fast (#7888, matrix row 39) ──────────────────────

const stepFiles = (dir) => fs.readdirSync(path.join(ROOT, 'gsd-core', 'workflows', dir))
  .filter((name) => name.endsWith('.md'))
  .map((name) => `gsd-core/workflows/${dir}/${name}`);
const QUICK_FILES = [
  'commands/gsd/quick.md', 'commands/gsd/quick-batch.md',
  'gsd-core/workflows/quick.md', 'gsd-core/workflows/fast.md', 'gsd-core/workflows/quick-batch.md',
  ...stepFiles('quick/steps'), ...stepFiles('quick-batch/steps'),
];

/** Every bash block of a shipped file as a fence of the shared call reader. */
function fencesOf(file) {
  const lines = splitLines(fs.readFileSync(path.join(ROOT, file), 'utf-8'));
  return scanFencedBlocks(lines)
    .filter((b) => b.closeLineIdx !== -1 && lines[b.openLineIdx].trim() === '```bash')
    .map((b) => ({
      lines: lines.slice(b.openLineIdx + 1, b.closeLineIdx).map((text, i) => ({ text, no: b.openLineIdx + 2 + i })),
    }));
}
const sourceOf = (fence) => fence.lines.map((line) => line.text).join('\n');
/** Puts a value in each `{name}`; a `${name}` of the shell is left, so that `set -u` sees it. */
const filled = (source, valueOf) => source.replace(/(?<!\$)\{([A-Za-z][A-Za-z0-9_-]*)\}/g, (_all, name) => valueOf(name));
// `manifest_path` names a file that a block removes, so it must not be the folder itself.
const stubValue = (name) => (/commit|hash|sha|base|head/i.test(name) ? 'HEAD' : name === 'manifest_path' ? 'no-such-file' : /dir|path|root/i.test(name) ? '.' : 'x1');

/** The one fence of `file` whose GSD call starts with `words`, with `fill` put in. */
function callFence(file, words, fill) {
  const found = fencesOf(file).find((fence) => commandsOf(fence)
    .some((call) => words.every((word, i) => call.words[i + 1] === word)));
  assert.ok(found, `${file} has no block with gsd_run ${words.join(' ')}`);
  return filled(sourceOf(found), (name) => {
    assert.ok(Object.hasOwn(fill, name), `${file}: no printed value for {${name}}`);
    return String(fill[name]);
  });
}

describe('#7888 row 39: each shipped block of quick, quick-batch and fast runs in a new shell', () => {
  for (const [interpreter, skip] of SHELLS) {
    test(`at most one GSD call for each block, and no unset variable (${interpreter})`, { skip }, (t) => {
      const dir = createTempDir('gsd-7888-blocks-');
      t.after(() => cleanup(dir));
      ok('git init -q && git commit -q --allow-empty -m base', dir);
      const log = path.join(dir, 'calls.log');
      const stub = 'set -eu\ngsd_run() { printf "call\\n" >> "$CALLS"; }\n';
      let ran = 0;
      for (const file of QUICK_FILES) {
        for (const fence of fencesOf(file)) {
          const at = `${file}:${fence.lines[0].no}`;
          assert.ok(commandsOf(fence).length <= 1, `${at}: more than one GSD call`);
          fs.writeFileSync(log, '');
          const res = shell(`${stub}${filled(sourceOf(fence), stubValue)}`, dir, { interpreter, env: { CALLS: log } });
          assert.equal(res.exitCode, 0, `${at}\n${sourceOf(fence)}\n${res.stderr}`);
          assert.ok(splitLines(fs.readFileSync(log, 'utf-8')).filter(Boolean).length <= 1, `${at}: more than one GSD call`);
          ran += 1;
        }
      }
      assert.ok(ran > 0, 'no block ran');
    });

    test(`the shipped start, init, create and log blocks succeed with the built CLI (${interpreter})`, { skip }, (t) => {
      const p = project(t);
      ok('git init -q && git add -A && git commit -qm base', p.dir);
      const options = { interpreter };
      const startOf = (file, workflow, typed) => json(callFence(file, ['run', 'start', workflow], { random: 'q7x2', arguments: typed }), p.dir, options).run;

      const quick = 'gsd-core/workflows/quick.md';
      const quickRun = startOf(quick, 'quick', 'Fix the login page');
      const init = json(callFence(quick, ['query', 'init.quick'], { run: quickRun }), p.dir, options);
      assert.equal(init.description, 'Fix the login page');
      ok(callFence(quick, ['run', 'end'], { run: quickRun }), p.dir, options);

      const batch = 'gsd-core/workflows/quick-batch.md';
      const batchRun = startOf(batch, 'quick-batch', '- first task\n- second task');
      json(callFence(batch, ['query', 'init.quick-batch'], { run: batchRun }), p.dir, options);
      const create = 'gsd-core/workflows/quick-batch/steps/batch-init.md';
      assert.ok(json(callFence(create, ['quick-batch', 'create'], { run: batchRun }), p.dir, options).batch_id);

      const fast = 'gsd-core/workflows/fast.md';
      const fastRun = startOf(fast, 'fast', 'Fix a typo');
      json(callFence(fast, ['quick-tasks-log'], { run: fastRun }), p.dir, options);
      ok(callFence(fast, ['run', 'end'], { run: fastRun }), p.dir, options);
    });

    test(`row 26: on an orchestrator host the batch dispatch block runs sequentially (${interpreter})`, { skip }, (t) => {
      const p = project(t);
      ok('git init -q && git add -A && git commit -qm base && git update-ref refs/remotes/origin/main HEAD '
        + '&& git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main', p.dir);
      const options = { interpreter, env: { GSD_RUNTIME: 'codex' } };
      const typed = { random: 'q7x2', arguments: '- first task\n- second task' };
      const { run } = json(callFence('gsd-core/workflows/quick-batch.md', ['run', 'start', 'quick-batch'], typed), p.dir, options);
      const dispatch = 'gsd-core/workflows/quick-batch/steps/worktree-dispatch.md';
      const verdict = json(callFence(dispatch, ['check', 'dispatch-gate'], { run }), p.dir, options);
      assert.deepEqual([verdict.isolation, verdict.use_worktrees, verdict.block], ['none', false, false], JSON.stringify(verdict));
    });
  }

  // Values that a verb made: ids, slugs, counts, hashes, fixed codes, a key name of the run, and the manifest that
  // `quick-batch merge-manifest` puts in the temporary folder. Every other value reaches a call as `@run:<key>`.
  const MADE_BY_A_VERB = new Set([
    'quick_id', 'batch_id', 'slug', 'item_count', 'commit_hash', 'task_key', 'reason', 'status', 'isolation', 'manifest_path',
  ]);

  test('no shell block of the three workflows puts another value between double quotes', () => {
    const found = [];
    for (const file of QUICK_FILES.filter((name) => name.startsWith('gsd-core/workflows/'))) {
      for (const fence of fencesOf(file)) {
        for (const { text, no } of fence.lines) {
          for (const [quoted] of text.matchAll(/"(?:[^"\\]|\\.)*"/g)) {
            for (const [, name] of quoted.matchAll(/(?<!\$)\{([A-Za-z][A-Za-z0-9_-]*)\}/g)) {
              if (!MADE_BY_A_VERB.has(name)) found.push(`${file}:${no} {${name}}`);
            }
          }
        }
      }
    }
    assert.deepEqual(found, []);
  });

  // commands/gsd/quick.md is the contract that the model follows: each way that stops also ends the run.
  test('quick status: each paragraph that stops says that the run ends', () => {
    const text = splitLines(fs.readFileSync(path.join(ROOT, 'commands', 'gsd', 'quick.md'), 'utf-8')).join('\n');
    const from = text.indexOf('When SUBCMD=status and SLUG is set');
    const to = text.indexOf('When SUBCMD=resume:');
    assert.ok(from !== -1 && to > from, 'the status section is there');
    const stops = text.slice(from, to).split('\n\n').filter((paragraph) => /\bstop\b/i.test(paragraph));
    assert.ok(stops.length >= 2, `a failed lookup and a printed status both stop, found ${stops.length}`);
    assert.deepEqual(stops.filter((paragraph) => !/end the run/i.test(paragraph)), []);
  });
});
