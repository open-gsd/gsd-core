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
const { runHook, OUTCOME } = require('./helpers/process-seam.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { isShellUnsafeText } = require('../gsd-core/bin/lib/io.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const ROOT = path.join(__dirname, '..');

// zsh is the macOS default shell. A shell that is not installed is left out; bash always runs.
const SHELLS = ['bash', 'zsh'].filter((shell) => {
  const r = runHook('--version', [], { interpreter: shell });
  return r.outcome === OUTCOME.EXITED && r.exitCode === 0;
});

/** The `bash` fences of a shipped file that hold `marker`, without the indentation of the fence. */
function blocks(file, marker) {
  const found = [];
  let indent = null;
  let body = [];
  for (const line of splitLines(fs.readFileSync(path.join(ROOT, file), 'utf8'))) {
    if (indent === null) {
      const open = /^(\s*)```bash\s*$/.exec(line);
      if (open) [indent, body] = [open[1].length, []];
    } else if (/^\s*```\s*$/.test(line)) {
      if (body.some((text) => text.includes(marker))) found.push(body.join('\n'));
      indent = null;
    } else {
      body.push(line.slice(0, indent).trim() === '' ? line.slice(indent) : line);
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
  '    *"--pick graph_path"*) printf %s "$GRAPH_VALUE" ;;',
  '    *"config-get mempalace.wing "*) printf %s "$WING_VALUE"; return "${CONFIG_EXIT:-0}" ;;',
  '    *"config-get project_code "*) printf %s "$CODE_VALUE"; return "${CODE_EXIT:-0}" ;;',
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
  'git() { record git "$@"; [ "$1" != checkout ] || return "${CHECKOUT_EXIT:-0}"; }',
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
    env: { ...process.env, GSD_WS: '', CALL_LOG: log, GRAPH_VALUE: '', WING_VALUE: '', CODE_VALUE: '', ...env },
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

const VALUES = ['a b', "it's", 'a`b', 'a$(echo x)b'];

const GRAPH_SITES = ['gsd-core/references/planner-load-graph-context.md', 'agents/gsd-phase-researcher.md'];

const WING_SITES = [
  ['commands/gsd/mempalace-capture.md', 'mempalace mine'],
  ['commands/gsd/mempalace-recall.md', 'mempalace wake-up'],
  ['capabilities/mempalace/fragments/recall-discuss.md', 'mempalace wake-up'],
  ['agents/gsd-mempalace-curator.md', 'mempalace sync'],
  ['agents/gsd-mempalace-curator.compact.md', 'mempalace sync'],
  ['gsd-core/references/debugger-semantic-recall.md', 'mempalace search'],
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
      test(`${shell}: ${file}: without a wing, project_code and then the folder name`, (t) => {
        const [block] = blocks(file, marker);
        for (const unset of ['', 'null']) {
          const code = wings(calls(t, shell, block, { WING_VALUE: unset, CODE_VALUE: 'CODE' }));
          assert.deepEqual([...new Set(code)], ['CODE']);
          const folder = wings(calls(t, shell, block, { WING_VALUE: unset, CODE_VALUE: unset }, "my 'folder"));
          assert.deepEqual([...new Set(folder)], ["my 'folder"]);
        }
      });
    }

    test(`${shell}: the capture block takes the direct route with the wing as one argument`, (t) => {
      const [block] = blocks('commands/gsd/mempalace-capture.md', 'mempalace mine');
      const log = calls(t, shell, block, { WING_VALUE: 'a b', PROBE_EXIT: '1' });
      assert.ok(log.includes('<--wing><a b><--direct>\n'), log);
    });

    for (const [file, marker] of WING_SITES.filter(([site]) => /curator|capture/.test(site))) {
      test(`${shell}: ${file}: a failed config-get stops the block`, (t) => {
        const [block] = blocks(file, marker);
        const result = run(t, shell, block, { CONFIG_EXIT: '1' });
        assert.notEqual(result.exitCode, 0);
        assert.equal(result.log, '');
      });
    }

    for (const [file, marker] of WING_SITES.filter(([site]) => /curator|capture/.test(site))) {
      test(`${shell}: ${file}: a failed read of project_code stops the block`, (t) => {
        const [block] = blocks(file, marker);
        const result = run(t, shell, block, { CODE_EXIT: '1' });
        assert.notEqual(result.exitCode, 0);
        assert.equal(result.log, '');
      });
    }

    for (const file of BASE_SITES) {
      for (const [name, env] of [['a non-zero exit', { BASE_VALUE: 'main', BASE_EXIT: '1' }], ['an empty answer', {}]]) {
        test(`${shell}: ${file}: ${name} from git.base-branch stops the block`, (t) => {
          const [block] = blocks(file, 'query git.base-branch');
          const result = run(t, shell, block, env);
          assert.equal(result.exitCode, 1, result.stderr);
          assert.match(result.stderr, /git\.base-branch gave no base branch/);
          assert.doesNotMatch(result.log, /<git><(fetch|switch|rev-list)>/);
        });
      }
    }

    // Parity: the pattern of cleanup.md and the predicate of GSD refuse the same names. The refused
    // folder comes after a permitted one, which must not be printed then.
    test(`${shell}: cleanup.md refuses the same folder names as GSD`, { skip: process.platform === 'win32' }, (t) => {
      const [block] = blocks('gsd-core/workflows/cleanup.md', '/phases/*/');
      for (const c of ['`', "'", '"', '\\', '$', '$(', '${', '$[', '\n', '\r', ' ', 'a', ';', '&', '(', '{', '[', '!', '%', '*', 'ä']) {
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
      const [block] = blocks('gsd-core/workflows/add-backlog.md', 'phase.next-decimal');
      assert.equal(run(t, shell, block, { SETTINGS_EXIT: '1' }).exitCode, 1);
      assert.equal(run(t, shell, block).exitCode, 0);
    });

    for (const [name, env] of [['a failed checkout', { BASE_BRANCH: 'main', CHECKOUT_EXIT: '1' }], ['an empty base branch', { BASE_BRANCH: '' }]]) {
      test(`${shell}: complete-milestone elaboration.md: ${name} stops the block`, (t) => {
        for (const block of blocks('gsd-core/workflows/complete-milestone/detail/elaboration.md', 'git checkout "${BASE_BRANCH}"')) {
          const result = run(t, shell, block, { BRANCHING_STRATEGY: 'milestone', MILESTONE_BRANCH: 'm', ...env });
          assert.equal(result.exitCode, 1, result.stderr);
          assert.doesNotMatch(result.log, /<git><(merge|commit)>/);
        }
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
        assert.equal(found.length, 2);
        for (const block of found) {
          const log = calls(t, shell, block, { BASE_BRANCH: base });
          assert.ok(log.includes(`<git><checkout><${base}>\n`), log);
        }
      });
    }
  }
});
