'use strict';

// #7879 (#6520): the shipped blocks of execute-phase are lifted from the workflow files. A block that records or reads
// is one plain command, and it works in a shell of its own with only printed values.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { TOOLS_PATH, createTempDir, cleanup } = require('./helpers.cjs');
const { EXEC_PATH } = require('./helpers/launcher-entry.cjs');
const { runHook, runNode, assertSeamExit } = require('./helpers/process-seam.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { commandsOf } = require('./helpers/gsd-run-calls.cjs');
const { stepRegion } = require('./helpers/workflow-step.cjs');
const { ok, project, commit, git, start, record } = require('./helpers/execute-run.cjs');
const { shellFences } = require('../scripts/lib/shipped-markdown.cjs');

const WORKFLOWS = path.join(__dirname, '..', 'gsd-core', 'workflows');
const STEPS = path.join(WORKFLOWS, 'execute-phase', 'steps');

/** Every bash fence of one file, as `{ lines: [{ text, no }], body }`. */
function fences(file) {
  const lines = splitLines(fs.readFileSync(file, 'utf-8'));
  return scanFencedBlocks(lines)
    .filter((b) => b.closeLineIdx !== -1 && lines[b.openLineIdx].trim() === '```bash')
    .map((b) => {
      const part = lines.slice(b.openLineIdx + 1, b.closeLineIdx);
      return { lines: part.map((text, i) => ({ text, no: b.openLineIdx + 2 + i })), body: part.join('\n') };
    });
}

const step = (name) => path.join(STEPS, `${name}.md`);
const HOST = path.join(WORKFLOWS, 'execute-phase.md');
const calls = (file) => fences(file).flatMap((fence) => commandsOf(fence).map(({ words }) => words.join(' ')));

/** Every `# gsd-handoff:begin NAME` snippet of a file: `{ name, body }`. Markers can nest. */
function snippets(file) {
  const out = [];
  const open = [];
  for (const line of splitLines(fs.readFileSync(file, 'utf-8'))) {
    const marker = /^# gsd-handoff:(begin|end) (\S+)$/.exec(line.trim());
    if (marker?.[1] === 'begin') open.push({ name: marker[2], lines: [] });
    else if (marker) {
      const done = open.pop();
      assert.equal(done?.name, marker[2], `unbalanced snippet marker in ${file}`);
      out.push({ name: done.name, body: done.lines.join('\n') });
    } else for (const snippet of open) snippet.lines.push(line.trim());
  }
  assert.equal(open.length, 0, `unterminated snippet in ${file}`);
  return out;
}

const waveSnippets = () => snippets(HOST).filter((s) => /\brun wave\b/.test(s.body));
const readsOnly = (s) => !s.body.includes('--failure') && !s.body.includes('--mark-merge');

/** The one bash fence of post-merge-gate.md that sets the given exit variable, as it ships. */
function gateFence(exitVar) {
  const found = fences(step('post-merge-gate')).filter((f) => f.body.includes(`${exitVar}=`));
  assert.equal(found.length, 1, `one fence sets ${exitVar}`);
  return found[0].body;
}

describe('#7879: the text of every shell block of execute-phase', () => {
  const files = [HOST, ...fs.readdirSync(STEPS).filter((f) => f.endsWith('.md')).map((f) => path.join(STEPS, f))];
  const commandLines = () => files.flatMap((file) => shellFences(fs.readFileSync(file, 'utf-8')).flatMap(({ body }) => splitLines(body)
    .filter((text) => !text.trim().startsWith('#'))
    .map((text) => ({ file: path.basename(file), text: text.trim() }))));

  test('no pasted parser and no GSD_WS is left', () => {
    const left = commandLines().filter(({ text }) => /GSD_WS|GSD_ARGS|_GSD_TXT|\$ARGUMENTS/.test(text));
    assert.deepEqual(left, []);
  });

  // A value in quotes is pasted by the orchestrator. Only an id, a slug, a count, a fixed code, a hash or a
  // temp-folder path that a verb made can be pasted so: each other value can end the quote.
  test('no {name} stands in quotes, except a name with a reason', () => {
    const MADE = new Set(['run', 'phase_number', 'phase_num', 'plan_id', 'plan_number', 'plan_padded', 'plan_file',
      'wave_number', 'use_worktrees', 'tdd_mode',
      // ids and hashes: `worktree record-agent` refuses a character that a shell reads
      'agent_id', 'expected_base',
      // #7880 (wave manifest): `record-agent` checks the branch pattern and a non-empty path; the step escapes `'`
      'worktree_path', 'branch',
      // cross-AI: paths that `mktemp` made in a block of that step, and the prompt file that the step writes
      'prompt_file', 'command_file', 'timeout_file', 'candidate_summary', 'error_log',
      // a path that `mktemp` made in the block before; the verb takes only such a file
      'reply_file',
      // `run dispatch` prints them from the plan file name, which the index refuses outside its grammar
      'summary_file', 'unit',
      // letters and digits of the orchestrator, in the end word of a heredoc
      'random',
      // the part of the phase number before its first dot
      'parent_phase',
      // the capability registry holds capability ids to kebab case
      'hook.capId',
      // only an installed capability writes a gate query; the step checks it before use
      'hook.check.query']);
    const pasted = commandLines().flatMap(({ file, text }) => (text.match(/"(?:\\.|[^"\\])*"|'[^']*'/g) ?? [])
      // `${name}` is a shell variable and `^{commit}` is git syntax.
      .flatMap((quoted) => [...quoted.matchAll(/(?<![$^])\{([A-Za-z_][\w.-]*)\}/g)].map((m) => m[1]))
      .filter((name) => !MADE.has(name))
      .map((name) => `${file}: {${name}}`));
    assert.deepEqual([...new Set(pasted)].sort(), []);
  });
});

// Covered: the wave state lives in the run record. Not covered: the one-call form of the compound gate blocks (#7881).
describe('#6520: the record, mark and read blocks of the wave state',{ skip: skipUnless('bash', 'node') }, () => {
  test('the mark and read blocks of execute-phase are each one plain gsd_run call', () => {
    const found = waveSnippets();
    assert.ok(found.some((s) => s.body.includes('--mark-merge')), 'a mark block');
    assert.ok(found.some(readsOnly), 'a read block');
    for (const { name, body } of found) {
      // `|| exit` hands the refusal of the verb to the shell: a refused mark stops before the cleanup (#3425).
      const call = body.replace(/ \|\| exit$/, '');
      assert.match(call, /^gsd_run run wave --run \{run\} [^\n]*$/, name);
      assert.doesNotMatch(call, /\$|`|&&|\|\||;|\|/, name);
    }
  });

  // post-merge-gate.md keeps its shell until #7881, so its blocks are judged by what they leave behind.
  test('the gate blocks, each in a new shell, leave the state in the record and no handoff file', (t) => {
    const p = project(t);
    fs.writeFileSync(path.join(p.dir, 'package.json'), JSON.stringify({ packageManager: 'npm@10.0.0' }));
    fs.writeFileSync(path.join(p.dir, 'package-lock.json'), 'v1');
    commit(p.dir, 'chore: manifest');
    const run = start(p.dir, '01').run;
    const configure = (build, testCommand) => fs.writeFileSync(path.join(p.planning, 'config.json'),
      JSON.stringify({ workflow: { build_command: `exit ${build}`, test_command: `exit ${testCommand}` } }));
    const STUBS = [
      'gsd_run() { node "$TOOLS" "$@"; }',
      'gsd_exec() { case "$1" in run-with-timeout) shift 3; case "$3" in "npm ci") return "${FAKE_PM_EXIT:-0}";; esac; "$@";; *) gsd_run "$@";; esac; }',
    ].join('\n');
    const handoffFiles = () => [path.join(p.dir, '.git', 'gsd-handoff'), path.join(p.planning, 'tmp', 'gsd-handoff')]
      .filter((dir) => fs.existsSync(dir))
      .flatMap((dir) => fs.readdirSync(dir, { recursive: true }).filter((f) => fs.statSync(path.join(dir, f)).isFile()));
    const shell = (body, env = {}) => {
      const filled = body.replaceAll('{run}', run).replace(/(?<!\$)\{(N|wave|wave_number)\}/g, '1');
      const res = runHook('-c', [`${STUBS}\n${filled}`], {
        interpreter: 'bash', cwd: p.dir, env: isolatedEnv({ home: p.dir, override: { TOOLS: TOOLS_PATH, GSD_WS: '', ...env } }),
      });
      assertSeamExit(assert, res, 0, filled);
      assert.deepEqual(handoffFiles(), [], 'no file is left below gsd-handoff');
      return res.stdout;
    };
    const wave = () => record(p.planning, run).state.waves['1'];
    const [mark] = waveSnippets().filter((s) => s.body.includes('--mark-merge'));

    configure(0, 0);
    shell(mark.body);
    fs.writeFileSync(path.join(p.dir, 'package-lock.json'), 'v2');
    commit(p.dir, 'chore: lockfile');
    shell(gateFence('BUILD_EXIT'), { FAKE_PM_EXIT: '3' });
    assert.match(shell(gateFence('TEST_EXIT')), /test gate skipped/);
    assert.deepEqual(wave().failures, ['install']);
    assert.equal(Boolean(wave().install_failed), true);
    assert.equal(wave().head_before_merge ?? null, null);

    // The retry has nothing to install, so it clears the mark and the tests run.
    configure(0, 1);
    shell(gateFence('BUILD_EXIT'));
    shell(gateFence('TEST_EXIT'));
    assert.equal(Boolean(wave().install_failed), false);
    assert.deepEqual(wave().failures, ['install', 'test']);

    configure(1, 0);
    shell(gateFence('BUILD_EXIT'));
    assert.deepEqual(wave().failures, ['install', 'test', 'build']);

    const answer = JSON.parse(shell(waveSnippets().find(readsOnly).body));
    assert.equal(answer.failure_count ?? answer, 3);
  });
});

describe('#7879: the parent artifacts of a gap closure phase', { skip: skipUnless('bash', 'node') }, () => {
  test('the two shipped blocks, each in a new shell, commit the UAT file of phase 4 and not of phase 14', (t) => {
    const p = project(t, { phase: '04', plans: ['04-01'] });
    const uat = (folder, name) => {
      const dir = path.join(p.planning, 'phases', folder);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, name), 'status: diagnosed\n');
      return path.join(dir, name);
    };
    const four = uat('04-x', '04-UAT.md');
    const fourteen = uat('14-x', '14-UAT.md');
    commit(p.dir, 'chore: uat');
    for (const file of [four, fourteen]) fs.writeFileSync(file, 'status: resolved\n');
    const run = start(p.dir, '04').run;
    const blocks = fences(step('gap-closure-artifacts')).map((f) => f.body).filter((body) => body.includes('find-phase'));
    assert.equal(blocks.length, 2, 'the search block and the commit block');
    for (const block of blocks) {
      const filled = block.replaceAll('{run}', run).replaceAll('{parent_phase}', '4').replaceAll('{phase_number}', '04.1')
        .replaceAll('{debug_files}', '');
      const res = runHook('-c', [`gsd_run() { node "$TOOLS" "$@"; }\n${filled}`], {
        interpreter: 'bash', cwd: p.dir, env: isolatedEnv({ home: p.dir, override: { TOOLS: TOOLS_PATH } }),
      });
      assertSeamExit(assert, res, 0, filled);
    }
    const committed = splitLines(String(git(p.dir, ['show', '--name-only', '--format=', 'HEAD']).stdout)).filter(Boolean);
    assert.deepEqual(committed, ['.planning/phases/04-x/04-UAT.md']);
  });
});

describe('#7879: agent classify-failure --reply-file', () => {
  const classify = (file) => runNode([TOOLS_PATH, 'agent', 'classify-failure', '--reply-file', file], { env: process.env });
  const folder = (t) => {
    const dir = createTempDir('gsd-7879-reply-');
    t.after(() => cleanup(dir));
    return dir;
  };
  const own = (t, text) => {
    const file = path.join(os.tmpdir(), `gsd-reply-${process.pid}-${text.length}`);
    fs.writeFileSync(file, text);
    t.after(() => cleanup(file));
    return file;
  };

  test('a file of mktemp is read and removed', (t) => {
    const file = own(t, 'HTTP 429 too many requests');
    const result = classify(file);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).class, 'quota-exceeded');
    assert.equal(fs.existsSync(file), false);
  });

  test('a file outside the temporary folder itself is refused and kept', (t) => {
    const file = path.join(folder(t), 'gsd-reply-x');
    fs.writeFileSync(file, 'text');
    assert.notEqual(classify(file).exitCode, 0);
    assert.equal(fs.existsSync(file), true);
  });

  test('a link is refused', (t) => {
    const target = path.join(folder(t), 'other');
    fs.writeFileSync(target, 'text');
    const link = path.join(os.tmpdir(), `gsd-reply-link-${process.pid}`);
    try {
      fs.symlinkSync(target, link, 'file');
    } catch (error) {
      if (error.code !== 'EPERM') throw error;
      t.skip('this account cannot make a file link');
      return;
    }
    t.after(() => fs.unlinkSync(link));
    assert.notEqual(classify(link).exitCode, 0);
  });

  // A longer reply is classified by its first MiB, and the file does not stay.
  for (const [size, found] of [[1024 * 1024 - 1, true], [1024 * 1024, true], [1024 * 1024 + 1, false]]) {
    test(`a file of ${size} bytes is read up to 1 MiB and removed`, (t) => {
      // The words end at the last byte, so a cut of one byte leaves no words that name a quota.
      const text = 'rate limit';
      const file = own(t, `${'x'.repeat(size - text.length - 1)} ${text}`);
      const result = classify(file);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).class === 'quota-exceeded', found);
      assert.equal(fs.existsSync(file), false);
    });
  }

  test('the workflow gives each failed agent a file of its own', () => {
    const found = calls(HOST).filter((c) => c.includes('agent.classify-failure --reply-file'));
    assert.equal(found.length, 1, found.join('\n'));
    assert.match(found[0], /--reply-file \{reply_file\}/);
  });
});

describe('#7879: a heredoc that takes pasted text', () => {
  test('ends with a word that is new for each call', () => {
    const files = [HOST, path.join(WORKFLOWS, 'verify-work.md'),
      ...fs.readdirSync(STEPS).filter((f) => f.endsWith('.md')).map((f) => path.join(STEPS, f))];
    const fixed = files.flatMap((file) => fences(file).flatMap(({ lines }) => lines.flatMap(({ text, no }, i) => {
      const word = /<<\s*'([^']+)'/.exec(text)?.[1];
      // The body is one placeholder. The typed arguments keep the shared capture block and its end word
      // GSD_ARGS_END, which command-arguments-block.test.cjs pins (#5143).
      const pasted = /^\{[a-z_]+\}$/.test(lines[i + 1]?.text.trim() ?? '');
      return word !== undefined && pasted && !word.includes('{random}') ? [`${path.basename(file)}:${no} ${word}`] : [];
    })));
    assert.deepStrictEqual(fixed, []);
  });

  // Generated text too: a predicate of a capability. The older fixed words stay until the argument blocks go.
  test('each GSD_PREDICATE end word of the changed files is new for each call', () => {
    const plan = (name) => path.join(WORKFLOWS, 'plan-phase', 'steps', `${name}.md`);
    for (const file of [path.join(WORKFLOWS, 'verify-work.md'), path.join(WORKFLOWS, 'ship.md'), plan('plan-post-gates'), plan('plan-pre-dispatch')]) {
      const words = fences(file).flatMap(({ lines }) => lines.map(({ text }) => /<<\s*'(GSD_PREDICATE[^']*)'/.exec(text)?.[1]).filter(Boolean));
      assert.ok(words.length > 0, path.basename(file));
      assert.deepEqual(words.filter((w) => !w.includes('{random}')), [], path.basename(file));
    }
  });

  // Test paths come from the SUMMARY files of earlier phases.
  test('the end word of the changed test files of the regression gate is new for each call', () => {
    const words = fences(step('regression-gate')).flatMap(({ lines }) => lines.map(({ text }) => /<<\s*'(GSD_REGRESSION_FILES[^']*)'/.exec(text)?.[1]).filter(Boolean));
    assert.deepEqual(words, ['GSD_REGRESSION_FILES_{random}']);
  });
});

describe('#7879: the shipped blocks call the verbs', () => {
  test('the reports after a wave leave out this run\'s --wave and name the next one', () => {
    const found = [step('partial-wave'), step('inline-run-end')].flatMap(calls).filter((c) => c.includes('resume-command'));
    assert.ok(found.some((c) => c.includes('--without --wave') && !c.includes('--with --wave')), found.join('\n'));
    assert.ok(found.some((c) => /--with "?--wave /.test(c)), found.join('\n'));
  });

  test('after a partial wave the printed command still finds the reason that only the record holds', (t) => {
    const p = project(t);
    const reason = 'say "no" twice';
    const { run } = start(p.dir, `01 --wave 1 --force-mvp-gate '${reason}'`);
    const printed = String(ok(p.dir, ['run', 'resume-command', '--run', run, '--without', '--wave']));
    // An end call of the step runs before the user types the printed command.
    const arm = splitLines(fs.readFileSync(step('partial-wave'), 'utf-8'));
    if (arm.some((line) => /`gsd_run run end /.test(line))) ok(p.dir, ['run', 'end', '--run', run]);
    const again = start(p.dir, printed.slice(printed.indexOf(' ') + 1));
    assert.equal(again.run, run);
    assert.equal(record(p.planning, again.run).values.force_mvp_gate, reason);
  });

  test('verify-work starts and ends a run of its own; the disposition step needs none', () => {
    const own = calls(path.join(WORKFLOWS, 'verify-work.md'));
    assert.equal(own.filter((c) => c.startsWith('gsd_run run start verify-work ')).length, 1, own.join('\n'));
    assert.ok(own.includes('gsd_run run end --run {run}'), own.join('\n'));
    const disposition = calls(step('code-review-disposition')).filter((c) => c.includes('review disposition'));
    assert.equal(disposition.length, 1);
    assert.doesNotMatch(disposition[0], /--run\b/);
  });

  // The blocks of #7880 (manifest, worktrees) and #7881 (TDD, gap-closure and post-merge gates) keep their shell.
  const OTHERS = /worktree\.(create|cleanup-wave|record-agent|worker-)|cleanup-tail|WAVE_WORKTREE_MANIFEST|TEST_EXIT|tdd|TDD/;
  const OF_THIS_PART = [HOST, path.join(WORKFLOWS, 'execute-phase', 'detail', 'elaboration.md'),
    ...['code-review-disposition', 'codebase-drift-gate', 'completion-reconciliation', 'executor-isolation-dispatch',
      'executor-progress-policy', 'human-needed-uat', 'inline-run-end', 'partial-wave', 'per-plan-executor-routing',
      'per-plan-worktree-gate', 'pre-execute-gate-hooks', 'protected-branch', 'regression-gate', 'regression-gate-run',
      'sequential-root-pin', 'verify-phase-goal', 'wave-post-gate-hooks'].map(step)];

  // Blocks that a later issue changes: [file, a text of the block, the issue]. An entry that matches no block fails.
  const KNOWN = [
    [HOST, 'git.base-branch', '#7888: git.work-branch takes the place of this block'],
    [step('executor-isolation-dispatch'), '_ISOLATION_JSON=', '#7888: check dispatch-gate takes the place of this block'],
    [step('per-plan-worktree-gate'), '--force-isolation', '#7880: Part 2 of the per-plan gate'],
  ];

  test('every block of this part makes at most one GSD call and reads no variable that it does not set', () => {
    const bad = [];
    const found = new Set();
    for (const file of OF_THIS_PART) {
      for (const fence of fences(file)) {
        if (OTHERS.test(fence.body)) continue;
        const known = KNOWN.find(([of, text]) => of === file && fence.body.includes(text));
        if (known) {
          found.add(known);
          continue;
        }
        const where = `${path.basename(file)}:${fence.lines[0]?.no}`;
        // `command -v gsd_run >/dev/null` asks for the launcher and calls nothing.
        const made = commandsOf(fence).filter(({ words }) => words[1] !== '/dev/null').length;
        if (made > 1) bad.push(`${where}: ${made} GSD calls`);
        // A `${NAME:-default}` reads no unset value, and every shell sets PWD.
        const code = fence.body.replace(/<<'([^']+)'\n[\s\S]*?\n\1(?=\n|$)/g, '').replace(/\$\{\w+:-[^}]*\}|\$\{?PWD\b\}?/g, '');
        for (const [, name] of code.matchAll(/\$\{?([A-Za-z_]\w*)/g)) {
          if (!new RegExp(`(^|[\\s;(])(${name}=|for ${name} |read [^\\n]*\\b${name}\\b)`, 'm').test(code)) {
            bad.push(`${where}: $${name} is not set in the block`);
          }
        }
      }
    }
    assert.deepEqual(bad, []);
    assert.deepEqual(KNOWN.filter((entry) => !found.has(entry)).map(([, , issue]) => issue), [], 'a known block is gone');
  });

  // A predicate gate needs a capability, and the read of an executor prompt needs the text that the orchestrator
  // writes into the file; the stub answers for them.
  const STUB = [
    'gsd_run() { case "$*" in *hook-gate*) printf \'{}\\n\' ;; *"executor-prompt "*"--pick prompt"*) printf \'prompt\\n\' ;; *) node "$TOOLS" "$@" ;; esac; }',
    'gsd_exec() { case "$*" in *hook-gate*) printf \'{}\\n\' ;; *) node "$EXEC" "$@" ;; esac; }',
  ].join('\n');

  test('each block of this part that calls the launcher runs in a new shell with printed values only', { skip: skipUnless('bash', 'node') }, (t) => {
    const p = project(t);
    // `state begin-phase` records the plan count below this heading.
    fs.writeFileSync(path.join(p.planning, 'STATE.md'), '# State\n\n## Current Position\n\nPhase: 1\nPlan: 0 of 1\n');
    const run = start(p.dir, '01').run;
    const printed = {
      run, phase: '01', phase_number: '01', phase_dir: '.planning/phases/01-x', plan_padded: '01',
      plan_id: '01-01', plan: '01-01', wave: '1', wave_number: '1', N: '1', phase_num: '01', use_worktrees: 'true',
      executor_model: 'sonnet', random: 'a1b2c3', summary_file: '01-01-SUMMARY.md', unit: '01-01',
      reply_file: path.join(os.tmpdir(), `gsd-reply-${path.basename(p.dir)}`).replaceAll('\\', '/'),
    };
    fs.writeFileSync(printed.reply_file, 'usage limit reached');
    t.after(() => cleanup(printed.reply_file));
    // The files that the cross-AI blocks print: an external command that does nothing, with its limit.
    for (const [name, text] of [['prompt_file', 'task'], ['command_file', 'true'], ['timeout_file', '5'],
      ['candidate_summary', ''], ['error_log', '']]) {
      printed[name] = path.join(p.dir, `cross-ai-${name}`).replaceAll('\\', '/');
      fs.writeFileSync(printed[name], text);
    }
    const failed = [];
    let ran = 0;
    // `phase complete` needs the finished phase, and `run end` removes the record that the other blocks read, so
    // their blocks run after all other ones.
    const completes = ({ fence }) => fence.body.includes('phase.complete');
    const rank = (block) => {
      if (commandsOf(block.fence).some(({ words }) => words[1] === 'run' && words[2] === 'end')) return 2;
      return completes(block) ? 1 : 0;
    };
    const blocks = OF_THIS_PART.flatMap((file) => fences(file).map((fence) => ({ file, fence })));
    for (const block of blocks.sort((a, b) => rank(a) - rank(b))) {
        const { file, fence } = block;
        if (OTHERS.test(fence.body) || commandsOf(fence).length === 0) continue;
        // The block of a later issue keeps its shell, which needs a remote repository.
        if (KNOWN.some(([of, text]) => of === file && text === 'git.base-branch' && fence.body.includes(text))) continue;
        if (completes(block)) {
          fs.writeFileSync(path.join(p.phaseDir, '01-01-SUMMARY.md'), '# Summary\n');
          fs.writeFileSync(path.join(p.phaseDir, '01-VERIFICATION.md'), '---\nstatus: passed\n---\n# Verification\n');
        }
        const where = `${path.basename(file)}:${fence.lines[0]?.no}`;
        const filled = fence.body.replace(/(?<!\$)\{([A-Za-z_]+)\}/g, (all, name) => printed[name] ?? all);
        const unfilled = filled.match(/(?<!\$)\{[A-Za-z_]+\}/g);
        if (unfilled) { failed.push(`${where}: not a printed value: ${unfilled.join(' ')}`); continue; }
        const res = runHook('-c', [`${STUB}\n${filled}`], {
          interpreter: 'bash', cwd: p.dir, env: isolatedEnv({ home: p.dir, override: { TOOLS: TOOLS_PATH, EXEC: EXEC_PATH } }),
        });
        ran += 1;
        if (res.exitCode !== 0) failed.push(`${where}: exit ${res.exitCode}: ${res.stderr.trim().split('\n').pop()}`);
    }
    assert.deepEqual(failed, []);
    assert.ok(ran > 0, 'no block ran');
  });
});

describe('#7879: the last step of execute-phase', () => {
  test('with no_transition it runs the post-processing without offer_next_phase and reports PHASE COMPLETE', () => {
    const last = stepRegion(fs.readFileSync(HOST, 'utf-8'), 'delegate_post_completion_to_transition');
    const rule = last.split(/\n\s*\n/).find((paragraph) => paragraph.includes('no_transition'));
    assert.ok(rule, 'the step names the value no_transition');
    assert.match(rule, /offer_next_phase/);
    assert.match(rule, /without|skip|leave out|stop before/i);
    assert.match(rule, /PHASE COMPLETE/);
  });
});

describe('#7879: the run dispatch block', { skip: skipUnless('bash', 'node') }, () => {
  test('the host stores the dispatch with one plain call', (t) => {
    const found = calls(HOST).filter((c) => c.startsWith('gsd_run run dispatch '));
    assert.equal(found.length, 1, found.join('\n'));
    const p = project(t);
    const run = start(p.dir, '01').run;
    const args = found[0].replace('gsd_run ', '').replaceAll('{run}', run).replace(/\{(plan_id|plan)\}/g, '01-01').split(' ');
    assert.equal(ok(p.dir, args).plan, '01-01');
  });
});

describe('#7879: the settings blocks of the cross-AI step', { skip: skipUnless('bash') }, () => {
  const blockOf = (key) => {
    const found = fences(path.join(WORKFLOWS, 'execute-phase', 'detail', 'elaboration.md'))
      .map((f) => f.body).filter((body) => body.includes(`config-get workflow.${key} `));
    assert.equal(found.length, 1, `one block reads ${key}`);
    return found[0];
  };
  // Each block can run in a new shell. The second block does not run for an empty command.
  const run = (t, command) => {
    const dir = createTempDir('gsd-7879-cross-');
    t.after(() => cleanup(dir));
    const stub = 'gsd_run() { case "$3" in *command) printf \'%s\' "$CMD";; *) printf 300;; esac; }';
    const lines = [];
    for (const block of [blockOf('cross_ai_command'), blockOf('cross_ai_timeout')]) {
      const res = runHook('-c', [`${stub}\n${block.replaceAll('{run}', 'x')}`], {
        interpreter: 'bash', cwd: dir, env: isolatedEnv({ home: dir, override: { CMD: command, TMPDIR: dir } }),
      });
      assertSeamExit(assert, res, 0, block);
      lines.push(...splitLines(res.stdout).filter(Boolean));
      if (lines.includes('cross_ai_command=empty')) break;
    }
    return { lines, files: fs.readdirSync(dir) };
  };

  test('an empty command prints that it is empty and makes no file', (t) => {
    const { lines, files } = run(t, '');
    assert.deepEqual(lines, ['cross_ai_command=empty']);
    assert.deepEqual(files.filter((f) => f.startsWith('gsd-cross-ai-')), []);
  });

  test('only the two paths are printed, also for a value with a line break', (t) => {
    const { lines } = run(t, 'agent -p\ncommand_file=/etc/passwd');
    assert.deepEqual(lines.map((line) => line.split('=')[0]), ['command_file', 'timeout_file']);
    const file = (name) => fs.readFileSync(lines.find((line) => line.startsWith(`${name}=`)).slice(name.length + 1), 'utf-8');
    assert.equal(file('command_file'), 'agent -p\ncommand_file=/etc/passwd');
    assert.equal(file('timeout_file'), '300');
  });
});

// A finished plan can have any file name, so each list of plan ids that is pasted as shell words says their form.
describe('#7879: a pasted list of plan ids', () => {
  const RULE = 'each id single-quoted and matching `^(plans/)?[A-Za-z0-9][A-Za-z0-9._-]*$`, else stop';
  test('each file that pastes one states the same rule', () => {
    for (const file of [HOST, step('post-wave-requirements'), step('executor-isolation-dispatch')]) {
      const text = fs.readFileSync(file, 'utf-8');
      const names = [...new Set([...text.matchAll(/(?:set --|for plan_id in) \{(\w+_plan_ids)\}/g)].map((m) => m[1]))];
      assert.ok(names.length > 0, path.basename(file));
      for (const name of names) assert.ok(text.includes(`\`{${name}}\`: ${RULE}`), `${path.basename(file)}: {${name}}`);
    }
  });
});
