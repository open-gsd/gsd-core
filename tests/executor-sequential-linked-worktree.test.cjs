'use strict';

/**
 * #4799 — a sequential executor sitting in a linked phase worktree must be able to commit on the
 * configured phase branch.
 *
 * The executor's Step 0 pre-commit assertion applied the per-agent branch allow-list whenever `.git`
 * was a file, i.e. in ANY linked worktree. A deliberately sequential run
 * (`workflow.use_worktrees: false`, phase branching) inside a linked worktree on `feature/phase-48`
 * is not an agent-isolated worktree, so the commit was refused after the work was done.
 *
 * The orchestrator tells each executor by value, in that executor's own prompt, which kind of
 * dispatch it is: a `<sequential_execution>` block on a sequential dispatch, a
 * `<worktree_branch_check>` block on an isolated one. The executor adds `--sequential` to its Step 0
 * `gsd_run query executor.guard` command from that block; with no block (unknown) the allow-list
 * applies, so the guard still fails closed. No shared state (a sentinel file, an environment
 * variable) carries the decision, so two plans in one wave cannot overwrite each other's.
 *
 * #6216: Step 0 is no longer a bash snippet with a `SEQUENTIAL=false` literal, so the guard's
 * behaviour (sequential vs isolated, the allow-list boundary, a main checkout) is tested against
 * the real verb in tests/executor-guard.test.cjs § "#4799 / #3819 / #2924 behaviours". This file
 * keeps the prompt-side contract: each sequential dispatch carries the block, and the executor
 * keys `--sequential` on it alone.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf-8');

describe('#4799 the orchestrator tells each sequential executor, in its own prompt', () => {
  const sequentialBlock = /<sequential_execution>/;

  test('execute-phase sequential dispatch carries the block', () => {
    const doc = read('gsd-core/workflows/execute-phase.md');
    const sequentialMode = doc.slice(doc.indexOf('**Sequential mode**'));
    assert.match(sequentialMode.slice(0, 2500), sequentialBlock);
  });

  test('quick.md carries the block on a dispatch that is not isolated', () => {
    assert.match(read('gsd-core/workflows/quick.md'), sequentialBlock);
  });

  test('execute-plan Pattern B segment dispatches carry the block', () => {
    const doc = read('gsd-core/workflows/execute-plan.md');
    const patternB = doc.slice(doc.indexOf('**Pattern B: segments are NOT isolated'));
    assert.match(patternB.slice(0, 1500), sequentialBlock);
  });

  test('the executor adds --sequential only from that block, and otherwise fails closed', () => {
    const doc = read('agents/gsd-executor.md');
    const step0 = doc.slice(doc.indexOf('Pre-commit HEAD safety assertion'));
    const window = step0.slice(0, 4500);
    assert.match(window, /gsd_run query executor\.guard/, 'Step 0 must run the executor.guard verb');
    assert.match(
      window,
      /Add `--sequential` ONLY if your prompt has a\s+`<sequential_execution>` block/,
      'Step 0 must key --sequential on the <sequential_execution> block alone',
    );
    assert.match(window, /fail(s)? closed/i);
  });

  test('worktree-path-safety.md: step 0a carries the --sequential rule, step 0b says --path alone runs only its check (#6216)', () => {
    const between = (doc, from, to) => {
      const start = doc.indexOf(from);
      const end = doc.indexOf(to, start);
      assert.ok(start !== -1 && end > start, `section ${from} … ${to} not found`);
      return doc.slice(start, end);
    };
    const safety = read('gsd-core/references/worktree-path-safety.md');
    const step0a = between(safety, '## cwd-drift check — step 0a', '## Absolute-path guard — step 0b');
    assert.match(step0a, /add `--sequential`\s+only when the executor's prompt has a `<sequential_execution>` block/);
    const step0b = between(safety, '## Absolute-path guard — step 0b', '## `<automated>` command guard — step 0c');
    assert.match(step0b, /Given alone, `--path` runs only this check/);
    assert.match(step0b, /`--sequential` beside it is\s+refused/);
    assert.doesNotMatch(step0b, /add `--sequential`/);
  });

  test('step 0a passes --toplevel back on step 0 runs, in the executor and in worktree-path-safety.md (#6216)', () => {
    assert.match(read('agents/gsd-executor.md'), /pass it back as `--toplevel` on every later step 0\s+run/);
    assert.match(read('gsd-core/references/worktree-path-safety.md'), /pass it on every later step 0 run, before every commit/);
  });

  test('the step texts halt on any non-zero exit, and steps 0a and 0b name a fallback for when gsd_run cannot run (#6216)', () => {
    const between = (doc, from, to) => {
      const start = doc.indexOf(from);
      const end = doc.indexOf(to, start);
      assert.ok(start !== -1 && end > start, `section ${from} … ${to} not found`);
      return doc.slice(start, end);
    };
    // The same toplevel exception, word for word, in executor step 0 and worktree-path-safety.md step 0a.
    const toplevelRetry = /When its only `FATAL:`\s+line is `toplevel`(?: \(step 0a\))?, `cd` back to the\s+kept worktree root and run\s+it again\. On any other\s+non-zero exit, HALT/;
    // The step 0b fallback's root test, in both texts.
    const rootTest = /an absolute (?:one|path) is used only when it\s+begins with the\s+worktree root followed by a path separator and has no `\.` or `\.\.`\s+segment[;,] (?:and )?otherwise HALT/i;

    // What starts the fallback, in each text: three answers that are not the guard's, and a halt on any other.
    const cannotRun = /"Cannot run"(?:, here and in (?:step )?0b,)? means(?: one of three things)?: the shell reports command not found, the resolver prints `ERROR: gsd-tools\.cjs not found`, or gsd-tools prints `Error: Unknown command: executor`\. Any other non-zero exit is the guard's answer, (?:and halts|handled as that step says)\./;
    const flat = (s) => s.replace(/\s+/g, ' ');

    const executor = read('agents/gsd-executor.md');
    const step0b = between(executor, '**0b. absolute-path safety', '**0. Pre-commit HEAD safety assertion');
    assert.match(flat(step0b), /``` On any non-zero exit \(unless `gsd_run` cannot run, below\), do not write to that path\./);
    assert.match(step0b, /If `gsd_run` cannot run, use a relative path; /);
    assert.match(step0b.replace(/\s+/g, ' '), new RegExp(rootTest.source.replace(/\\s\+/g, ' '), 'i'));
    assert.match(flat(step0b), /root is the literal step 0's fallback keeps; run its `git rev-parse --show-toplevel` now if it has not run\./);
    const step0 = between(executor, '**0. Pre-commit HEAD safety assertion', '**1. Check modified files:**');
    assert.match(step0, toplevelRetry);
    assert.match(flat(step0), /non-zero exit, HALT \(unless `gsd_run` cannot run, below\)/);
    assert.match(flat(step0), cannotRun);
    // Step 0 re-runs a `toplevel` failure and step 0b skips the path, so neither text may say every exit halts.
    assert.doesNotMatch(flat(executor), /guard's answer, and halts/);
    assert.match(step0, /The plan's first `git rev-parse --show-toplevel`\s+output, here or in step 0b's fallback, is kept as the worktree root;/);
    assert.match(step0, /every later run must print it\./);

    const fragment = read('gsd-core/references/worktree-branch-check.md');
    const block = flat(between(fragment, '<worktree_branch_check>\nFIRST ACTION', '</worktree_branch_check>'));
    assert.match(block, /On any non-zero exit, HALT immediately \(unless `gsd_run` cannot run, as defined below\)/);
    assert.match(block, cannotRun);

    const safety = read('gsd-core/references/worktree-path-safety.md');
    const safety0a = between(safety, '## cwd-drift check — step 0a', '## Absolute-path guard — step 0b');
    assert.match(safety0a, /when `gsd_run` cannot\s+run, the plan's first `git rev-parse --show-toplevel` output, here or in step 0b, is kept\s+as the root/);
    assert.match(safety0a, toplevelRetry);
    assert.match(flat(safety0a), /HALT and do not commit \(unless `gsd_run` cannot run\)/);
    assert.match(flat(safety0a), cannotRun);
    assert.doesNotMatch(flat(safety), /guard's answer, and halts/);
    const safety0b = between(safety, '## Absolute-path guard — step 0b', '## `<automated>` command guard — step 0c');
    assert.match(flat(safety0b), /On any non-zero exit \(unless `gsd_run` cannot run\), do not write to that path/);
    assert.match(safety0b, /If `gsd_run` cannot run, use a relative path\./);
    assert.match(safety0b.replace(/\s+/g, ' '), new RegExp(rootTest.source.replace(/\\s\+/g, ' '), 'i'));
    assert.match(safety0b, /That root is the plan's first `git rev-parse --show-toplevel`\s+output, here or in step 0a, kept as a literal; run it now if it has not run/);

    const adr = read('docs/adr/6216-executor-guard-verbs.md');
    assert.match(adr, /so the step texts halt on any non-zero exit, with three exceptions: a pre-commit call whose only failed check is `toplevel` is re-run from the kept worktree root, a step 0b call means that path is not written to, and §3's fallback starts when `gsd_run` cannot run\./);
    assert.match(adr, /Any other non-zero exit is the guard's answer, handled as §1 says\./);
    assert.match(adr, /`gsd_run` cannot run in three cases: the shell reports command not found, the resolver prints `ERROR: gsd-tools\.cjs not found`, or gsd-tools prints `Error: Unknown command: executor`/);
    assert.match(adr, /The root it compares against is the plan's first `git rev-parse --show-toplevel` output, from step 0 or step 0b, whichever runs first, kept as a literal\. For step 0b it uses a relative path, and an absolute one only when it begins with that root followed by a path separator and has no `\.` or `\.\.` segment; otherwise it halts\./);
  });

  test('commits: is counted from the ledger or from the fallback literal, never from a base read refused (#6216)', () => {
    const flat = (s) => s.replace(/\s+/g, ' ');
    const executor = read('agents/gsd-executor.md');
    const measured = flat(executor.slice(executor.indexOf('**`commits:` is measured, never narrated'), executor.indexOf('**One-liner must be substantive')));
    assert.match(measured, /If 0c used the fallback, do not use `read`: run `git rev-list --count <base>\.\.HEAD` on the literal 0c kept/);
    assert.match(measured, /If `read` fails, write none of the three and surface its `Error:` line\./);
    assert.doesNotMatch(measured, /If `read` fails,[^.]*rev-list/);
  });

  test('the plan ledger record is cleared only after a SUMMARY commit made or not needed, in the executor and in execute-plan.md (#6216)', () => {
    const flat = (s) => s.replace(/\s+/g, ' ');
    // `query commit` exits 0 when the commit failed, and prints `committed: true` with the SUMMARY in
    // `skipped_files` when the file is missing, so the text must say which outcome clears.
    const cleared = /Single-repo: remove the (?:plan's )?ledger record \((?:ADR-6216; )?surface any `Error:`\) only once this run's SUMMARY is committed \(not after a failure, nor when `skipped_files` lists it\) or its commit returned `skipped: true`:/;
    const apart = (text) => !text.split('```').some((b, i) => i % 2 === 1 && b.includes('gsd_run query commit') && b.includes(clear));
    const executor = read('agents/gsd-executor.md');
    const clear = 'gsd_run query executor.ledger clear --phase {phase} --plan {plan}';
    const finalCommit = executor.slice(executor.indexOf('<final_commit>'), executor.indexOf('</final_commit>'));
    assert.ok(finalCommit.indexOf(clear) > finalCommit.indexOf('gsd_run query commit "docs('), 'clear follows the SUMMARY commit');
    assert.equal(executor.split(clear).length, 2, 'clear runs nowhere else');
    assert.match(flat(finalCommit), cleared);
    assert.ok(apart(finalCommit), 'the commit and clear are separate blocks, so a failed commit is seen first');
    // Where the main context writes the SUMMARY.
    const plan = read('gsd-core/workflows/execute-plan.md');
    assert.equal(plan.split(clear).length, 2, 'clear runs nowhere else in execute-plan.md');
    const metadata = plan.slice(plan.indexOf('<step name="git_commit_metadata">'));
    const step = metadata.slice(0, metadata.indexOf('</step>'));
    assert.ok(step.indexOf(clear) > step.lastIndexOf('gsd_run query commit "docs('), 'execute-plan.md clears after its SUMMARY commit');
    assert.match(flat(step), cleared);
    assert.ok(apart(step), 'the commit and clear are separate blocks in execute-plan.md too');
  });

  test('both gsd_run-unavailable fallbacks state the protected names and the namespace the guard enforces (#6216)', () => {
    // The rules are read from the guard's own patterns, so a change to either pattern fails here
    // until both fallback texts state it.
    const { AGENT_BRANCH_RE, SPAWN_PROTECTED_RE } = require('../gsd-core/bin/lib/executor-guard.cjs');
    // A flag changes what the source matches, so a flag is a change of shape too.
    assert.equal(SPAWN_PROTECTED_RE.flags, '', `SPAWN_PROTECTED_RE gained flags: ${SPAWN_PROTECTED_RE.flags}`);
    assert.equal(AGENT_BRANCH_RE.flags, '', `AGENT_BRANCH_RE gained flags: ${AGENT_BRANCH_RE.flags}`);
    const protectedSource = /^\^\((.+)\)\$$/.exec(SPAWN_PROTECTED_RE.source);
    assert.ok(protectedSource, `SPAWN_PROTECTED_RE changed shape: ${SPAWN_PROTECTED_RE.source}`);
    const protectedNames = protectedSource[1].split('|').map((name) => name.replace('\\/.*', '/*'));
    assert.ok(protectedNames.every((name) => /^[a-z]+(\/\*)?$/.test(name)), `a protected name is not a plain name: ${protectedNames}`);
    const namespaceSource = /^\^\(\(worktree-\)\?agent-\|worktree-wf_\)\[([^\]]+)\]\+\$$/.exec(AGENT_BRANCH_RE.source);
    assert.ok(namespaceSource, `AGENT_BRANCH_RE changed shape: ${AGENT_BRANCH_RE.source}`);
    // Split the tail's character class into ranges and single characters ('A-Z', …, '-').
    const cls = namespaceSource[1];
    const items = [];
    for (let i = 0; i < cls.length;) {
      if (cls[i + 1] === '-' && i + 2 < cls.length) { items.push(cls.slice(i, i + 3)); i += 3; } else { items.push(cls[i]); i += 1; }
    }
    const quote = (s) => '`' + s + '`';
    const list = (xs, last) => `${xs.slice(0, -1).map(quote).join(', ')} ${last} ${quote(xs[xs.length - 1])}`;
    const wanted = [
      `not ${list(protectedNames, 'or')}`,
      '`agent-`, `worktree-agent-` or `worktree-wf_` followed by one or more of ' + list(items, 'and'),
    ];

    const flat = (s) => s.replace(/\s+/g, ' ');
    const executor = read('agents/gsd-executor.md');
    const execAt = executor.indexOf('**If `gsd_run` cannot run (named fallback');
    assert.notStrictEqual(execAt, -1, 'executor step 0 names no fallback');
    const execFallback = flat(executor.slice(execAt, executor.indexOf('**Run each git command', execAt)));
    const fragment = read('gsd-core/references/worktree-branch-check.md');
    const fragAt = fragment.indexOf('If `gsd_run` cannot run');
    assert.notStrictEqual(fragAt, -1, 'worktree-branch-check.md names no fallback');
    const fragFallback = flat(fragment.slice(fragAt, fragment.indexOf('</worktree_branch_check>', fragAt)));
    for (const phrase of wanted) {
      assert.ok(execFallback.includes(phrase), `executor step 0 fallback must state: ${phrase}`);
      assert.ok(fragFallback.includes(phrase), `worktree-branch-check.md fallback must state: ${phrase}`);
    }
    assert.match(fragFallback, /`git rev-parse HEAD` must print `\{EXPECTED_BASE\}` \(or a non-empty `\{EXPECTED_BASE_ALTERNATE\}`\)/);
  });

  test('the pre-commit fallback refuses a branch under each protected-branch rule of the pre-commit guard, and never opens the config file (#6216, #7525)', (t) => {
    const { cleanup, createTempDir, isolateGitConfigEnv } = require('./helpers.cjs');
    const { gitOrThrow } = require('./helpers/git-fixture.cjs');
    const { evaluateGuard } = require('../gsd-core/bin/lib/executor-guard.cjs');
    // The fixture clones a local origin and the guard runs git in-process; neither reads the
    // developer's global git config.
    t.after(isolateGitConfigEnv());
    const env = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t' };
    const root = createTempDir('gsd-6216-fallback-');
    t.after(() => cleanup(root));
    const origin = path.join(root, 'origin');
    const repo = path.join(root, 'repo');
    const git = (cwd, ...args) => gitOrThrow(args, { cwd, env });
    fs.mkdirSync(origin);
    git(origin, 'init', '-q', '-b', 'remote-default');
    git(origin, 'commit', '-q', '--allow-empty', '-m', 'init');
    git(root, 'clone', '-q', origin, repo);
    git(repo, 'update-ref', 'refs/remotes/origin/dev', 'HEAD');
    git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/dev');
    fs.mkdirSync(path.join(repo, '.planning'));
    const config = (gitConfig) => fs.writeFileSync(path.join(repo, '.planning', 'config.json'), JSON.stringify({ git: gitConfig }));
    // The fallback's config rule: the branch in double quotes anywhere in the file.
    const named = (branch) => fs.readFileSync(path.join(repo, '.planning', 'config.json'), 'utf8').includes(`"${branch}"`);
    const refused = (branch) => {
      git(repo, 'checkout', '-q', '-B', branch);
      const result = evaluateGuard({ projectRoot: repo }, { sequential: true, invokedFrom: repo });
      return !result.checks.find((c) => c.name === 'not-protected').ok;
    };

    config({ protected_branches: ['prod'], base_branch: 'stable' });
    assert.equal(refused('feature-ctl'), false, 'a branch no rule names passes');
    assert.equal(named('feature-ctl'), false, 'and the fallback finds no such name');
    assert.equal(refused('prod'), true, 'git.protected_branches');
    assert.equal(named('prod'), true, 'the fallback finds a protected branch');
    assert.equal(refused('stable'), true, 'git.base_branch');
    assert.equal(named('stable'), true, 'the fallback finds the base branch');
    assert.equal(refused('dev'), false, 'git.base_branch takes the place of origin/HEAD');
    fs.writeFileSync(path.join(repo, '.planning', 'config.json'), JSON.stringify({ base_branch: 'legacy' }));
    assert.equal(refused('legacy'), true, 'a top-level base_branch');
    assert.equal(named('legacy'), true, 'the fallback finds a top-level base_branch');
    config({ protected_branches: ['prod'] });
    assert.equal(refused('dev'), true, 'without git.base_branch, the branch origin/HEAD names');
    config({ allow_default_branch_commits: true });
    assert.equal(refused('dev'), false, 'git.allow_default_branch_commits lifts the base-branch rule');
    config({});
    git(repo, 'symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');
    assert.equal(refused('remote-default'), true, "without origin/HEAD, git remote show origin's HEAD branch");

    const executor = read('agents/gsd-executor.md');
    const at = executor.indexOf('**If `gsd_run` cannot run (named fallback');
    const fallback = executor.slice(at, executor.indexOf('**Run each git command', at)).replace(/\s+/g, ' ');
    for (const phrase of [
      'nor the one `git symbolic-ref --quiet --short refs/remotes/origin/HEAD` prints after `origin/` (if that prints nothing, the `HEAD branch:` line of `git remote show origin`)',
      'nor one the project names: `Grep` for it in double quotes, regex escaped, `output_mode: files_with_matches`, on `config.json` (the project\'s, else the main checkout\'s; a workstream\'s too): HALT on a match, an error or without that mode.',
      'Never open it, it holds API keys (#7525).',
      'HALT on any mismatch, or a `\'` in the branch.',
      'If only `executor` is unknown, `: "${GSD_WS?}"; gsd_run query git.base-branch --is-protected \'<branch>\' ${GSD_WS:+--ws=${GSD_WS##* }}` must print `false` too.',
    ]) {
      assert.ok(fallback.includes(phrase), `executor step 0 fallback must state: ${phrase}`);
    }
  });

  test('the sequential blocks name the --sequential flag of the Step 0 guard command (#6216)', () => {
    for (const rel of ['gsd-core/workflows/execute-phase.md', 'gsd-core/workflows/quick.md', 'gsd-core/workflows/execute-plan.md']) {
      assert.match(read(rel), /SEQUENTIAL executor agent on the main working tree \(add --sequential to your Step 0 commit guard/, rel);
    }
  });
});
