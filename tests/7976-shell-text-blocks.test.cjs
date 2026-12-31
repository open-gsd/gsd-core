'use strict';

/**
 * #7976: the shipped shell blocks that pass the graph path, the memory wing and the base branch to a
 * program. Each block is taken from its Markdown file and run with stand-in programs: the program must
 * get the value as one argument, without a change. A refused value stops the block.
 */

// #6053: the fences run below guard GSD_WS; a user's shell has it set (empty without a workstream).
process.env.GSD_WS = '';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runGit, runHook, OUTCOME } = require('./helpers/process-seam.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { createTempDir, cleanup, runGsdTools } = require('./helpers.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { isShellUnsafeText } = require('../gsd-core/bin/lib/io.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const ROOT = path.join(__dirname, '..');

// zsh is the macOS default shell. A shell that is not installed is left out; bash always runs.
const SHELLS = ['bash', 'zsh'].filter((shell) => {
  const r = runHook('--version', [], { interpreter: shell });
  return r.outcome === OUTCOME.EXITED && r.exitCode === 0;
});

/**
 * The `bash` fences of a shipped file that hold `marker`, without the indentation of the fence. A
 * fence with a heredoc keeps the shipped text: its end word must start at column 0.
 */
function blocks(file, marker) {
  const found = [];
  let indent = null;
  let body = [];
  for (const line of splitLines(fs.readFileSync(path.join(ROOT, file), 'utf8'))) {
    if (indent === null) {
      const open = /^(\s*)```bash\s*$/.exec(line);
      if (open) [indent, body] = [open[1].length, []];
    } else if (/^\s*```\s*$/.test(line)) {
      const heredoc = body.some((text) => /(?<!<)<<-?(?!<)\s*['"\\]?[A-Za-z_]/.test(text));
      const shown = heredoc ? body : body.map((text) => (text.slice(0, indent).trim() === '' ? text.slice(indent) : text));
      if (shown.some((text) => text.includes(marker))) found.push(shown.join('\n'));
      indent = null;
    } else {
      body.push(line);
    }
  }
  assert.notEqual(found.length, 0, `${file} must carry a bash block with ${marker}`);
  return found;
}

// Each stand-in writes one line for each call: `<name><arg><arg>`.
const RECORD = 'record() { { for a in "$@"; do printf "<%s>" "$a"; done; printf "\\n"; } >>"$CALL_LOG"; }';
const GSD_RUN = [
  'gsd_run() {',
  '  case "$*" in',
  '    *"--pick graph_path"*) printf %s "$GRAPH_VALUE"; return "${GRAPH_EXIT:-0}" ;;',
  '    *"config-get mempalace.wing "*) printf %s "$WING_VALUE"; return "${CONFIG_EXIT:-0}" ;;',
  '    *"config-get project_code "*) printf %s "$CODE_VALUE"; return "${CODE_EXIT:-0}" ;;',
  '    *"--pick project_folder_name"*) printf %s "$FOLDER_VALUE"; return "${FOLDER_EXIT:-0}" ;;',
  '    *"git.base-branch"*) printf %s "$BASE_VALUE"; return "${BASE_EXIT:-0}" ;;',
  '    *"planning.inspect"*) printf %s "$PLANNING_VALUE" ;;',
  '    *"phase.next-decimal"*) printf 999.1 ;;',
  '    *"generate-slug"*) printf slug ;;',
  '    *"init.quick-batch"*) return "${SETTINGS_EXIT:-0}" ;;',
  '  esac',
  '}',
].join('\n');
const STAND_INS = [
  RECORD,
  GSD_RUN,
  'graphify() { record graphify "$@"; }',
  'mempalace() { record mempalace "$@"; [ "$1" != daemon ] || return "${PROBE_EXIT:-0}"; }',
  'git() { record git "$@"; [ "$1 $2" != "branch --show-current" ] || printf %s "$BRANCH_VALUE"; [ "$1" != checkout ] || return "${CHECKOUT_EXIT:-0}"; }',
].join('\n');

/** Run a block in `shell` and give back the calls of the stand-ins and the result of the process. */
function run(t, shell, script, env = {}, folder = 'project') {
  const home = createTempDir('gsd-7976-block-');
  t.after(() => cleanup(home));
  const cwd = path.join(home, folder);
  fs.mkdirSync(cwd);
  const log = path.join(home, 'calls.log');
  fs.writeFileSync(log, '');
  const args = shell === 'bash' ? ['--noprofile', '--norc', '-c'] : ['-f', '-c'];
  const r = runHook(args[0], [...args.slice(1), `${STAND_INS}\n${script}`], {
    interpreter: shell,
    cwd,
    env: { ...process.env, GSD_WS: '', CALL_LOG: log, GRAPH_VALUE: '', WING_VALUE: '', CODE_VALUE: '', FOLDER_VALUE: '', ...env },
  });
  assert.equal(r.outcome, OUTCOME.EXITED, `${shell} did not complete: ${r.summary}`);
  return { ...r, log: fs.readFileSync(log, 'utf8') };
}

const calls = (...args) => run(...args).log;

// The blocks that take the base branch from GSD.
const BASE_SITES = [
  'gsd-core/workflows/execute-phase.md',
  'gsd-core/workflows/quick.md',
  'gsd-core/workflows/pr-branch.md',
  'gsd-core/workflows/ship.md',
  'gsd-core/workflows/complete-milestone.md',
];

/** A planning root with one phase folder, in a temporary directory. */
function planningRoot(t, folder) {
  const root = createTempDir('gsd-7976-planning-');
  t.after(() => cleanup(root));
  fs.mkdirSync(path.join(root, 'phases', folder), { recursive: true });
  return root;
}

// Real git, without the configuration of the machine that runs the test.
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

/** A repository on the branch `work`, with `main` at the same commit and a tracked file in `src/`. */
function repository(t) {
  const dir = createTempDir('gsd-7976-git-');
  t.after(() => cleanup(dir));
  const git = (...args) => gitOrThrow(args, { cwd: dir, env: GIT_ENV }).trim();
  const commit = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
    git('add', file);
    git('commit', '-m', file);
  };
  /** Commit `file` on a branch; a new branch starts at `work`. */
  const branch = (name, file, text) => {
    if (name === 'main') git('checkout', 'main');
    else git('checkout', '-b', name, 'work');
    commit(file, text);
  };
  git('init', '-b', 'main');
  git('config', 'user.email', 't@example.test');
  git('config', 'user.name', 't');
  git('config', 'commit.gpgsign', 'false');
  commit('src/file.txt', 'start\n');
  git('checkout', '-b', 'work');
  return { dir, git, branch };
}

/** Run the merge block of complete-milestone that holds `marker` in `dir`, after the lines of `standIn`. */
function merge(shell, dir, marker, env, standIn = '') {
  const [block] = blocks('gsd-core/workflows/complete-milestone/detail/elaboration.md', marker);
  const args = shell === 'bash' ? ['--noprofile', '--norc', '-c'] : ['-f', '-c'];
  const r = runHook(args[0], [...args.slice(1), `${standIn}\n${block}`], { interpreter: shell, cwd: dir, env: { ...GIT_ENV, ...env } });
  assert.equal(r.outcome, OUTCOME.EXITED, `${shell} did not complete: ${r.summary}`);
  return r;
}

const VALUES = ['a b', "it's", 'a`b', 'a$(echo x)b'];

const GRAPH_SITES = ['gsd-core/references/planner-load-graph-context.md', 'agents/gsd-phase-researcher.md'];

const WING_SITES = [
  ['commands/gsd/mempalace-capture.md', 'mempalace mine'],
  ['commands/gsd/mempalace-recall.md', 'mempalace wake-up'],
  ['capabilities/mempalace/fragments/recall-discuss.md', 'mempalace wake-up'],
  ['agents/gsd-mempalace-curator.md', 'mempalace sync'],
  ['agents/gsd-mempalace-curator.compact.md', 'mempalace sync'],
  ['gsd-core/references/debugger-semantic-recall.md', 'mempalace search'],
  ['gsd-core/references/debugger-semantic-recall.md', 'mempalace mine'],
];

// The blocks that file drawers.
const MINE_SITES = ['commands/gsd/mempalace-capture.md', 'gsd-core/references/debugger-semantic-recall.md'];

// The blocks that search, with the placeholder of the search text.
const SEARCH_SITES = [
  ['commands/gsd/mempalace-recall.md', 'mempalace wake-up', '<topic>'],
  ['capabilities/mempalace/fragments/recall-discuss.md', 'mempalace wake-up', '<phase topic>'],
  ['gsd-core/references/debugger-semantic-recall.md', 'mempalace search', '<symptoms>'],
];

/** The wing of each `mempalace` call that takes `--wing`. */
const wings = (log) => [...log.matchAll(/<--wing><([^\n]*?)>(?=<|\n)/g)].map((m) => m[1]);

describe('#7976: shipped shell blocks pass each value as one argument', { skip: skipUnless('bash') }, () => {
  for (const shell of SHELLS) {
    for (const value of VALUES) {
      for (const file of GRAPH_SITES) {
        test(`${shell}: ${file}: graph path ${value}`, (t) => {
          const [block] = blocks(file, '--graph');
          const log = calls(t, shell, block, { GRAPH_VALUE: value });
          assert.ok(log.includes(`<--graph><${value}><--budget>`), log);
        });
      }

      for (const [file, marker] of WING_SITES) {
        test(`${shell}: ${file}: wing ${value}`, (t) => {
          const [block] = blocks(file, marker);
          const found = wings(calls(t, shell, block, { WING_VALUE: value }));
          assert.notEqual(found.length, 0);
          assert.deepEqual([...new Set(found)], [value]);
        });
      }
    }

    for (const [file, marker] of WING_SITES) {
      test(`${shell}: ${file} (${marker}): without a wing, project_code and then the name of the project folder`, (t) => {
        const [block] = blocks(file, marker);
        for (const unset of ['', 'null']) {
          const code = wings(calls(t, shell, block, { WING_VALUE: unset, CODE_VALUE: 'CODE' }));
          assert.deepEqual([...new Set(code)], ['CODE']);
          // The shell is in a folder below the project. GSD names the project folder.
          const env = { WING_VALUE: unset, CODE_VALUE: unset, FOLDER_VALUE: "my 'folder" };
          assert.deepEqual([...new Set(wings(calls(t, shell, block, env, 'src')))], ["my 'folder"]);
        }
      });
    }

    // #6266, #4700: without a running daemon a mine takes the direct route.
    for (const file of MINE_SITES) {
      test(`${shell}: ${file}: the mine takes the direct route with the wing as one argument`, (t) => {
        const [block] = blocks(file, 'mempalace mine');
        const log = calls(t, shell, block, { WING_VALUE: 'a b', PROBE_EXIT: '1' });
        assert.ok(log.includes('<--wing><a b><--direct>\n'), log);
      });
    }

    // The search text is free text: it arrives as one argument, without a change, and is no option.
    for (const [file, marker, placeholder] of SEARCH_SITES) {
      /** The block, with `text` on the line that the document gives to the search text. */
      const withText = (text) => {
        const lines = blocks(file, marker)[0].split('\n');
        const at = lines.indexOf(placeholder);
        assert.notEqual(at, -1, `${file} must give ${placeholder} its own line`);
        lines[at] = text;
        return lines.join('\n');
      };
      for (const text of ['say "hi"', "it's", 'a`b', 'a$(echo x)b', 'one\ntwo', '-x --results 9']) {
        test(`${shell}: ${file}: search text ${JSON.stringify(text)}`, (t) => {
          const log = calls(t, shell, withText(text), { WING_VALUE: 'W' });
          assert.ok(log.includes(`<mempalace><search><--wing><W><--><${text}>\n`), log);
        });
      }
      test(`${shell}: ${file}: an empty search text makes no search`, (t) => {
        const result = run(t, shell, withText(''), { WING_VALUE: 'W' });
        assert.equal(result.exitCode, 0, result.stderr);
        assert.ok(!result.log.includes('<search>'), result.log);
      });
    }

    // #7876: a failed GSD call stops its block, also in a recall step that the run does without.
    for (const [file, marker] of WING_SITES) {
      test(`${shell}: ${file}: a failed config-get stops the block`, (t) => {
        const [block] = blocks(file, marker);
        const result = run(t, shell, block, { CONFIG_EXIT: '1' });
        assert.notEqual(result.exitCode, 0);
        assert.equal(result.log, '');
      });
    }

    for (const file of GRAPH_SITES) {
      test(`${shell}: ${file}: a failed read of the graph path stops before graphify`, (t) => {
        const [block] = blocks(file, '--graph');
        const result = run(t, shell, block, { GRAPH_EXIT: '3' });
        assert.equal(result.exitCode, 3, result.stderr);
        assert.equal(result.log, '');
      });
    }

    // `mempalace sync --apply` removes drawers, so no block uses a wing that nothing named.
    for (const [file, marker] of WING_SITES) {
      for (const [name, env] of [
        ['no project folder', { FOLDER_VALUE: '' }],
        ['a null answer', { FOLDER_VALUE: 'null' }],
        ['a failed read of the folder name', { FOLDER_VALUE: 'project', FOLDER_EXIT: '1' }],
      ]) {
        test(`${shell}: ${file} (${marker}): ${name} stops the block`, (t) => {
          const [block] = blocks(file, marker);
          const result = run(t, shell, block, env);
          assert.notEqual(result.exitCode, 0);
          assert.equal(result.log, '');
        });
      }
    }

    for (const [file, marker] of WING_SITES) {
      test(`${shell}: ${file}: a failed read of project_code stops the block`, (t) => {
        const [block] = blocks(file, marker);
        const result = run(t, shell, block, { CODE_EXIT: '1' });
        assert.notEqual(result.exitCode, 0);
        assert.equal(result.log, '');
      });
    }

    for (const file of BASE_SITES) {
      // A failed call keeps its status (#7876). An empty answer with status 0 stops too (#7976).
      // The stub prints no error text, so the block itself prints nothing for a failed call.
      for (const [name, env, exitCode, stderr] of [
        ['a non-zero exit', { BASE_VALUE: 'main', BASE_EXIT: '3' }, 3, /^(?![\s\S]*gave no base branch)/],
        ['an empty answer', {}, 1, /git\.base-branch gave no base branch/],
      ]) {
        test(`${shell}: ${file}: ${name} from git.base-branch stops the block`, (t) => {
          const [block] = blocks(file, 'query git.base-branch');
          const result = run(t, shell, block, env);
          assert.equal(result.exitCode, exitCode, result.stderr);
          assert.match(result.stderr, stderr);
          assert.doesNotMatch(result.log, /<git><(fetch|switch|rev-list)>/);
        });
      }
    }

    // Parity: the pattern of cleanup.md and the predicate of GSD refuse the same names. The refused
    // folder comes after a permitted one, which must not be printed then.
    test(`${shell}: cleanup.md refuses the same folder names as GSD`, { skip: process.platform === 'win32' }, (t) => {
      const [block] = blocks('gsd-core/workflows/cleanup.md', '/phases/*/');
      // Every printable ASCII character but the path separator, tab, LF, CR and one letter outside ASCII.
      const printable = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).filter((c) => c !== '/');
      for (const c of [...printable, '\t', '\n', '\r', 'ä']) {
        const folder = `02-a${c}b`;
        const root = planningRoot(t, '01-alpha');
        fs.mkdirSync(path.join(root, 'phases', folder));
        const result = run(t, shell, block, { PLANNING_VALUE: root });
        if (isShellUnsafeText(folder)) {
          assert.equal(result.exitCode, 1, JSON.stringify(folder));
          assert.match(result.stderr, /Rename the folder/);
          assert.equal(result.stdout, '', JSON.stringify(folder));
        } else {
          assert.equal(result.exitCode, 0, result.stderr);
          assert.equal(result.stdout, `${root}/phases/01-alpha/\n${root}/phases/${folder}/\n`);
        }
      }
    });

    test(`${shell}: add-backlog.md: a refused setting stops the block before the ROADMAP entry`, (t) => {
      // #7877: each block of this workflow is one call, so the check has a block of its own.
      const [block] = blocks('gsd-core/workflows/add-backlog.md', 'init.quick-batch');
      assert.equal(run(t, shell, block, { SETTINGS_EXIT: '1' }).exitCode, 1);
      assert.equal(run(t, shell, block).exitCode, 0);
      const text = fs.readFileSync(path.join(ROOT, 'gsd-core/workflows/add-backlog.md'), 'utf8');
      assert.ok(text.indexOf('init.quick-batch') < text.indexOf('## Step 3: Write ROADMAP entry'));
    });

    test(`${shell}: loop-hook-dispatch.md: a quick predicate gate passes its JSON as one value`, (t) => {
      const [block] = blocks('gsd-core/references/loop-hook-dispatch.md', 'check predicate --predicate');
      const predicate = JSON.stringify({ kind: 'command-exit-zero', command: 'test "$HOME" = \'a b\' `id`' });
      const filled = block.replace('<hook.check.predicate as compact one-line JSON>', () => predicate);
      // The stand-in of the runtime launcher: it records its arguments and exits as the row says.
      const exec = 'gsd_exec() { record gsd_exec "$@"; printf VERDICT; return "${EXEC_EXIT:-0}"; }';
      const passed = run(t, shell, `${exec}\n${filled}`);
      assert.equal(passed.log, `<gsd_exec><check><predicate><--predicate><${predicate}><--raw>\n`);
      assert.equal(passed.stdout, 'VERDICT\nCHECK_EXIT=0\n');
      assert.equal(run(t, shell, `${exec}\n${filled}`, { EXEC_EXIT: '3' }).stdout, 'VERDICT\nCHECK_EXIT=3\n');
      const missing = run(t, shell, filled);
      assert.equal(missing.exitCode, 1, missing.stderr);
      assert.match(missing.stderr, /gsd_exec is not defined here/);
    });

    for (const [name, env] of [['a failed checkout', { BASE_BRANCH: 'main', CHECKOUT_EXIT: '1' }], ['an empty base branch', { BASE_BRANCH: '' }]]) {
      test(`${shell}: complete-milestone elaboration.md: ${name} stops the block`, (t) => {
        for (const block of blocks('gsd-core/workflows/complete-milestone/detail/elaboration.md', 'git checkout "${BASE_BRANCH}"')) {
          const result = run(t, shell, block, { MERGE_STYLE: 'squash', BRANCHING_STRATEGY: 'milestone', MILESTONE_BRANCH: 'm', ...env });
          assert.equal(result.exitCode, 1, result.stderr);
          assert.doesNotMatch(result.log, /<git><(merge|commit)>/);
        }
      });
    }

    // #7976: each block of ship.md is one call, so a push block reads the branch itself.
    test(`${shell}: ship.md: a push block reads the branch and sends it as a full ref`, (t) => {
      const found = blocks('gsd-core/workflows/ship.md', 'origin "refs/heads/');
      assert.equal(found.length, 3);
      for (const block of found) {
        const log = calls(t, shell, block, { BRANCH_VALUE: '+x', PLANNING_VALUE: '/planning' });
        assert.match(log, /<git><push>(<--set-upstream>)?<origin><refs\/heads\/\+x>\n/);
      }
    });

    test(`${shell}: ship.md: a push block without a current branch stops before the push`, (t) => {
      for (const block of blocks('gsd-core/workflows/ship.md', 'origin "refs/heads/')) {
        const result = run(t, shell, block, { BRANCH_VALUE: '', PLANNING_VALUE: '/planning' });
        assert.equal(result.exitCode, 1, result.stderr);
        assert.doesNotMatch(result.log, /<git><push>/);
      }
    });

    // #7976: the earlier steps remove REQUIREMENTS.md and edit STATE.md. The merge blocks refuse a staged
    // change, so the workflow commits its own changes first.
    for (const [commitDocs, userFile] of [['true', false], ['false', false], ['true', true], ['false', true]]) {
      test(`${shell}: complete-milestone: with commit_docs ${commitDocs}${userFile ? ' and a staged file of the user' : ''}, the merge after the removal of REQUIREMENTS.md`, (t) => {
        const { dir, git } = repository(t);
        const planning = path.join(dir, '.planning');
        fs.mkdirSync(planning);
        const config = { commit_docs: commitDocs === 'true', branching_strategy: 'milestone' };
        fs.writeFileSync(path.join(planning, 'config.json'), JSON.stringify(config));
        fs.writeFileSync(path.join(planning, 'ROADMAP.md'), '# Roadmap\n');
        fs.writeFileSync(path.join(planning, 'STATE.md'), '# State\n');
        fs.writeFileSync(path.join(planning, 'REQUIREMENTS.md'), '# Requirements\n');
        git('add', '-A');
        git('commit', '-m', 'planning');
        git('branch', '-f', 'main', 'work');
        fs.writeFileSync(path.join(dir, 'milestone.txt'), 'from work\n');
        // With commit_docs false, GSD commits no planning file, so STATE.md does not differ between the branches.
        if (commitDocs === 'true') fs.writeFileSync(path.join(planning, 'STATE.md'), '# State\n\nof the milestone\n');
        git('add', '-A');
        git('commit', '-m', 'milestone work');
        if (commitDocs === 'true') fs.appendFileSync(path.join(planning, 'STATE.md'), 'edit of update_state\n');
        if (userFile) {
          fs.writeFileSync(path.join(dir, 'mine.txt'), 'of the user\n');
          git('add', 'mine.txt');
        }

        const args = shell === 'bash' ? ['--noprofile', '--norc', '-c'] : ['-f', '-c'];
        const gsdRun = 'gsd_run() { "$GSD_NODE" "$GSD_TOOLS" "$@"; }';
        const env = { ...GIT_ENV, GSD_NODE: process.execPath, GSD_TOOLS: path.join(ROOT, 'gsd-core', 'bin', 'gsd-tools.cjs') };
        // The block that removes the requirements file, then the block that commits STATE.md.
        const [remove] = blocks('gsd-core/workflows/complete-milestone.md', 'git rm "$REQUIREMENTS_PATH"');
        const [state] = blocks('gsd-core/workflows/complete-milestone.md', 'docs: update state for');
        for (const block of [remove, state]) {
          const r = runHook(args[0], [...args.slice(1), `${gsdRun}\n${block}`], { interpreter: shell, cwd: dir, env });
          assert.equal(r.outcome, OUTCOME.EXITED, r.summary);
          assert.equal(r.exitCode, 0, r.stderr);
        }
        const result = merge(shell, dir, 'merge_one', {
          MERGE_STYLE: 'squash', BASE_BRANCH: 'main', BRANCHING_STRATEGY: 'milestone', MILESTONE_BRANCH: 'work', COMMIT_DOCS: commitDocs,
        });

        assert.equal(git('ls-tree', '--name-only', 'work', '--', '.planning/REQUIREMENTS.md'), '');
        if (userFile) {
          assert.equal(result.exitCode, 1, result.stderr);
          assert.match(result.stderr, /there are staged changes/);
          assert.equal(git('diff', '--cached', '--name-only'), 'mine.txt');
          return;
        }
        assert.equal(result.exitCode, 0, result.stderr);
        assert.equal(git('show', 'main:milestone.txt'), 'from work');
        assert.equal(git('branch', '--show-current'), 'work');
        assert.equal(git('diff', '--cached', '--name-only'), '');
      });
    }

    for (const mode of ['squash', 'history']) {
      const marker = 'merge_one';
      const env = { MERGE_STYLE: mode, BASE_BRANCH: 'main', BRANCHING_STRATEGY: 'phase', PHASE_BRANCHES: 'p1\np2', COMMIT_DOCS: 'false' };
      const onMain = { MERGE_STYLE: mode, BASE_BRANCH: 'main', BRANCHING_STRATEGY: 'milestone', MILESTONE_BRANCH: 'p1', COMMIT_DOCS: 'false' };

      /** `work` holds `files`; `p1` and then `main` change them as given. `null` deletes a file. */
      const diverged = (t, files, fromP1, fromMain, folder = '.') => {
        const { dir, git } = repository(t);
        const write = (changes, message) => {
          for (const [file, text] of Object.entries(changes)) {
            const target = path.join(dir, folder, file);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            if (text === null) fs.unlinkSync(target);
            else fs.writeFileSync(target, text);
          }
          git('add', '-A');
          git('commit', '-m', message);
        };
        write(files, 'files');
        git('branch', '-f', 'main', 'work');
        git('checkout', '-b', 'p1');
        write(fromP1, 'p1');
        git('checkout', 'main');
        write(fromMain, 'main');
        git('checkout', 'work');
        return { dir, git, cwd: path.join(dir, folder) };
      };

      /** The index and the changed files, as git and the disk show them. */
      const state = ({ dir, git }, files) => [git('ls-files', '-s'), ...files.map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))];

      test(`${shell}: ${mode} merge: a conflict inside and outside .planning/ changes nothing after the failed merge`, (t) => {
        const files = { '.planning/STATE.md': 'start\n' };
        const changes = (n) => ({ '.planning/STATE.md': `from ${n}\n`, 'src/file.txt': `from ${n}\n` });
        const names = ['.planning/STATE.md', 'src/file.txt'];
        const plain = diverged(t, files, changes('p1'), changes('main'));
        plain.git('checkout', 'main');
        const failed = runGit(['merge', ...(mode === 'squash' ? ['--squash'] : ['--no-ff', '--no-commit']), 'refs/heads/p1'], { cwd: plain.dir, env: GIT_ENV });
        assert.equal(failed.exitCode, 1, failed.stderr);
        const run1 = diverged(t, files, changes('p1'), changes('main'));
        const result = merge(shell, run1.cwd, marker, onMain);
        assert.equal(result.exitCode, 1, result.stderr);
        assert.deepEqual(state(run1, names), state(plain, names));
      });

      test(`${shell}: ${mode} merge: without commit_docs a .planning/ file that p1 deleted keeps the text of the base`, (t) => {
        const repo = diverged(t, { '.planning/a.md': 'start\n' }, { '.planning/a.md': null, 'p1.txt': 'from p1\n' }, { '.planning/a.md': 'from main\n' });
        const result = merge(shell, repo.cwd, marker, onMain);
        assert.equal(result.exitCode, 0, result.stderr);
        assert.equal(repo.git('show', 'main:p1.txt'), 'from p1');
        assert.equal(repo.git('show', 'main:.planning/a.md'), 'from main');
      });

      test(`${shell}: ${mode} merge: a conflict on a .planning/ path that the base does not have changes nothing`, (t) => {
        const repo = diverged(t, { '.planning/a.md': 'start\n' }, { '.planning/a.md': 'from p1\n', 'p1.txt': 'from p1\n' }, { '.planning/a.md': null });
        const result = merge(shell, repo.cwd, marker, onMain);
        assert.equal(result.exitCode, 1, result.stderr);
        assert.match(result.stderr, /stopped on a conflict.*You started on work\./);
        assert.equal(repo.git('status', '--porcelain'), 'DU .planning/a.md\nA  p1.txt');
      });

      const phases = { ...env, PHASE_BRANCHES: 'p1\np2' };

      test(`${shell}: ${mode} merge: without commit_docs two branches that both change STATE.md both arrive`, (t) => {
        const { git, dir, branch } = repository(t);
        branch('main', '.planning/STATE.md', 'start\n');
        git('branch', '-f', 'work', 'main');
        for (const name of ['p1', 'p2']) {
          branch(name, '.planning/STATE.md', `from ${name}\n`);
          fs.writeFileSync(path.join(dir, `${name}.txt`), `from ${name}\n`);
          git('add', `${name}.txt`);
          git('commit', '-m', name);
        }
        git('checkout', 'work');
        const result = merge(shell, dir, marker, phases);
        assert.equal(result.exitCode, 0, result.stderr);
        assert.equal(git('show', 'main:p2.txt'), 'from p2');
        assert.equal(git('show', 'main:.planning/STATE.md'), 'start');
        assert.equal(git('status', '--porcelain'), '');
      });

      test(`${shell}: ${mode} merge: an ignored .planning/ file that a branch has stops and keeps its text`, (t) => {
        const { git, dir, branch } = repository(t);
        branch('p1', '.planning/notes.md', 'from p1\n');
        git('checkout', 'work');
        fs.writeFileSync(path.join(dir, '.git', 'info', 'exclude'), '.planning/\n');
        fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.planning', 'notes.md'), 'of the user\n');
        const result = merge(shell, dir, marker, onMain);
        assert.equal(result.exitCode, 1, result.stderr);
        assert.match(result.stderr, /git does not track what is at \.planning\/notes\.md, and p1 has/);
        assert.equal(git('branch', '--show-current'), 'work');
        assert.equal(fs.readFileSync(path.join(dir, '.planning', 'notes.md'), 'utf8'), 'of the user\n');
      });

      // A letter outside ASCII is a case of its own: git's `icase` does not fold it.
      for (const [mine, theirs] of [['STATE.md', 'state.md'], ['\u00c4.md', '\u00e4.md']]) {
        test(`${shell}: ${mode} merge: an ignored ${mine} with ${theirs} in the branch stops and is kept`, (t) => {
          const { git, dir, branch } = repository(t);
          // The disk decides, not the platform.
          fs.writeFileSync(path.join(dir, '.git', 'case-probe'), '');
          if (!fs.existsSync(path.join(dir, '.git', 'CASE-PROBE'))) return t.skip('the disk is case-sensitive');
          branch('p1', `.planning/${theirs}`, 'from p1\n');
          git('checkout', 'work');
          fs.writeFileSync(path.join(dir, '.git', 'info', 'exclude'), '.planning/\n');
          fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });
          fs.writeFileSync(path.join(dir, '.planning', mine), 'of the user\n');
          const result = merge(shell, dir, marker, onMain);
          assert.equal(result.exitCode, 1, result.stderr);
          assert.match(result.stderr, /git does not track what is at/);
          assert.equal(fs.readFileSync(path.join(dir, '.planning', mine), 'utf8'), 'of the user\n');
        });
      }

      // An empty folder stops too: the block does not look into a folder to tell what it holds.
      for (const [name, file] of [['only empty folders', null], ['an ignored file', 'my.note']]) {
        test(`${shell}: ${mode} merge: a folder with ${name} where the branch has a file stops`, (t) => {
          const { git, dir, branch } = repository(t);
          branch('p1', '.planning/x', 'from p1\n');
          git('checkout', 'work');
          fs.writeFileSync(path.join(dir, '.git', 'info', 'exclude'), '.planning/\n');
          fs.mkdirSync(path.join(dir, '.planning', 'x', 'empty'), { recursive: true });
          if (file) fs.writeFileSync(path.join(dir, '.planning', 'x', file), 'of the user\n');
          const before = git('rev-parse', 'main');
          const result = merge(shell, dir, marker, onMain);
          assert.equal(result.exitCode, 1, result.stderr);
          assert.match(result.stderr, /git does not track what is at \.planning\/x, and p1 has/);
          assert.equal(git('rev-parse', 'main'), before);
          assert.equal(fs.statSync(path.join(dir, '.planning', 'x', 'empty')).isDirectory(), true);
          if (file) assert.equal(fs.readFileSync(path.join(dir, '.planning', 'x', file), 'utf8'), 'of the user\n');
        });
      }

      test(`${shell}: ${mode} merge: a folder with the shape of a repository runs no command of its config`, (t) => {
        const { git, dir, branch } = repository(t);
        branch('p1', '.planning/x', 'from p1\n');
        git('checkout', 'work');
        fs.writeFileSync(path.join(dir, '.git', 'info', 'exclude'), '.planning/\n');
        const folder = path.join(dir, '.planning', 'x');
        for (const sub of ['objects', 'refs']) fs.mkdirSync(path.join(folder, sub), { recursive: true });
        const ran = path.join(dir, '.git', 'ran');
        const command = path.join(dir, '.git', 'command.sh');
        fs.writeFileSync(command, `#!/bin/sh\necho ran > '${ran.replace(/\\/g, '/')}'\n`, { mode: 0o755 });
        fs.writeFileSync(path.join(folder, 'HEAD'), 'ref: refs/heads/main\n');
        fs.writeFileSync(path.join(folder, 'config'), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = ${command.replace(/\\/g, '/')}\n`);
        const result = merge(shell, dir, marker, onMain);
        assert.equal(result.exitCode, 1, result.stderr);
        assert.equal(fs.existsSync(ran), false);
      });

      test(`${shell}: ${mode} merge: an untracked state.md beside the tracked STATE.md does not stop`, (t) => {
        const { git, dir, branch } = repository(t);
        // The disk decides, not the platform.
        fs.writeFileSync(path.join(dir, '.git', 'case-probe'), '');
        if (fs.existsSync(path.join(dir, '.git', 'CASE-PROBE'))) return t.skip('the disk ignores letter case');
        branch('main', '.planning/STATE.md', 'start\n');
        git('branch', '-f', 'work', 'main');
        branch('p1', '.planning/STATE.md', 'from p1\n');
        git('checkout', 'work');
        fs.writeFileSync(path.join(dir, '.planning', 'state.md'), 'of the user\n');
        const result = merge(shell, dir, marker, onMain);
        assert.equal(result.exitCode, 0, result.stderr);
        assert.equal(fs.readFileSync(path.join(dir, '.planning', 'state.md'), 'utf8'), 'of the user\n');
      });

      // git tracks `x/a`, and the folder on disk is `X`. The setting must not decide.
      test(`${shell}: ${mode} merge: core.ignorecase false on a disk that ignores letter case keeps the note`, (t) => {
        const { git, dir, branch } = repository(t);
        // The disk decides, not the platform.
        fs.writeFileSync(path.join(dir, '.git', 'case-probe'), '');
        if (!fs.existsSync(path.join(dir, '.git', 'CASE-PROBE'))) return t.skip('the disk is case-sensitive');
        branch('main', '.planning/x/a', 'start\n');
        git('branch', '-f', 'work', 'main');
        git('checkout', '-b', 'p1', 'work');
        git('rm', '-r', '-q', '.planning/x');
        fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.planning', 'x'), 'from p1\n');
        git('add', '.planning/x');
        git('commit', '-m', 'p1');
        git('checkout', 'work');
        git('config', 'core.ignorecase', 'false');
        fs.renameSync(path.join(dir, '.planning', 'x'), path.join(dir, '.planning', 'T'));
        fs.renameSync(path.join(dir, '.planning', 'T'), path.join(dir, '.planning', 'X'));
        fs.writeFileSync(path.join(dir, '.git', 'info', 'exclude'), '*.note\n');
        const note = path.join(dir, '.planning', 'X', 'my.note');
        fs.writeFileSync(note, 'of the user\n');
        const result = merge(shell, dir, marker, onMain);
        assert.equal(result.exitCode, 1, result.stderr);
        assert.equal(fs.readFileSync(note, 'utf8'), 'of the user\n');
      });

      test(`${shell}: ${mode} merge: an ignored file where the branch has a folder stops and is kept`, (t) => {
        const { git, dir, branch } = repository(t);
        branch('p1', '.planning/x/y', 'from p1\n');
        git('checkout', 'work');
        fs.writeFileSync(path.join(dir, '.git', 'info', 'exclude'), '.planning/\n');
        fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.planning', 'x'), 'of the user\n');
        const result = merge(shell, dir, marker, onMain);
        assert.equal(result.exitCode, 1, result.stderr);
        assert.match(result.stderr, /git does not track what is at \.planning\/x, and p1 has \.planning\/x\/y/);
        assert.equal(git('branch', '--show-current'), 'work');
        assert.equal(fs.readFileSync(path.join(dir, '.planning', 'x'), 'utf8'), 'of the user\n');
      });

      test(`${shell}: ${mode} merge: an ignored file in a folder where the branch has a file stops and is kept`, (t) => {
        const { git, dir, branch } = repository(t);
        branch('main', '.planning/x/a', 'start\n');
        git('branch', '-f', 'work', 'main');
        git('checkout', '-b', 'p1', 'work');
        git('rm', '-r', '-q', '.planning/x');
        fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.planning', 'x'), 'from p1\n');
        git('add', '.planning/x');
        git('commit', '-m', 'p1');
        git('checkout', 'work');
        fs.writeFileSync(path.join(dir, '.git', 'info', 'exclude'), '*.note\n');
        fs.writeFileSync(path.join(dir, '.planning', 'x', 'my.note'), 'of the user\n');
        const result = merge(shell, dir, marker, onMain);
        assert.equal(result.exitCode, 1, result.stderr);
        assert.match(result.stderr, /git does not track what is at \.planning\/x, and p1 has \.planning\/x/);
        assert.equal(fs.readFileSync(path.join(dir, '.planning', 'x', 'my.note'), 'utf8'), 'of the user\n');
      });

      for (const [name, change, message] of [
        ['no base branch', { BASE_BRANCH: '' }, /there is no base branch/],
        ['no branch to merge', { MILESTONE_BRANCH: '' }, /there is no branch to merge/],
        ['a strategy without branches', { BRANCHING_STRATEGY: 'none' }, /there is no branch to merge/],
        ['a base that is not a local commit', { BASE_BRANCH: 'absent' }, /there is no local branch absent/],
        ['a branch that is not a local commit', { MILESTONE_BRANCH: 'absent' }, /there is no local branch absent/],
      ]) {
        test(`${shell}: ${mode} merge: ${name} stops before a checkout`, (t) => {
          const { git, dir, branch } = repository(t);
          branch('p1', 'p1.txt', 'from p1\n');
          git('checkout', 'work');
          const result = merge(shell, dir, marker, { ...onMain, ...change });
          assert.equal(result.exitCode, 1, result.stderr);
          assert.match(result.stderr, message);
          assert.equal(git('branch', '--show-current'), 'work');
        });
      }

      test(`${shell}: ${mode} merge: a staged file stops the block and stays staged`, (t) => {
        const { git, dir, branch } = repository(t);
        branch('p1', 'p1.txt', 'from p1\n');
        git('checkout', 'work');
        fs.writeFileSync(path.join(dir, 'mine.txt'), 'of the user\n');
        git('add', 'mine.txt');
        const before = git('rev-parse', 'main');
        const result = merge(shell, dir, marker, onMain);
        assert.equal(result.exitCode, 1, result.stderr);
        assert.match(result.stderr, /there are staged changes/);
        assert.equal(git('rev-parse', 'main'), before);
        assert.equal(git('status', '--porcelain'), 'A  mine.txt');
      });

      test(`${shell}: ${mode} merge: a rename into .planning/ with a conflict changes nothing`, (t) => {
        const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
        const text = (word) => `${lines.map((l, i) => (i === 14 ? word : l)).join('\n')}\n`;
        const { git, dir } = diverged(t, { 'src/big.txt': text('start') }, { 'src/big.txt': null, '.planning/big.txt': text('p1') }, { 'src/big.txt': text('main') });
        const result = merge(shell, dir, marker, onMain);
        assert.equal(result.exitCode, 1, result.stderr);
        assert.match(result.stderr, /a file moved into \.planning\/ as \.planning\/big\.txt/);
        assert.doesNotMatch(result.stderr, /git reset/);
        // A squash of this branch again would remove the file that the user puts back.
        assert.match(result.stderr, mode === 'squash' ? /Then run this block for the branches after this one only\./ : /Then run this block again\./);
        assert.match(git('status', '--porcelain'), /^UU \.planning\/big\.txt$/m);
      });

      test(`${shell}: ${mode} merge: a commit that a hook refuses stops before the next branch`, (t) => {
        const { git, dir, branch } = repository(t);
        branch('p1', 'p1.txt', 'from p1\n');
        branch('p2', 'p2.txt', 'from p2\n');
        git('checkout', 'work');
        fs.writeFileSync(path.join(dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
        const result = merge(shell, dir, marker, phases);
        assert.equal(result.exitCode, 1, result.stderr);
        assert.match(result.stderr, /the commit for p1 failed/);
        assert.equal(fs.existsSync(path.join(dir, 'p2.txt')), false);
      });

      // With history, the merge commit is still to be made when the branch changes only .planning/.
      test(`${shell}: ${mode} merge: a refused commit for a change only in .planning/`, (t) => {
        const { git, dir, branch } = repository(t);
        branch('p1', '.planning/notes.md', 'from p1\n');
        git('checkout', 'work');
        fs.writeFileSync(path.join(dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
        const result = merge(shell, dir, marker, onMain);
        // A squash has nothing to commit here, so it goes on.
        assert.equal(result.exitCode, mode === 'history' ? 1 : 0, result.stderr);
      });

      for (const [name, folder] of [['ä.md', '.'], ['a*b.md', '.'], ['STATE.md', 'sub']]) {
        test(`${shell}: ${mode} merge: without commit_docs a conflict in ${folder}/.planning/${name} goes on`, { skip: process.platform === 'win32' && name.includes('*') }, (t) => {
          const file = `.planning/${name}`;
          const repo = diverged(t, { [file]: 'start\n' }, { [file]: 'from p1\n', 'p1.txt': 'from p1\n' }, { [file]: 'from main\n' }, folder);
          const result = merge(shell, repo.cwd, marker, onMain);
          assert.equal(result.exitCode, 0, result.stderr);
          assert.equal(repo.git('show', `main:${path.posix.join(folder, file)}`), 'from main');
          assert.equal(repo.git('status', '--porcelain'), '');
        });
      }

      test(`${shell}: ${mode} merge: without commit_docs a branch that deletes .planning/ does not commit the deletion`, (t) => {
        const repo = diverged(t, { '.planning/a.md': 'start\n' }, { '.planning/a.md': null, 'p1.txt': 'from p1\n' }, { 'main.txt': 'x\n' });
        const result = merge(shell, repo.cwd, marker, onMain);
        assert.equal(result.exitCode, 0, result.stderr);
        assert.equal(repo.git('show', 'main:.planning/a.md'), 'start');
        assert.equal(fs.readFileSync(path.join(repo.dir, '.planning', 'a.md'), 'utf8'), 'start\n');
      });

      test(`${shell}: ${mode} merge: after a resolved conflict the next branch arrives`, (t) => {
        const { git, dir, branch } = repository(t);
        branch('p1', 'src/file.txt', 'from p1\n');
        branch('p2', 'p2.txt', 'from p2\n');
        branch('main', 'src/file.txt', 'from main\n');
        git('checkout', 'work');
        const first = merge(shell, dir, marker, env);
        assert.equal(first.exitCode, 1, first.stderr);
        fs.writeFileSync(path.join(dir, 'src', 'file.txt'), 'resolved\n');
        git('add', 'src/file.txt');
        git('commit', '-m', 'resolved');
        git('checkout', 'work');
        // A squash records no merge, so p1 is left out. A merge with history runs in full.
        const again = merge(shell, dir, marker, mode === 'squash' ? { ...env, PHASE_BRANCHES: 'p2' } : env);
        assert.equal(again.exitCode, 0, again.stderr);
        assert.equal(git('show', 'main:src/file.txt'), 'resolved');
        assert.equal(git('show', 'main:p2.txt'), 'from p2');
      });

      test(`${shell}: ${mode} merge: without commit_docs a conflict only in .planning/ goes on and is not committed`, (t) => {
        const { git, dir, branch } = repository(t);
        branch('p1', '.planning/STATE.md', 'from p1\n');
        git('checkout', 'p1');
        fs.writeFileSync(path.join(dir, 'p1.txt'), 'from p1\n');
        git('add', 'p1.txt');
        git('commit', '-m', 'p1.txt');
        branch('main', '.planning/STATE.md', 'from main\n');
        git('checkout', 'work');
        const result = merge(shell, dir, marker, { ...env, PHASE_BRANCHES: 'p1' });
        assert.equal(result.exitCode, 0, result.stderr);
        assert.equal(git('show', 'main:p1.txt'), 'from p1');
        assert.equal(git('show', 'main:.planning/STATE.md'), 'from main');
      });

      test(`${shell}: ${mode} merge: without commit_docs a conflict in a source file stops before a commit`, (t) => {
        const { git, dir, branch } = repository(t);
        branch('p1', 'src/file.txt', 'from p1\n');
        branch('main', 'src/file.txt', 'from main\n');
        git('checkout', 'work');
        const before = git('rev-parse', 'main');
        const result = merge(shell, dir, marker, { ...env, PHASE_BRANCHES: 'p1' });
        assert.equal(result.exitCode, 1, result.stderr);
        assert.match(result.stderr, /run 'git reset -q HEAD -- \.planning\/', then commit/);
        assert.equal(git('rev-parse', 'main'), before);
      });

      test(`${shell}: ${mode} merge: without commit_docs a .planning/ file in the way stops and is kept`, (t) => {
        const { git, dir, branch } = repository(t);
        for (const name of ['p1', 'p2']) {
          branch(name, '.planning/notes.md', `from ${name}\n`);
          git('checkout', name);
          fs.writeFileSync(path.join(dir, `${name}.txt`), `from ${name}\n`);
          git('add', `${name}.txt`);
          git('commit', '-m', name);
        }
        git('checkout', 'work');
        const result = merge(shell, dir, marker, env);
        assert.equal(result.exitCode, 1, result.stderr);
        assert.match(result.stderr, /git did not merge p2/);
        assert.equal(git('show', 'main:p1.txt'), 'from p1');
        assert.equal(fs.readFileSync(path.join(dir, '.planning', 'notes.md'), 'utf8'), 'from p1\n');
      });

      test(`${shell}: ${mode} merge: a base that names a folder stops the block and keeps the change`, (t) => {
        const { dir, git } = repository(t);
        fs.writeFileSync(path.join(dir, 'src', 'file.txt'), 'changed\n');
        const result = merge(shell, dir, marker, { MERGE_STYLE: mode, BASE_BRANCH: 'src', BRANCHING_STRATEGY: 'milestone', MILESTONE_BRANCH: 'main' });
        assert.equal(result.exitCode, 1, result.stderr);
        assert.equal(fs.readFileSync(path.join(dir, 'src', 'file.txt'), 'utf8'), 'changed\n');
        assert.equal(git('branch', '--show-current'), 'work');
      });

      test(`${shell}: ${mode} merge: a conflict stops the block before a commit and the next branch`, (t) => {
        const { git, dir, branch } = repository(t);
        branch('p1', 'src/file.txt', 'from p1\n');
        branch('p2', 'p2.txt', 'from p2\n');
        branch('main', 'src/file.txt', 'from main\n');
        git('checkout', 'work');
        const before = git('rev-parse', 'main');
        const result = merge(shell, dir, marker, { MERGE_STYLE: mode, BASE_BRANCH: 'main', BRANCHING_STRATEGY: 'phase', PHASE_BRANCHES: 'p1\np2' });
        assert.equal(result.exitCode, 1, result.stderr);
        assert.match(result.stderr, /the merge of p1 stopped on a conflict/);
        assert.equal(git('rev-parse', 'main'), before);
        assert.equal(fs.existsSync(path.join(dir, 'p2.txt')), false);
      });

      // Settings of the user's git must not change what the block does.
      for (const [key, value] of [['merge.ff', 'false'], ['merge.ff', 'only']]) {
        test(`${shell}: ${mode} merge: ${key}=${value} on diverged branches merges`, (t) => {
          const { git, dir, branch } = repository(t);
          branch('p1', 'p1.txt', 'from p1\n');
          branch('main', 'main.txt', 'from main\n');
          git('checkout', 'work');
          git('config', key, value);
          const result = merge(shell, dir, marker, onMain);
          assert.equal(result.exitCode, 0, result.stderr);
          assert.equal(git('show', 'main:p1.txt'), 'from p1');
        });
      }

      test(`${shell}: ${mode} merge: diff.relative in a subfolder sees a conflict outside it`, (t) => {
        const { git, dir, branch } = repository(t);
        branch('p1', 'src/file.txt', 'from p1\n');
        branch('main', 'src/file.txt', 'from main\n');
        git('checkout', 'work');
        git('config', 'diff.relative', 'true');
        fs.mkdirSync(path.join(dir, 'sub'));
        const result = merge(shell, path.join(dir, 'sub'), marker, onMain);
        assert.equal(result.exitCode, 1, result.stderr);
        assert.match(result.stderr, /the merge of p1 stopped on a conflict/);
      });

      test(`${shell}: ${mode} merge: diff.relative in a subfolder sees a staged file outside it`, (t) => {
        const { git, dir, branch } = repository(t);
        branch('p1', 'p1.txt', 'from p1\n');
        git('checkout', 'work');
        git('config', 'diff.relative', 'true');
        fs.mkdirSync(path.join(dir, 'sub'));
        fs.writeFileSync(path.join(dir, 'mine.txt'), 'of the user\n');
        git('add', 'mine.txt');
        const result = merge(shell, path.join(dir, 'sub'), marker, onMain);
        assert.equal(result.exitCode, 1, result.stderr);
        assert.match(result.stderr, /there are staged changes/);
      });

      // The merge leaves a new .planning/ file on disk, and the start branch tracks the same file.
      test(`${shell}: ${mode} merge: without commit_docs a new .planning/ file does not block the way back`, (t) => {
        const { git, dir } = repository(t);
        fs.mkdirSync(path.join(dir, '.planning'));
        fs.writeFileSync(path.join(dir, '.planning', 'new.md'), 'of the milestone\n');
        git('add', '.planning/new.md');
        git('commit', '-m', 'new.md');
        git('branch', 'p1', 'work');
        const result = merge(shell, dir, marker, onMain);
        assert.equal(result.exitCode, 0, result.stderr);
        assert.equal(git('branch', '--show-current'), 'work');
        assert.equal(git('status', '--porcelain'), '');
        assert.equal(fs.readFileSync(path.join(dir, '.planning', 'new.md'), 'utf8'), 'of the milestone\n');
      });

      test(`${shell}: ${mode} merge: without commit_docs a new .planning/ file with another text stays, with a message`, (t) => {
        const { git, dir, branch } = repository(t);
        branch('p1', '.planning/new.md', 'from p1\n');
        git('checkout', 'work');
        fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.planning', 'new.md'), 'from work\n');
        git('add', '.planning/new.md');
        git('commit', '-m', 'work');
        const result = merge(shell, dir, marker, onMain);
        assert.equal(result.exitCode, 1, result.stderr);
        assert.match(result.stderr, /git cannot go back to work/);
        assert.equal(fs.readFileSync(path.join(dir, '.planning', 'new.md'), 'utf8'), 'from p1\n');
      });

      /** Two phase branches from `work`, each with its own text at `.planning/new.md`. */
      const twoWriters = (t) => {
        const repo = repository(t);
        for (const name of ['p1', 'p2']) {
          repo.branch(name, '.planning/new.md', `of ${name}\n`);
          repo.git('checkout', name);
          fs.writeFileSync(path.join(repo.dir, `${name}.txt`), `from ${name}\n`);
          repo.git('add', `${name}.txt`);
          repo.git('commit', '-m', name);
        }
        repo.git('checkout', 'work');
        return repo;
      };
      const bothBranches = { ...onMain, PHASE_BRANCHES: 'p1\np2' };

      test(`${shell}: ${mode} merge: without commit_docs a file that one branch left does not block the next`, (t) => {
        const { git, dir } = twoWriters(t);
        const result = merge(shell, dir, marker, bothBranches);
        assert.equal(result.exitCode, 0, result.stderr);
        assert.equal(git('show', 'main:p2.txt'), 'from p2');
        assert.equal(fs.readFileSync(path.join(dir, '.planning', 'new.md'), 'utf8'), 'of p2\n');
      });

      test(`${shell}: ${mode} merge: a left file that the user changed is kept, and the next merge stops`, (t) => {
        const { git, dir } = twoWriters(t);
        // The user writes into the left file after the commit of the first merge.
        const edit = 'git() { command git "$@" || return; [ "$1" != commit ] || [ -e .git/edited ] || { : > .git/edited; echo mine >> .planning/new.md; }; }';
        const result = merge(shell, dir, marker, bothBranches, edit);
        assert.equal(result.exitCode, 1, result.stderr);
        assert.match(result.stderr, /git did not merge p2/);
        assert.equal(git('show', 'main:p1.txt'), 'from p1');
        assert.equal(fs.readFileSync(path.join(dir, '.planning', 'new.md'), 'utf8'), 'of p1\nmine\n');
      });

      // p2 starts at p1 and does not change the file, so its merge does not write the file again.
      test(`${shell}: ${mode} merge: without commit_docs a left file stays when the next branch does not change it`, (t) => {
        const { git, dir, branch } = repository(t);
        branch('p1', '.planning/new.md', 'of p1\n');
        git('checkout', '-b', 'p2');
        fs.writeFileSync(path.join(dir, 'p2.txt'), 'from p2\n');
        git('add', 'p2.txt');
        git('commit', '-m', 'p2');
        git('checkout', 'work');
        const result = merge(shell, dir, marker, bothBranches);
        // A squash records no merge, so the file is new for the second merge too.
        assert.equal(result.exitCode, 0, result.stderr);
        assert.equal(git('show', 'main:p2.txt'), 'from p2');
        assert.equal(fs.readFileSync(path.join(dir, '.planning', 'new.md'), 'utf8'), 'of p1\n');
      });

      // Two failed reads give two empty texts. They must not count as the same hash.
      test(`${shell}: ${mode} merge: a failed read of the two hashes removes no file`, (t) => {
        const { dir, git } = repository(t);
        fs.mkdirSync(path.join(dir, '.planning'));
        fs.writeFileSync(path.join(dir, '.planning', 'new.md'), 'of the milestone\n');
        git('add', '.planning/new.md');
        git('commit', '-m', 'new.md');
        git('branch', 'p1', 'work');
        const fail = 'git() { case "$*" in "rev-parse -q --verify refs/heads/"*":./"*|"hash-object "*) return 128 ;; esac; command git "$@"; }';
        const result = merge(shell, dir, marker, onMain, fail);
        assert.equal(result.exitCode, 1, result.stderr);
        assert.equal(fs.readFileSync(path.join(dir, '.planning', 'new.md'), 'utf8'), 'of the milestone\n');
      });

      test(`${shell}: ${mode} merge: a base that only the remote has stops before a checkout`, (t) => {
        const { git, dir, branch } = repository(t);
        branch('p1', 'p1.txt', 'from p1\n');
        git('checkout', 'work');
        git('update-ref', 'refs/remotes/origin/main', 'main');
        const result = merge(shell, dir, marker, { ...onMain, BASE_BRANCH: 'origin/main' });
        assert.equal(result.exitCode, 1, result.stderr);
        assert.match(result.stderr, /there is no local branch origin\/main/);
        assert.equal(git('branch', '--show-current'), 'work');
      });

      test(`${shell}: ${mode} merge: a tag with the name of the branch is not merged in its place`, (t) => {
        const { git, dir, branch } = repository(t);
        branch('p1', 'p1.txt', 'from p1\n');
        git('checkout', 'work');
        git('tag', 'p1', 'work');
        const result = merge(shell, dir, marker, onMain);
        assert.equal(result.exitCode, 0, result.stderr);
        assert.equal(git('show', 'main:p1.txt'), 'from p1');
      });

      test(`${shell}: ${mode} merge: two branches without a conflict both arrive on the base`, (t) => {
        const { git, dir, branch } = repository(t);
        branch('p1', 'p1.txt', 'from p1\n');
        branch('p2', 'p2.txt', 'from p2\n');
        git('checkout', 'work');
        const result = merge(shell, dir, marker, { MERGE_STYLE: mode, BASE_BRANCH: 'main', BRANCHING_STRATEGY: 'phase', PHASE_BRANCHES: 'p1\np2' });
        assert.equal(result.exitCode, 0, result.stderr);
        assert.equal(git('show', 'main:p1.txt'), 'from p1');
        assert.equal(git('show', 'main:p2.txt'), 'from p2');
        assert.equal(git('branch', '--show-current'), 'work');
      });
    }

    for (const base of ['a;b', 'a&b']) {
      test(`${shell}: ship.md: base branch ${base}`, (t) => {
        const [block] = blocks('gsd-core/workflows/ship.md', 'DIFF_STATS=');
        const log = calls(t, shell, block, { BASE_BRANCH: base });
        assert.ok(log.includes(`<git><diff><${base}...HEAD><-->`), log);
        assert.ok(log.includes(`<git><diff><--stat><${base}...HEAD>`), log);
      });

      test(`${shell}: complete-milestone elaboration.md: base branch ${base}`, (t) => {
        const found = blocks('gsd-core/workflows/complete-milestone/detail/elaboration.md', 'git checkout "${BASE_BRANCH}"');
        assert.equal(found.length, 1);
        for (const block of found) {
          const log = calls(t, shell, block, { MERGE_STYLE: 'squash', BASE_BRANCH: base, BRANCHING_STRATEGY: 'milestone', MILESTONE_BRANCH: 'm', BRANCH_VALUE: 'work' });
          assert.ok(log.includes(`<git><checkout><${base}><-->\n`), log);
        }
      });
    }

    for (const [field, template] of [['PHASE_BRANCHES', 'phase_branch_template'], ['MILESTONE_BRANCH', 'milestone_branch_template']]) {
      test(`${shell}: complete-milestone elaboration.md: ${field} has the name of a branch of another worktree`, (t) => {
        const { git, dir, branch } = repository(t);
        branch('p1', 'p1.txt', 'from p1\n');
        git('checkout', 'work');
        const other = createTempDir('gsd-7976-worktree-');
        t.after(() => cleanup(other));
        git('worktree', 'add', path.join(other, 'w'), 'p1');
        // A tag with the same name must not change the name to `heads/p1`.
        git('tag', 'p1');
        const [block] = blocks('gsd-core/workflows/complete-milestone/detail/elaboration.md', template);
        const script = `gsd_run() { printf %s 'p{x}'; }\n${block}\nprintf '<%s>' "$${field}"`;
        const args = shell === 'bash' ? ['--noprofile', '--norc', '-c'] : ['-f', '-c'];
        const result = runHook(args[0], [...args.slice(1), script], { interpreter: shell, cwd: dir, env: GIT_ENV });
        assert.equal(result.outcome, OUTCOME.EXITED, result.summary);
        assert.equal(result.stdout, '<p1>', result.stderr);
      });
    }
  }
});

// No command owns the order of the wing, so each document carries the lines. They must stay the same.
describe('#7976: one order of the MemPalace wing in each block', () => {
  test('the wing lines of the blocks are equal', () => {
    const lines = WING_SITES.map(([file, marker]) => {
      const [block] = blocks(file, marker);
      return splitLines(block).map((line) => line.trim())
        .filter((line) => /^(WING=|case "\$WING")/.test(line))
        .map((line) => line.replaceAll('exit 1', 'exit'));
    });
    assert.equal(lines[0].length, 4);
    for (const [index, found] of lines.entries()) assert.deepEqual(found, lines[0], WING_SITES[index][0]);
  });

  // #6266, #4700: the probe, the direct route and the retry.
  test('the mine lines of the blocks are equal', () => {
    const lines = MINE_SITES.map((file) => {
      const all = splitLines(blocks(file, 'mempalace mine')[0]);
      const probe = all.findIndex((line) => line.startsWith('mempalace daemon status'));
      assert.notEqual(probe, -1, `${file} must probe for a daemon`);
      return all.slice(probe);
    });
    for (const [index, found] of lines.entries()) assert.deepEqual(found, lines[0], MINE_SITES[index]);
  });
});

describe('#7976: the name of the project folder', () => {
  const folderName = (cwd) => {
    const result = runGsdTools(['query', 'init.resume', '--pick', 'project_folder_name'], cwd);
    assert.equal(result.success, true, result.error);
    return result.output.trim();
  };

  /** A git project in a folder with a known name, with a planning folder and `src/`. */
  function project(t) {
    const home = createTempDir('gsd-7976-wing-');
    t.after(() => cleanup(home));
    const dir = path.join(home, 'my project');
    fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), '{}');
    const git = (...args) => gitOrThrow(args, { cwd: dir, env: GIT_ENV });
    git('init', '-b', 'main');
    git('config', 'user.email', 't@example.test');
    git('config', 'user.name', 't');
    git('config', 'commit.gpgsign', 'false');
    git('add', '-A');
    git('commit', '-m', 'initial');
    return { home, dir, git };
  }

  test('is the same from a folder below the project', (t) => {
    const { dir } = project(t);
    assert.equal(folderName(dir), 'my project');
    assert.equal(folderName(path.join(dir, 'src')), 'my project');
  });

  test('is the folder of the main checkout in a linked worktree', (t) => {
    const { home, git } = project(t);
    const linked = path.join(home, 'linked');
    git('worktree', 'add', linked, '-b', 'other');
    assert.equal(folderName(linked), 'my project');
  });

  // Git cannot run and the git config has an include, so the main checkout is not known. The name of
  // the worktree folder is a guess, and a prune under a guessed wing can remove the wrong drawers.
  for (const shell of SHELLS) {
    for (const file of ['agents/gsd-mempalace-curator.md', 'agents/gsd-mempalace-curator.compact.md']) {
      test(`${shell}: ${file}: a degraded linked worktree stops the prune block`, { skip: skipUnless('bash') }, (t) => {
        const { home, git } = project(t);
        const linked = path.join(home, 'linked');
        git('worktree', 'add', linked, '-b', 'other');
        git('config', 'include.path', '/dev/null');
        const noGit = path.join(home, 'no-git');
        fs.mkdirSync(noGit);
        const tool = path.join(ROOT, 'gsd-core', 'bin', 'gsd-tools.cjs');
        const [block] = blocks(file, 'mempalace sync');
        const script = [
          'gsd_run() { PATH="$NO_GIT" "$NODE_BIN" "$TOOL" "$@"; }',
          'mempalace() { printf "called %s" "$*"; }',
          block,
        ].join('\n');
        const args = shell === 'bash' ? ['--noprofile', '--norc', '-c'] : ['-f', '-c'];
        const env = { ...GIT_ENV, GSD_WS: '', NO_GIT: noGit, NODE_BIN: process.execPath, TOOL: tool };
        const result = runHook(args[0], [...args.slice(1), script], { interpreter: shell, cwd: linked, env });
        assert.equal(result.outcome, OUTCOME.EXITED, result.summary);
        assert.equal(result.exitCode, 1, result.stdout);
        assert.match(result.stderr, /the project folder is not known/);
        assert.equal(result.stdout, '');
      });
    }
  }
});
