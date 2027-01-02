'use strict';

// #7879: the shell verdicts of execute-phase are verbs. Each prints block, reason and message, or its own facts.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const fc = require('./helpers/fast-check-setup.cjs');
const { createTempDir, cleanup, TOOLS_PATH } = require('./helpers.cjs');
const { runNode } = require('./helpers/process-seam.cjs');
const { cli, ok, environment, project, git, commit, start, record, summary } = require('./helpers/execute-run.cjs');

const gate = (p, args) => ok(p.dir, ['check', ...args]);
const started = (t, options, text) => {
  const p = project(t, options);
  return { ...p, run: start(p.dir, text ?? p.phase).run };
};
const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

describe('#7879: wave state', () => {
  test('failures are counted across waves and gates, and the test gate reads only its own wave', (t) => {
    const p = started(t);
    const wave = (n, ...args) => ok(p.dir, ['run', 'wave', '--run', p.run, '--wave', String(n), ...args]);
    assert.equal(wave(1).failure_count, 0);
    wave(1, '--failure', 'install');
    wave(1, '--failure', 'build');
    wave(2, '--failure', 'test');
    wave(2, '--failure', 'test');
    assert.equal(wave(1).failure_count, 4);
    assert.deepEqual(wave(1).failures, ['install', 'build']);
    assert.deepEqual(wave(2).failures, ['test', 'test']);
  });

  test('the head before the merge belongs to its wave only', (t) => {
    const p = started(t);
    const head = git(p.dir, ['rev-parse', 'HEAD']).stdout.trim();
    ok(p.dir, ['run', 'wave', '--run', p.run, '--wave', '1', '--mark-merge']);
    assert.equal(ok(p.dir, ['run', 'wave', '--run', p.run, '--wave', '1']).head_before_merge, head);
    assert.equal(ok(p.dir, ['run', 'wave', '--run', p.run, '--wave', '2']).head_before_merge, null);
  });

  const stored = (p, n) => record(p.planning, p.run).state.waves[String(n)];

  test('an install failure sets the mark and consumes the head; a pass clears both and keeps the count', (t) => {
    const p = started(t);
    const wave = (...args) => ok(p.dir, ['run', 'wave', '--run', p.run, '--wave', '1', ...args]);
    wave('--mark-merge');
    wave('--failure', 'install');
    assert.equal(Boolean(stored(p, 1).install_failed), true);
    assert.equal(wave().head_before_merge, null);
    wave('--installed');
    assert.equal(Boolean(stored(p, 1).install_failed), false);
    assert.equal(wave().failure_count, 1);
    // One recorded head serves one gate.
    wave('--mark-merge');
    wave('--installed');
    assert.equal(wave().head_before_merge, null);
    assert.equal(wave().failure_count, 1);
  });

  test('--installed with --failure is refused and records nothing', (t) => {
    const p = started(t);
    const wave = (...args) => cli(p.dir, ['run', 'wave', '--run', p.run, '--wave', '1', ...args]);
    for (const failure of ['install', 'build', 'test']) {
      const result = wave('--installed', '--failure', failure);
      assert.notEqual(result.exitCode, 0, result.stdout);
      assert.match(result.stderr, /--installed/);
    }
    assert.equal(wave().json.failure_count, 0);
  });

  test('two runs in one checkout keep their own counts', (t) => {
    const p = started(t);
    const other = start(p.dir, '01').run;
    ok(p.dir, ['run', 'wave', '--run', p.run, '--wave', '1', '--failure', 'build']);
    assert.equal(ok(p.dir, ['run', 'wave', '--run', other, '--wave', '1']).failure_count, 0);
  });
});

