'use strict';

// #7879 (#6520): the shipped blocks of execute-phase are lifted from the workflow files. A block that records or reads
// is one plain command, and it works in a shell of its own with only printed values.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { TOOLS_PATH } = require('./helpers.cjs');
const { runHook, assertSeamExit } = require('./helpers/process-seam.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { commandsOf } = require('./helpers/gsd-run-calls.cjs');
const { stepRegion } = require('./helpers/workflow-step.cjs');
const { ok, project, start } = require('./helpers/execute-run.cjs');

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

/** Every `# gsd-handoff:begin NAME` snippet of a file: `{ name, body }`. */
function snippets(file) {
  const out = [];
  let open = null;
  for (const line of splitLines(fs.readFileSync(file, 'utf-8'))) {
    const marker = /^# gsd-handoff:(begin|end) (\S+)$/.exec(line.trim());
    if (marker?.[1] === 'begin') open = { name: marker[2], lines: [] };
    else if (marker) { out.push({ name: open.name, body: open.lines.join('\n') }); open = null; } else if (open) open.lines.push(line.trim());
  }
  assert.equal(open, null, `unterminated snippet in ${file}`);
  return out;
}

const waveSnippets = () => [HOST, step('post-merge-gate')].flatMap(snippets).filter((s) => /\brun wave\b/.test(s.body));

describe('#6520: the record, mark and read blocks of the wave state', { skip: skipUnless('bash', 'node') }, () => {
  test('each is one plain gsd_run call', () => {
    const found = waveSnippets();
    assert.ok(found.some((s) => s.body.includes('--failure')), 'a record block');
    assert.ok(found.some((s) => s.body.includes('--mark-merge')), 'a mark block');
    assert.ok(found.some((s) => !s.body.includes('--failure') && !s.body.includes('--mark-merge')), 'a read block');
    for (const { name, body } of found) {
      assert.match(body, /^gsd_run run wave --run \{run\} [^\n]*$/, name);
      assert.doesNotMatch(body, /\$|`|&&|\|\||;|\|/, name);
    }
  });

  test('run one after another, each in a new shell, they count every failure', (t) => {
    const p = project(t);
    const run = start(p.dir, '01').run;
    const shell = (body) => {
      const filled = body.replaceAll('{run}', run).replace(/\{(N|wave|wave_number)\}/g, '1');
      const res = runHook('-c', [`gsd_run() { node "$TOOLS" "$@"; }\n${filled}`], {
        interpreter: 'bash', cwd: p.dir, env: isolatedEnv({ home: p.dir, override: { TOOLS: TOOLS_PATH } }),
      });
      assertSeamExit(assert, res, 0, filled);
      return res.stdout;
    };
    const records = waveSnippets().filter((s) => s.body.includes('--failure'));
    for (const record of records) shell(record.body);
    const read = waveSnippets().find((s) => !s.body.includes('--failure') && !s.body.includes('--mark-merge'));
    assert.equal(JSON.parse(shell(read.body)).failure_count, records.length);
  });
});

describe('#7879: the shipped blocks call the verbs', () => {
  test('the reports after a wave leave out this run\'s --wave and name the next one', () => {
    const found = [step('partial-wave'), step('inline-run-end')].flatMap(calls).filter((c) => c.includes('resume-command'));
    assert.ok(found.some((c) => c.includes('--without --wave') && !c.includes('--with --wave')), found.join('\n'));
    assert.ok(found.some((c) => /--with "?--wave /.test(c)), found.join('\n'));
  });

  test('the isolation and branch blocks call the verbs of #7888 with the run', () => {
    for (const [file, verb] of [[step('executor-isolation-dispatch'), 'check dispatch-gate'], [HOST, 'git.work-branch']]) {
      const found = calls(file).filter((c) => c.includes(verb));
      assert.equal(found.length, 1, `${path.basename(file)}: ${verb}`);
      assert.ok(found[0].includes('--run {run}'), found[0]);
    }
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

  test('every block of this part makes at most one GSD call and reads no variable that it does not set', () => {
    const bad = [];
    for (const file of OF_THIS_PART) {
      for (const fence of fences(file)) {
        if (OTHERS.test(fence.body)) continue;
        const where = `${path.basename(file)}:${fence.lines[0]?.no}`;
        const made = commandsOf(fence).length;
        if (made > 1) bad.push(`${where}: ${made} GSD calls`);
        const code = fence.body.replace(/<<'([^']+)'\n[\s\S]*?\n\1(?=\n|$)/g, '');
        for (const [, name] of code.matchAll(/\$\{?([A-Za-z_]\w*)/g)) {
          if (!new RegExp(`(^|[\\s;(])(${name}=|for ${name} |read [^\\n]*\\b${name}\\b)`, 'm').test(code)) {
            bad.push(`${where}: $${name} is not set in the block`);
          }
        }
      }
    }
    assert.deepEqual(bad, []);
  });

  // The verbs of #7888 and a predicate gate need a capability or a worktree runtime; the stub answers for them.
  const STUB = [
    'gsd_run() { case "$*" in *dispatch-gate*|*git.work-branch*|*hook-gate*) printf \'{}\\n\' ;; *) node "$TOOLS" "$@" ;; esac; }',
    'gsd_exec() { gsd_run "$@"; }',
  ].join('\n');

  test('each block of this part that calls the launcher runs in a new shell with printed values only', { skip: skipUnless('bash', 'node') }, (t) => {
    const p = project(t);
    const run = start(p.dir, '01').run;
    const printed = {
      run, phase: '01', phase_number: '01', phase_dir: '.planning/phases/01-x', plan_padded: '01',
      plan_id: '01-01', plan: '01-01', wave: '1', wave_number: '1', N: '1',
    };
    const failed = [];
    let ran = 0;
    for (const file of OF_THIS_PART) {
      for (const fence of fences(file)) {
        if (OTHERS.test(fence.body) || commandsOf(fence).length === 0) continue;
        const where = `${path.basename(file)}:${fence.lines[0]?.no}`;
        const filled = fence.body.replace(/(?<!\$)\{([A-Za-z_]+)\}/g, (all, name) => printed[name] ?? all);
        const unfilled = filled.match(/(?<!\$)\{[A-Za-z_]+\}/g);
        if (unfilled) { failed.push(`${where}: not a printed value: ${unfilled.join(' ')}`); continue; }
        const res = runHook('-c', [`${STUB}\n${filled}`], {
          interpreter: 'bash', cwd: p.dir, env: isolatedEnv({ home: p.dir, override: { TOOLS: TOOLS_PATH } }),
        });
        ran += 1;
        if (res.exitCode !== 0) failed.push(`${where}: exit ${res.exitCode}: ${res.stderr.trim().split('\n').pop()}`);
      }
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
