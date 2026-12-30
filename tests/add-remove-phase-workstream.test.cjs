'use strict';

// #7117: add-phase and remove-phase passed `--ws` to `init.phase-op` only, so `phase.add` / `phase.remove` changed the
// root `.planning`. The workflows' own fences are RUN here, with the built CLI or with `gsd_run` stubbed to record argv.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('fast-check');
const { runHook } = require('./helpers/process-seam.cjs');
const { createSkipUnless, platformSkip } = require('./helpers/bash-probe.cjs');
const { posixBashSkip } = require('./helpers/posix-bash-gate.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const ROOT = path.join(__dirname, '..');
const TOOLS = path.join(ROOT, 'gsd-core', 'bin', 'gsd-tools.cjs');

function stepFence(workflow, step, nth = 0) {
  const text = fs.readFileSync(path.join(ROOT, 'gsd-core', 'workflows', workflow), 'utf-8');
  const open = text.indexOf(`<step name="${step}">`);
  const close = text.indexOf('</step>', open);
  assert.ok(open !== -1 && close > open, `${workflow} must have a ${step} step`);
  const lines = splitLines(text.slice(open, close));
  const hit = scanFencedBlocks(lines).filter((b) => b.closeLineIdx !== -1)[nth];
  assert.ok(hit, `${workflow} ${step} carries bash fence ${nth}`);
  return lines.slice(hit.openLineIdx + 1, hit.closeLineIdx).join('\n');
}

// `{description}` / `target` stand for what the model fills in; `$ARGUMENTS` is the typed text.
function script(gsdRun, fence, args) {
  return [gsdRun, fence.replace('$ARGUMENTS', () => args).replaceAll('{phase_number}', '4')].join('\n');
}

// Only the macOS lane provides zsh.
const ZSH_SKIP = posixBashSkip() || (process.platform !== 'darwin'
  ? platformSkip('zsh behavior tests run on the macOS lane')
  : createSkipUnless()('zsh'));

const sh = (source, cwd, env, interpreter = 'bash') => runHook('-c', [source], {
  interpreter, cwd, env: isolatedEnv({ home: cwd, override: env }),
});

const ROADMAP = ['# Roadmap', '', '## Milestone v1.0: m', '',
  ...['a', 'b', 'c'].flatMap((n, i) => [`### Phase ${i + 1}: ${n}`, '**Goal:** g', '**Depends on:** Nothing', ''])].join('\n');
const STATE = ['# State', '', 'Current Phase: 1', 'Total Phases: 3', ''].join('\n');

function seed(planning) {
  for (const [i, name] of ['a', 'b', 'c'].entries()) {
    const dir = path.join(planning, 'phases', `0${i + 1}-${name}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.gitkeep'), '');
  }
  fs.writeFileSync(path.join(planning, 'ROADMAP.md'), ROADMAP);
  fs.writeFileSync(path.join(planning, 'STATE.md'), STATE);
}

/** Every entry below `dir` with its content, leaving out `skip`. */
function snapshot(dir, skip, rel = '', out = {}) {
  for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    if (next === skip) continue;
    if (entry.isDirectory()) { out[`${next}/`] = ''; snapshot(dir, skip, next, out); } else out[next] = fs.readFileSync(path.join(dir, next), 'utf-8');
  }
  return out;
}

/** Run one fence with the built CLI against identical root and `foo` phases; returns what each scope holds before and after. */
function runReal(workflow, step, args, { nth = 0, env = {}, exitCode = 0 } = {}) {
  const dir = createTempDir('gsd-7117-');
  try {
    const planning = path.join(dir, '.planning');
    const foo = path.join(planning, 'workstreams', 'foo');
    seed(planning);
    seed(foo);
    const read = () => ({ root: snapshot(planning, 'workstreams'), foo: snapshot(foo) });
    const before = read();
    const res = sh(script('gsd_run() { node "$TOOLS" "$@"; }', stepFence(workflow, step, nth), args), dir, { TOOLS, ...env });
    assert.equal(res.exitCode, exitCode, `${res.stdout}\n${res.stderr}`);
    return { before, after: read() };
  } finally {
    cleanup(dir);
  }
}

/** Run one fence with `gsd_run` stubbed; returns the argv after `query <verb>`, or undefined when it never ran. */
function runStub(workflow, step, verb, args, { nth = 0, env = {} } = {}) {
  const dir = createTempDir('gsd-7117-');
  try {
    const log = path.join(dir, 'argv.log');
    const stub = `gsd_run() { if [ "$2" = ${verb} ]; then shift 2; printf '%s\\0' "$@" > "$ARGV"; fi; echo '{}'; }`;
    const res = sh(script(stub, stepFence(workflow, step, nth), args), dir, { ARGV: log, ...env });
    const argv = fs.existsSync(log) ? fs.readFileSync(log, 'utf-8').split('\0').slice(0, -1) : undefined;
    return { res, argv, files: fs.readdirSync(dir) };
  } finally {
    cleanup(dir);
  }
}

const addArgv = (args) => runStub('add-phase.md', 'add_phase', 'phase.add', args, { env: { description: args } }).argv;

const add = (args) => runReal('add-phase.md', 'add_phase', args, { env: { description: 'new thing' } });
// #7474: the fences read the phase number from the typed arguments, so none is preset here.
const remove = (args, nth) => runReal('remove-phase.md', 'execute_removal', args, { nth });

describe('#7117: adding and removing a phase stays in the named workstream', () => {
  test('--ws foo adds to foo only', () => {
    const { before, after } = add('--ws foo "new thing"');
    assert.deepEqual(after.root, before.root);
    assert.ok('phases/04-new-thing/' in after.foo, Object.keys(after.foo).join(' '));
    assert.match(after.foo['ROADMAP.md'], /### Phase 4: new thing$/m);
  });

  test('--ws foo removes from foo only, plain and --force', () => {
    for (const nth of [0, 1]) {
      const { before, after } = remove('--ws foo 3', nth);
      assert.deepEqual(after.root, before.root, `fence ${nth}`);
      assert.ok(!('phases/03-c/' in after.foo), `fence ${nth}`);
      assert.doesNotMatch(after.foo['ROADMAP.md'], /Phase 3: c/);
    }
  });

  test('without --ws the root changes and foo does not', () => {
    const added = add('"new thing"');
    assert.deepEqual(added.after.foo, added.before.foo);
    assert.ok('phases/04-new-thing/' in added.after.root);
    for (const nth of [0, 1]) {
      const removed = remove('3', nth);
      assert.deepEqual(removed.after.foo, removed.before.foo);
      assert.ok(!('phases/03-c/' in removed.after.root));
    }
  });

  test('the STATE.md step writes the roadmap evolution note to foo only', () => {
    const { before, after } = runReal('add-phase.md', 'update_project_state', '--ws foo "new thing"');
    assert.deepEqual(after.root, before.root);
    assert.match(after.foo['STATE.md'], /^- Phase 4 added: new thing$/m);
  });

  test('the commit after removal takes the workstream directory, or .planning/ without --ws', () => {
    for (const [args, expected, target = '3'] of [
      ['--ws foo 3', ['.planning/workstreams/foo/']],
      ['3', ['.planning/']],
      // foo holds 02-b, 03-c, 03-d: after removing 2, two directories answer to phase 2.
      ['--ws foo 2', ['.planning/workstreams/foo/'], '2'],
    ]) {
      const dir = createTempDir('gsd-7117-');
      try {
        const planning = path.join(dir, '.planning');
        for (const scope of [planning, path.join(planning, 'workstreams', 'foo'), path.join(planning, 'workstreams', 'bar')]) seed(scope);
        if (target === '2') {
          const phases = path.join(planning, 'workstreams', 'foo', 'phases');
          cleanup(path.join(phases, '01-a'));
          fs.mkdirSync(path.join(phases, '03-d'));
          fs.writeFileSync(path.join(phases, '03-d', '.gitkeep'), '');
        }
        const source = [
          'git init -q && git add -A && git commit -qm base || exit 9',
          'echo x > .planning/unrelated.md; echo x >> .planning/workstreams/bar/STATE.md',
          script('gsd_run() { node "$TOOLS" "$@"; }', stepFence('remove-phase.md', 'execute_removal'), args),
          script('gsd_run() { node "$TOOLS" "$@"; }', stepFence('remove-phase.md', 'commit'), args)
            .replace('{original-phase-name}', 'c'),
          'git -c core.quotepath=false show --name-only --format= HEAD > committed.txt',
          'git log -1 --format=%s > subject.txt',
        ].join('\n');
        const res = sh(source, dir, {
          TOOLS, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test',
          GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test',
        });
        assert.equal(res.exitCode, 0, `${res.stdout}\n${res.stderr}`);
        const committed = splitLines(fs.readFileSync(path.join(dir, 'committed.txt'), 'utf-8')).filter(Boolean);
        assert.ok(committed.length > 0, res.stdout);
        assert.ok(committed.every((f) => expected.some((prefix) => f.startsWith(prefix))), committed.join(' '));
        assert.equal(fs.readFileSync(path.join(dir, 'subject.txt'), 'utf-8').trim(), `chore: remove phase ${target} (c)`);
        if (args === '3') assert.ok(committed.includes('.planning/unrelated.md'), committed.join(' '));
      } finally {
        cleanup(dir);
      }
    }
  });

  for (const [interpreter, skip] of [['bash', posixBashSkip()], ['zsh', ZSH_SKIP]]) {
    test(`the removed phase's name reaches the commit message as text (${interpreter})`, { skip }, () => {
      const name = 'say $(touch pwned) `touch pwned` $x "q" it\'s';
      const dir = createTempDir('gsd-7117-');
      try {
        const log = path.join(dir, 'argv.log');
        const stub = 'gsd_run() { shift 2; printf \'%s\\0\' "$@" > "$ARGV"; }';
        const fence = stepFence('remove-phase.md', 'commit').replace('{original-phase-name}', () => name);
        const res = sh(script(stub, fence, '3'), dir, { ARGV: log }, interpreter);
        assert.equal(res.exitCode, 0, `${res.stdout}\n${res.stderr}`);
        assert.equal(fs.readFileSync(log, 'utf-8').split('\0')[0], `chore: remove phase 3 (${name})`);
        assert.deepEqual(fs.readdirSync(dir), ['argv.log']);
      } finally {
        cleanup(dir);
      }
    });
  }

  test('the STATE.md step without --ws writes the note to the root only', () => {
    const { before, after } = runReal('add-phase.md', 'update_project_state', '"new thing"');
    assert.deepEqual(after.foo, before.foo);
    assert.match(after.root['STATE.md'], /^- Phase 4 added: new thing$/m);
  });

  test('a --ws without a name is refused before removal writes anything', () => {
    for (const args of ['3 --ws=', '3 --ws']) {
      for (const nth of [0, 1]) {
        const { before, after } = runReal('remove-phase.md', 'execute_removal', args, { nth, exitCode: 1 });
        assert.deepEqual(after, before, `${args} fence ${nth}`);
      }
    }
  });

  // #7474: the number comes out of the typed text only when it is shaped like one.
  for (const [interpreter, skip] of [['bash', posixBashSkip()], ['zsh', ZSH_SKIP]]) {
    test(`remove-phase reads the phase number from the arguments and refuses anything else (${interpreter})`, { skip }, () => {
      const stub = `gsd_run() { if [ "$2" = phase.remove ]; then shift 2; printf '%s\\0' "$@" > "$ARGV"; fi; echo '{}'; }`;
      const removal = (args, nth) => {
        const dir = createTempDir('gsd-7474-');
        try {
          const log = path.join(dir, 'argv.log');
          const res = sh(script(stub, stepFence('remove-phase.md', 'execute_removal', nth), args), dir, { ARGV: log }, interpreter);
          const argv = fs.existsSync(log) ? fs.readFileSync(log, 'utf-8').split('\0').slice(0, -1) : undefined;
          return { res, argv, files: fs.readdirSync(dir) };
        } finally {
          cleanup(dir);
        }
      };
      for (const nth of [0, 1]) {
        const force = nth === 1 ? ['--force'] : [];
        for (const [args, expected] of [
          ['3', ['3']],
          ['16.1', ['16.1']],
          ['--force 3', ['3']],
          ['3 --ws foo', ['--ws=foo', '3']],
          ['--ws=foo 3', ['--ws=foo', '3']],
          ['"3"', ['3']],
          ["'3'", ['3']],
        ]) {
          const { res, argv } = removal(args, nth);
          assert.equal(res.exitCode, 0, `${args}: ${res.stderr}`);
          assert.deepEqual(argv, [...expected, ...force], `${args} fence ${nth}`);
        }
        // No word left: the number is required. A word of another shape is named in the error.
        for (const [args, shown] of [
          ['', 'ERROR: Phase number required'], ['--ws foo', 'ERROR: Phase number required'],
          ['#5', '#5'], ['5,', '5,'], ['5: do it', '5:'], ['5$(touch pwned)', '5$(touch'],
          ['5`touch pwned`', '5`touch'], ['5;touch pwned', '5;touch'], ['../3', '../3'],
        ]) {
          const { res, argv, files } = removal(args, nth);
          assert.equal(res.exitCode, 1, `${args} fence ${nth}: ${res.stdout}`);
          assert.ok(res.stderr.includes(shown), `${args}: ${res.stderr}`);
          assert.equal(argv, undefined, args);
          assert.deepEqual(files, [], args);
        }
      }
    });
  }

  test('a --ws typed inside the quotes leaves no stray quote', () => {
    for (const args of ['"new thing --ws foo"', "'new thing --ws foo'"]) {
      assert.deepEqual(addArgv(args), ['--ws=foo', 'new thing'], args);
      const { after } = runReal('add-phase.md', 'update_project_state', args);
      assert.match(after.foo['STATE.md'], /^- Phase 4 added: new thing$/m, args);
    }
    assert.deepEqual(addArgv('--ws foo say "hi"'), ['--ws=foo', 'say "hi"']);
  });

  test('a quote that belongs to the text is kept with --ws', () => {
    for (const [args, desc] of [
      ["--ws foo Support the users'", "Support the users'"],
      ['--ws foo Widen to 12"', 'Widen to 12"'],
      ["--ws foo 'twas broken", "'twas broken"],
      ['"Support the users\'" --ws foo', "Support the users'"],
    ]) {
      assert.deepEqual(addArgv(args), ['--ws=foo', desc], args);
      const note = runStub('add-phase.md', 'update_project_state', 'state.add-roadmap-evolution', args).argv;
      assert.equal(note.at(-1), desc, args);
    }
  });

  test('a typed --ws is never part of the description, before or after it', () => {
    for (const args of ['--ws foo "new thing"', '"new thing" --ws foo', '--ws=foo new thing', 'new thing --ws\tfoo', '--ws "foo" new thing']) {
      assert.deepEqual(addArgv(args), ['--ws=foo', 'new thing'], args);
    }
    assert.deepEqual(addArgv('"new thing"'), ['new thing']);
  });

  test('quotes, $x and a backtick in the description are taken as text', () => {
    const desc = 'say "hi" to $x and `touch pwned` $(touch pwned)';
    const { argv, files } = runStub('add-phase.md', 'add_phase', 'phase.add', `--ws foo ${desc}`);
    assert.deepEqual(argv, ['--ws=foo', desc]);
    assert.ok(!files.includes('pwned'), files.join(' '));
  });

  test('an empty description or a --ws without a name is refused before phase.add runs', () => {
    for (const args of ['', '--ws foo', '""', 'new thing --ws', 'new thing --ws= x', 'new thing --ws -x']) {
      const { res, argv } = runStub('add-phase.md', 'add_phase', 'phase.add', args);
      assert.equal(res.exitCode, 1, args);
      assert.equal(argv, undefined, args);
    }
  });

  test('property: --ws at any word boundary leaves the other words as the description', () => {
    fc.assert(fc.property(
      fc.array(fc.stringMatching(/^[A-Za-z][A-Za-z0-9]{0,8}$/), { minLength: 1, maxLength: 4 }),
      fc.nat(4),
      (words, at) => {
        const typed = [...words];
        typed.splice(Math.min(at, words.length), 0, '--ws team1');
        assert.deepEqual(addArgv(typed.join(' ')), ['--ws=team1', words.join(' ')]);
      },
    ), { seed: 7117, numRuns: 20 });
  });
});