describe('#7879: safe resume', () => {
  const ask = (p) => gate(p, ['safe-resume', '--run', p.run, '--plan', '01-01']);

  test('no commits passes; commits without a SUMMARY block; commits with a SUMMARY pass', (t) => {
    const p = started(t);
    assert.equal(ask(p).block, false);
    commit(p.dir, 'feat(01-01): half done');
    const blocked = ask(p);
    assert.equal(blocked.block, true);
    assert.match(blocked.message, /SUMMARY/);
    summary(p.phaseDir, '01-01');
    assert.equal(ask(p).block, false);
  });

  // The gate of today reads the commits that are reachable from the branch of the orchestrator.
  test('a linked worktree without commits, and one with unmerged commits and no SUMMARY, pass', (t) => {
    const p = started(t);
    const holder = createTempDir('gsd-7879-wt-');
    t.after(() => cleanup(holder));
    const tree = path.join(holder, 'agent');
    git(p.dir, ['worktree', 'add', '-q', '-b', 'worktree-agent-1', tree]);
    assert.equal(ask(p).block, false);
    commit(tree, 'feat(01-01): half done');
    assert.equal(ask(p).block, false);
    git(p.dir, ['merge', '-q', '--no-ff', '-m', 'chore: merge', 'worktree-agent-1']);
    assert.equal(ask(p).block, true, 'merged commits without a SUMMARY block');
  });

  test('commits before the last milestone tag do not count; an unpadded scope does', (t) => {
    const p = started(t);
    commit(p.dir, 'feat(01-01): of an earlier milestone');
    git(p.dir, ['tag', '-a', 'v1.0.0', '-m', 'close']);
    assert.equal(ask(p).block, false);
    commit(p.dir, 'feat(1-1): unpadded, this milestone');
    assert.equal(ask(p).block, true);
  });

  test('an answer that cannot be read blocks', (t) => {
    const p = started(t, { git: false });
    const answer = ask(p);
    assert.equal(answer.block, true, JSON.stringify(answer));
    assert.match(answer.message, /could not/i);
  });
});

describe('#7879: blocking anti-patterns and phase todos', () => {
  test('init.execute-phase lists a .continue-here only when it has a blocking row', (t) => {
    const p = started(t);
    const file = path.join(p.phaseDir, '.continue-here.md');
    const table = (severity) => `## Critical Anti-Patterns\n\n| pattern | severity |\n|---|---|\n| x | ${severity} |\n`;
    const listed = () => ok(p.dir, ['init', 'execute-phase', '--run', p.run]).blocking_anti_pattern_files;
    assert.deepEqual(listed(), []);
    write(file, table('advisory'));
    assert.deepEqual(listed(), []);
    write(file, table('blocking'));
    assert.deepEqual(listed().map((f) => path.basename(f)), ['.continue-here.md']);
  });

  test('todos of this phase move to completed, others stay', (t) => {
    const p = started(t);
    const pending = path.join(p.planning, 'todos', 'pending');
    write(path.join(pending, 'mine.md'), '---\nresolves_phase: 1\n---\nx\n');
    write(path.join(pending, 'padded.md'), '---\nresolves_phase: "01"\n---\nx\n');
    write(path.join(pending, 'other.md'), '---\nresolves_phase: 2\n---\nx\n');
    commit(p.dir, 'chore: todos');
    const answer = ok(p.dir, ['todos', 'close-phase', '--phase', '01']);
    assert.deepEqual([...answer.closed].sort(), ['mine.md', 'padded.md']);
    assert.deepEqual(fs.readdirSync(pending), ['other.md']);
    assert.deepEqual(fs.readdirSync(path.join(p.planning, 'todos', 'completed')).sort(), ['mine.md', 'padded.md']);
  });

  // #2576: both sides of the comparison are normalized; a blank or unreadable value matches no phase.
  for (const [phase, matches, others] of [
    ['05', ['5', '05', '"5"', '"05"'], ['50', '', 'abc']],
    ['04.1', ['4.1', '04.1'], ['4', '41']],
    ['03A', ['3A', '03A'], ['3', '3B']],
    ['00', ['0', '00'], ['', '10']],
    ['12', ['12', '012'], ['2', '1']],
  ]) {
    test(`phase ${phase} closes resolves_phase ${matches.join(', ')} and no other`, (t) => {
      const p = started(t);
      const pending = path.join(p.planning, 'todos', 'pending');
      for (const [kind, values] of [['yes', matches], ['no', others]]) {
        values.forEach((value, i) => write(path.join(pending, `${kind}-${i}.md`), `---\nresolves_phase: ${value}\n---\nx\n`));
      }
      commit(p.dir, 'chore: todos');
      const answer = ok(p.dir, ['todos', 'close-phase', '--phase', phase]);
      assert.deepEqual([...answer.closed].sort(), matches.map((_, i) => `yes-${i}.md`));
      assert.deepEqual(fs.readdirSync(pending).sort(), others.map((_, i) => `no-${i}.md`));
    });
  }
});

describe('#7879: the orchestrator root', () => {
  const ask = (cwd) => ok(cwd, ['check', 'orchestrator-root', '--run', start(cwd, '01').run]);

  test('the main checkout passes, also through a symlinked folder', (t) => {
    const p = project(t);
    assert.equal(ask(p.dir).block, false);
    const holder = createTempDir('gsd-7879-link-');
    t.after(() => cleanup(holder));
    const link = path.join(holder, 'link');
    fs.symlinkSync(p.dir, link, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(ask(link).block, false);
  });

  test('an agent worktree blocks and reports the stranded commits and changes (#1856)', (t) => {
    const p = project(t);
    git(p.dir, ['checkout', '-q', '-b', 'worktree-agent-a1']);
    commit(p.dir, 'feat: one');
    commit(p.dir, 'feat: two');
    write(path.join(p.dir, 'loose.txt'), 'x\n');
    const answer = ask(p.dir);
    assert.equal(answer.block, true);
    assert.match(answer.message, /worktree-agent-a1/);
    assert.match(answer.message, /2 commit/);
    assert.match(answer.message, /uncommitted/i);
    assert.match(answer.message, /cherry-pick|git merge/);
  });
});

describe('#7879: sequential dispatch', () => {
  const ask = (p) => ok(p.dir, ['check', 'sequential-dispatch', '--run', start(p.dir, '01').run]);

  test('a protected branch blocks; a phase branch and a detached HEAD do not', (t) => {
    const p = project(t);
    git(p.dir, ['checkout', '-q', '-B', 'main']);
    assert.equal(ask(p).block, true);
    write(path.join(p.planning, 'config.json'), JSON.stringify({ git: { allow_default_branch_commits: true } }));
    assert.equal(ask(p).block, false);
    write(path.join(p.planning, 'config.json'), '{}');
    git(p.dir, ['checkout', '-q', '-b', 'phase-01-x']);
    assert.equal(ask(p).block, false);
    git(p.dir, ['checkout', '-q', '--detach']);
    assert.equal(ask(p).block, false);
  });

  // quick.md and execute-plan.md hand the step to a caller that has no run.
  test('without --run the check answers, bare and for the workstream of --ws', (t) => {
    const p = project(t);
    git(p.dir, ['checkout', '-q', '-B', 'main']);
    write(path.join(p.planning, 'workstreams', 'a', 'config.json'), JSON.stringify({ git: { allow_default_branch_commits: true } }));
    assert.equal(ok(p.dir, ['check', 'sequential-dispatch']).block, true);
    assert.equal(ok(p.dir, ['check', 'sequential-dispatch', '--ws', 'a']).block, false);
  });
});

describe('#7879: submodule paths of a plan', () => {
  const frontmatter = (files) => `---\nwave: 1\nfiles_modified: [${files.join(', ')}]\n---\n# Plan\n`;

  for (const [label, files, isolated] of [
    ['inside', ['vendor/foo/a.c'], false],
    ['the submodule itself', ['./vendor/foo/'], false],
    ['above', ['vendor'], false],
    ['a glob above', ['vendor/**/*.c'], false],
    ['beside', ['vendor/foobar/a.c'], true],
    ['elsewhere', ['src/a.c'], true],
    ['unknown paths', [], false],
  ]) {
    test(`a plan path ${label} of the submodule: worktree isolation ${isolated ? 'stays' : 'is off'}`, (t) => {
      const p = started(t, { planBody: frontmatter(files) });
      write(path.join(p.dir, '.gitmodules'), '[submodule "f"]\n\tpath = vendor/foo\n\turl = ./f\n');
      assert.equal(gate(p, ['plan-isolation', '--run', p.run, '--plan', '01-01']).use_worktrees, isolated);
    });
  }
});

describe('#7879: a plan that the index does not give', () => {
  for (const submodule of [false, true]) {
    test(`check plan-isolation blocks it${submodule ? ', also with .gitmodules' : ''}`, (t) => {
      const p = started(t);
      if (submodule) write(path.join(p.dir, '.gitmodules'), '[submodule "f"]\n\tpath = vendor/foo\n\turl = ./f\n');
      const ask = () => gate(p, ['plan-isolation', '--run', p.run, '--plan', '01-09']);
      assert.deepEqual([ask().block, ask().reason, ask().use_worktrees], [true, 'plan-not-indexed', false]);
      cleanup(p.phaseDir);
      assert.deepEqual([ask().block, ask().reason], [true, 'plan-index-error']);
    });
  }

  test('check plan-isolation blocks it with worktrees off too', (t) => {
    const p = started(t);
    const args = ['plan-isolation', '--run', p.run, '--plan', '01-09', '--use-worktrees', 'false'];
    assert.deepEqual([gate(p, args).block, gate(p, args).reason], [true, 'plan-not-indexed']);
    const off = started(t, { config: { workflow: { use_worktrees: false } } });
    assert.equal(gate(off, ['plan-isolation', '--run', off.run, '--plan', '01-09']).block, true);
  });
});

describe('#7879: the branch name of a printed command', () => {
  test('a name with characters that a shell reads stands in quotes', (t) => {
    const p = project(t);
    git(p.dir, ['checkout', '-q', '-b', 'worktree-agent-$(a)']);
    commit(p.dir, 'feat: one');
    const answer = ok(p.dir, ['check', 'orchestrator-root', '--run', start(p.dir, '01').run]);
    assert.ok(answer.message.includes("git merge --no-ff 'worktree-agent-$(a)'"), answer.message);
  });
});

describe('#7879: the executor prompt file', () => {
  const ask = (p) => gate(p, ['executor-prompt', '--run', p.run, '--plan', '01-01']);
  const create = (p) => gate(p, ['executor-prompt', '--create', '--run', p.run, '--plan', '01-01']).prompt_file;
  const GOOD = '<required_reading>\nx\n</required_reading>\nreport skipped_gitignored\n';

  test('a good file is read and removed', (t) => {
    const p = started(t);
    const file = create(p);
    fs.writeFileSync(file, GOOD);
    const answer = ask(p);
    assert.equal(answer.block, false);
    assert.equal(answer.prompt, GOOD);
    assert.equal(fs.existsSync(file), false);
  });

  // The step reads the text with `--pick prompt`, which leaves the message of a refusal out of standard output.
  test('a refusal stands on standard error too, so a call with --pick prompt shows it', (t) => {
    const p = started(t);
    const res = cli(p.dir, ['check', 'executor-prompt', '--run', p.run, '--plan', '01-01', '--pick', 'prompt']);
    assert.match(res.stderr, /no executor prompt file/);
  });

  for (const [label, content, message] of [
    ['empty', '', /empty/],
    ['a NUL byte', `${GOOD}\0`, /NUL byte/],
    ['no required reading', 'skipped_gitignored', /required-reading contract/],
    ['no skip semantics', '<required_reading>', /gitignored-planning skip semantics/],
    ['an inline placeholder left', `${GOOD}Inline the actual contents`, /compose-time placeholder/],
    ['the skills marker left', `${GOOD}\${AGENT_SKILLS}`, /AGENT_SKILLS/],
    ['the TDD marker left', `${GOOD}\${TDD_APPLICABLE}`, /TDD_APPLICABLE/],
  ]) {
    test(`a file with ${label} stops with the message of today and is removed`, (t) => {
      const p = started(t);
      const file = create(p);
      fs.writeFileSync(file, content);
      const answer = ask(p);
      assert.equal(answer.block, true);
      assert.match(answer.message, message);
      assert.equal(fs.existsSync(file), false);
    });
  }

  test('a missing file and two files stop, and both are removed', (t) => {
    const p = started(t);
    const file = create(p);
    fs.unlinkSync(file);
    const missing = ask(p);
    assert.equal(missing.block, true);
    assert.match(missing.message, /no executor prompt file, or more than one/);
    const first = create(p);
    const second = first.replace(/.{6}$/, 'zzzzzz');
    fs.writeFileSync(first, GOOD);
    fs.writeFileSync(second, GOOD);
    const two = ask(p);
    assert.equal(two.block, true);
    assert.match(two.message, /no executor prompt file, or more than one/);
    assert.deepEqual([fs.existsSync(first), fs.existsSync(second)], [false, false]);
  });

  // The cases below held for the shell of the step (#5531, #7473).
  test('any text comes back as written: quotes, $(...), backticks, CRLF, a BOM, a closing tag, trailing newlines', (t) => {
    const p = started(t);
    const marker = path.join(p.dir, 'ran');
    const pieces = ["'", '"', '\\', `$(touch ${marker})`, `\`touch ${marker}\``, '$HOME', '${x}', '\n', '\r\n', '\n</success_criteria>\n', 'a', ' ', '\u00fc', '\ufeff'];
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...pieces), { maxLength: 12 }), (parts) => {
        const text = `${GOOD}${parts.join('')}`;
        fs.writeFileSync(create(p), text);
        assert.equal(ask(p).prompt, text);
        assert.equal(fs.existsSync(marker), false);
      }),
      { numRuns: 8, includeErrorInReport: true, examples: [[pieces]] },
    );
  });

  test('a prompt larger than a pipe buffer comes back whole', (t) => {
    const p = started(t);
    const text = `${GOOD}${'x'.repeat(200 * 1024)}\n`;
    fs.writeFileSync(create(p), text);
    assert.equal(ask(p).prompt, text);
  });

  for (const [label, plant] of [
    ['a directory', (file) => fs.mkdirSync(file)],
    ['a symlink', (file, target) => fs.symlinkSync(target, file)],
  ]) {
    test(`${label} with the name of the prompt file is no prompt file: the check stops and removes it`, { skip: process.platform === 'win32' && label === 'a symlink' && 'a file symlink needs a privilege on Windows' }, (t) => {
      const p = started(t);
      const file = create(p);
      const target = path.join(p.dir, 'elsewhere.txt');
      fs.writeFileSync(target, `${GOOD}text that must not reach the executor\n`);
      fs.unlinkSync(file);
      plant(file, target);
      const answer = ask(p);
      assert.equal(answer.block, true);
      assert.match(answer.message, /no executor prompt file, or more than one/);
      assert.throws(() => fs.lstatSync(file), { code: 'ENOENT' });
      assert.equal(fs.existsSync(target), true, 'the link target stays');
    });
  }

  test('create removes the leftover of its plan and files that are over a day old, and keeps the rest', (t) => {
    const p = started(t);
    const first = create(p);
    const stem = first.slice(0, -6);
    const minutesAgo = (file, minutes) => {
      fs.writeFileSync(file, GOOD);
      const when = new Date(Date.now() - minutes * 60 * 1000);
      fs.utimesSync(file, when, when);
      return file;
    };
    const folder = path.dirname(first);
    const other = path.join(folder, 'gsd-executor-prompt-another-run');
    const over = minutesAgo(`${other}-old111`, 1441);
    const under = minutesAgo(`${other}-new222`, 1439);
    const nearMisses = [`${stem}abcde`, `${stem}abcdefg`].map((file) => minutesAgo(file, 0));
    const unrelated = minutesAgo(path.join(folder, 'notes.txt'), 2880);
    const second = create(p);
    assert.equal(fs.existsSync(first), false, 'the leftover of this plan');
    assert.equal(fs.existsSync(over), false, 'over a day old');
    assert.deepEqual([under, ...nearMisses, unrelated, second].map((file) => fs.existsSync(file)), [true, true, true, true, true]);
  });

  test('a .claude folder that is a symlink is followed; a .claude that is a file gives no prompt file', { skip: process.platform === 'win32' && 'a symlink needs a privilege on Windows' }, (t) => {
    const p = started(t);
    const dot = path.join(p.dir, '.claude');
    const target = path.join(p.dir, 'elsewhere');
    fs.mkdirSync(target);
    cleanup(dot);
    fs.symlinkSync(target, dot);
    const file = create(p);
    assert.equal(path.dirname(fs.realpathSync(file)), fs.realpathSync(target));
    fs.writeFileSync(file, GOOD);
    assert.equal(ask(p).prompt, GOOD);
    fs.unlinkSync(dot);
    fs.writeFileSync(dot, 'a file where the folder is expected');
    const refused = cli(p.dir, ['check', 'executor-prompt', '--create', '--run', p.run, '--plan', '01-01']);
    assert.equal(refused.json?.prompt_file, undefined, refused.stdout);
  });
});

describe('#7879: the regression gate', () => {
  const run = (p) => gate(p, ['regression-gate', '--run', p.run]);
  const collect = (p, files) => ok(p.dir, ['run', 'test-files', '--run', p.run, '--stdin'], { input: `${files.join('\n')}\n` });
  const withConfig = (t, workflow) => started(t, { config: { workflow } });

  test('a configured command runs, and its status is the answer', (t) => {
    const green = run(withConfig(t, { test_command: 'node -e "process.exit(0)"' }));
    assert.deepEqual([green.block, green.exit_code], [false, 0]);
    const red = run(withConfig(t, { test_command: 'node -e "process.exit(3)"' }));
    assert.deepEqual([red.block, red.exit_code], [true, 3]);
  });

  test('without a command the Makefile test target is detected', (t) => {
    const p = started(t);
    write(path.join(p.dir, 'Makefile'), 'test:\n\t@true\n');
    assert.equal(run(p).command, 'make test');
  });

  test('a Python project runs pytest on the collected files only, and nothing when none was collected', (t) => {
    const p = started(t);
    write(path.join(p.dir, 'pyproject.toml'), '');
    assert.equal(run(p).command, 'true');
    collect(p, ['tests/test_a.py', 'tests/test_b.py']);
    assert.equal(run(p).command, 'python -m pytest -q --tb=short -- tests/test_a.py tests/test_b.py');
    assert.deepEqual(record(p.planning, p.run).state.test_files, ['tests/test_a.py', 'tests/test_b.py']);
    // A new collection replaces the list: nothing left of an earlier one is run.
    collect(p, []);
    assert.equal(run(p).command, 'true');
  });

  test('prior-verifications clears an earlier collection: only a fresh collection after it runs pytest', (t) => {
    const p = started(t);
    write(path.join(p.dir, 'pyproject.toml'), '');
    collect(p, ['tests/old.py']);
    gate(p, ['prior-verifications', '--run', p.run]);
    assert.deepEqual(record(p.planning, p.run).state?.test_files ?? [], []);
    assert.equal(run(p).command, 'true');
    collect(p, ['tests/test_a.py']);
    assert.equal(run(p).command, 'python -m pytest -q --tb=short -- tests/test_a.py');
  });

  test('a collected test file with shell metacharacters or whitespace is refused before it reaches a shell', (t) => {
    const p = started(t);
    write(path.join(p.dir, 'pyproject.toml'), '');
    // A prior valid collection must not survive a refused one: the gate runs no stale list.
    collect(p, ['tests/valid.py']);
    assert.equal(run(p).command, 'python -m pytest -q --tb=short -- tests/valid.py');
    for (const bad of ['tests/test_a.py & calc', 'tests/my test.py', 'tests/$(touch ran).py', 'tests/a.py;id', 'tests/a.py|id']) {
      const result = cli(p.dir, ['run', 'test-files', '--run', p.run, '--stdin'], { input: `${bad}\n` });
      assert.notEqual(result.exitCode, 0, bad);
      assert.match(result.stderr, /not a test file name/, bad);
      assert.deepEqual(record(p.planning, p.run).state?.test_files ?? [], [], bad);
      assert.equal(run(p).command, 'true', bad);
    }
  });

  test('check regression-gate refuses --quick and --quick-modes in command position, but not --quick-id or a later check word', (t) => {
    const p = started(t);
    for (const args of [['check', 'regression-gate', '--run', p.run, '--quick', '1'], ['check.regression-gate', '--run', p.run, '--quick-modes=full']]) {
      const result = runNode([TOOLS_PATH, '--json-errors', ...args], { cwd: p.dir, env: environment() });
      assert.notEqual(result.exitCode, 0, result.stdout);
      assert.match(result.stderr, /does not answer for a quick task/, result.stderr);
    }
    const quickId = runNode([TOOLS_PATH, '--json-errors', 'check', 'regression-gate', '--run', p.run, '--quick-id', '1'], { cwd: p.dir, env: environment() });
    assert.notEqual(quickId.exitCode, 0);
    assert.doesNotMatch(quickId.stderr, /does not answer for a quick task/, quickId.stderr);
    const later = runNode([TOOLS_PATH, '--json-errors', 'config-get', 'check.regression-gate', '--quick', '1'], { cwd: p.dir, env: environment() });
    assert.doesNotMatch(later.stderr, /does not answer for a quick task/, later.stderr);
  });

  test('a timeout is reported as aborted', (t) => {
    const p = withConfig(t, { test_command: 'node -e "process.exit(124)"' });
    const answer = run(p);
    assert.deepEqual([answer.block, answer.exit_code], [true, 124]);
    assert.match(answer.message, /REGRESSION GATE ABORTED/);
    assert.match(answer.message, /watch\/dev mode/);
    assert.match(answer.message, /workflow\.test_gate_timeout/);
  });

  test('the command is normalized to one run before it is run', (t) => {
    // #1857: the runner token gets `run`; echo keeps the fixture free of a runner.
    const answer = run(withConfig(t, { test_command: 'echo vitest' }));
    assert.deepEqual([answer.command, answer.exit_code], ['echo vitest run', 0]);
  });

  test('a package.json project runs the test script with its own package manager', { skip: process.platform === 'win32' ? 'a shell stub stands in for pnpm' : false }, (t) => {
    const p = started(t);
    const manifest = path.join(p.dir, 'package.json');
    write(manifest, JSON.stringify({ scripts: { test: 'node -e 0' } }));
    assert.equal(run(p).command, 'npm test');
    const bin = createTempDir('gsd-7879-bin-');
    t.after(() => cleanup(bin));
    write(path.join(bin, 'pnpm'), '#!/bin/sh\nexit 0\n');
    fs.chmodSync(path.join(bin, 'pnpm'), 0o755);
    write(manifest, JSON.stringify({ packageManager: 'pnpm@9.0.0' }));
    const answer = ok(p.dir, ['check', 'regression-gate', '--run', p.run], { env: { PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
    assert.deepEqual([answer.command, answer.exit_code], ['pnpm test', 0]);
  });
});

describe('#7879: a predicate hook gate', () => {
  test('a capability that the registry does not list at the point blocks nothing and is named', (t) => {
    const p = started(t);
    const result = cli(p.dir, ['check', 'hook-gate', '--point', 'execute:pre', '--cap', 'no-such-capability', '--run', p.run]);
    assert.notEqual(result.exitCode, 0, result.stdout);
    assert.match(result.stderr, /no-such-capability/);
  });
});

describe('#7879: the gates that run a command are verbs of gsd_exec', () => {
  for (const verb of [['hook-gate', '--point', 'execute:pre', '--cap', 'beads'], ['regression-gate']]) {
    test(`check ${verb[0]} through gsd-tools.cjs exits 2, names gsd_exec and runs nothing`, (t) => {
      const command = 'node -e "require(\'fs\').writeFileSync(\'ran.marker\', \'\')"';
      const p = started(t, { config: { workflow: { test_command: command } } });
      const result = runNode([TOOLS_PATH, '--json-errors', 'check', ...verb, '--run', p.run], { cwd: p.dir, env: environment() });
      assert.equal(result.exitCode, 2, result.stderr);
      assert.match(result.stderr, /gsd_exec/);
      assert.equal(fs.existsSync(path.join(p.dir, 'ran.marker')), false);
    });
  }
});

describe('#7879: a predicate of the registry', () => {
  /** A global overlay capability with one predicate gate at execute:pre. The predicate is not passed by the caller. */
  function overlay(t, {
    onError = 'halt',
    predicate = { kind: 'artifact-frontmatter-equals', artifact: 'BEADS.md', field: 'blocking_open', equals: 0 },
  } = {}) {
    const home = createTempDir('gsd-7879-home-');
    t.after(() => cleanup(home));
    write(path.join(home, '.gsd', 'capabilities', 'beads', 'capability.json'), JSON.stringify({
      id: 'beads', title: 'Beads', version: '1.0.0', role: 'feature', tier: 'full', description: 'fixture',
      engines: { gsd: '>=1.7.0' }, requires: [], runtimeCompat: { supported: ['claude'], unsupported: [] },
      skills: [], agents: [], config: {}, steps: [], contributions: [],
      gates: [{
        point: 'execute:pre', blocking: true, onError,
        check: { predicate },
      }],
    }));
    return home;
  }

  // The validator does not read into a predicate; one without `equals` throws when it is evaluated.
  for (const [onError, block] of [['halt', true], ['skip', false]]) {
    test(`a predicate that cannot be evaluated, with onError ${onError}: block is ${block}`, (t) => {
      const p = started(t);
      const home = overlay(t, { onError, predicate: { kind: 'artifact-frontmatter-equals', artifact: 'BEADS.md', field: 'blocking_open' } });
      const answer = ok(p.dir, ['check', 'hook-gate', '--point', 'execute:pre', '--cap', 'beads', '--run', p.run],
        { env: { GSD_HOME: home } });
      assert.equal(answer.block, block, JSON.stringify(answer));
      assert.match(answer.message, /equals/);
    });
  }

  for (const [open, block] of [[0, false], [1, true]]) {
    test(`blocking_open ${open}: block is ${block}`, (t) => {
      const p = started(t);
      write(path.join(p.phaseDir, '01-BEADS.md'), `---\nblocking_open: ${open}\n---\n# Beads\n`);
      const answer = ok(p.dir, ['check', 'hook-gate', '--point', 'execute:pre', '--cap', 'beads', '--run', p.run],
        { env: { GSD_HOME: overlay(t) } });
      assert.equal(answer.block, block);
    });
  }
});

describe('#7879: the disposition verb leaves a ledger it cannot use', () => {
  const REVIEW = '---\nstatus: issues_found\nfindings:\n  critical: 1\n  warning: 0\n  info: 0\n  total: 1\n---\n# Review\n\n## Critical\n\n### CR-01: broken\n';

  function phase(t, review = REVIEW) {
    const p = project(t);
    write(path.join(p.phaseDir, '01-REVIEW.md'), review);
    return { ...p, ledger: path.join(p.phaseDir, '01-REVIEW-DISPOSITION.md') };
  }
  const reconcile = (p) => {
    const result = cli(p.dir, ['review', 'disposition', '--phase-dir', p.phaseDir, '--phase-number', '01']);
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout;
  };

  test('a CRLF review is read and recorded', (t) => {
    const p = phase(t, REVIEW.replace(/\n/g, '\r\n'));
    assert.match(reconcile(p), /1 of 1 finding\(s\) open/);
    assert.ok(fs.existsSync(p.ledger));
  });

  test('a folder in the place of the ledger is refused and kept', (t) => {
    const p = phase(t);
    fs.mkdirSync(p.ledger);
    assert.match(reconcile(p), /is not a regular file; refusing/);
    assert.deepEqual(fs.readdirSync(p.ledger), []);
  });

  for (const [label, exists] of [['a link', true], ['a dangling link', false]]) {
    test(`${label} as the ledger is refused, and its target is not written`, { skip: process.platform === 'win32' && 'a file link needs a privilege on Windows' }, (t) => {
      const p = phase(t);
      const target = path.join(p.dir, 'target.md');
      if (exists) write(target, 'mine\n');
      fs.symlinkSync(target, p.ledger);
      assert.match(reconcile(p), /disposition skipped \(01-REVIEW-DISPOSITION\.md is a symbolic link\)/);
      assert.equal(fs.existsSync(target) ? fs.readFileSync(target, 'utf-8') : null, exists ? 'mine\n' : null);
    });
  }

  test('a ledger that is not UTF-8 is left as it is', (t) => {
    const p = phase(t);
    const bytes = Buffer.from([0xff, 0xfe, 0x41, 0x0a]);
    fs.writeFileSync(p.ledger, bytes);
    assert.match(reconcile(p), /is not UTF-8; it is left as it is/);
    assert.deepEqual(fs.readFileSync(p.ledger), bytes);
  });
});

describe('#7879: a run takes a plan of the nested plans/ layout', () => {
  const plan = 'plans/PLAN-01-setup.md';
  const nested = (t) => {
    const p = project(t, { plans: [] });
    write(path.join(p.phaseDir, plan), '---\nwave: 1\n---\n# Plan\n');
    commit(p.dir, 'chore: plan');
    return { ...p, run: start(p.dir, p.phase).run };
  };

  test('the index, dispatch, isolation, safe resume, the probes and the prompt file take its id', (t) => {
    const p = nested(t);
    assert.equal(ok(p.dir, ['phase-plan-index', '1', '--run', p.run]).plans[0].id, plan);
    ok(p.dir, ['run', 'dispatch', '--run', p.run, '--plan', plan]);
    const args = ['--run', p.run, '--plan', plan];
    assert.equal(gate(p, ['plan-isolation', ...args]).block, false);
    assert.equal(gate(p, ['safe-resume', ...args]).block, false);
    assert.equal(gate(p, ['plan-completion', ...args]).state, 'open');
    assert.equal(gate(p, ['plan-progress', ...args]).stalled, false);
    const file = gate(p, ['executor-prompt', '--create', ...args]).prompt_file;
    assert.equal(path.dirname(path.resolve(file)), path.join(fs.realpathSync.native(p.dir), '.claude'));
    fs.writeFileSync(file, '<required_reading>\nx\n</required_reading>\nreport skipped_gitignored\n');
    assert.equal(gate(p, ['executor-prompt', ...args]).block, false);
  });

  test('its commits are found by the plan number', (t) => {
    const p = nested(t);
    ok(p.dir, ['run', 'dispatch', '--run', p.run, '--plan', plan]);
    commit(p.dir, 'feat(01-01): half done');
    assert.equal(gate(p, ['safe-resume', '--run', p.run, '--plan', plan]).block, true);
  });

  for (const id of ['plans/../x', 'other/PLAN-01.md', 'plans/a b.md', 'plans/x/y.md']) {
    test(`${id} is not a plan id`, (t) => {
      const p = nested(t);
      assert.notEqual(cli(p.dir, ['run', 'dispatch', '--run', p.run, '--plan', id]).exitCode, 0);
    });
  }

  // A bare PLAN.md has no plan id, so no call of a run can name it.
  test('a run refuses an open bare PLAN.md with the name to give it; a reader takes it', (t) => {
    const p = project(t, { plans: [] });
    write(path.join(p.phaseDir, 'PLAN.md'), '---\nwave: 1\n---\n# Plan\n');
    const { run } = start(p.dir, p.phase);
    const refused = cli(p.dir, ['phase-plan-index', '1', '--run', run]);
    assert.notEqual(refused.exitCode, 0, refused.stdout);
    assert.match(refused.stderr, /01-01-PLAN\.md/);
    ok(p.dir, ['phase-plan-index', '1']);
  });
});
