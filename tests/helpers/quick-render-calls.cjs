// allow-test-rule: source-text-is-the-product the quick workflows' .md fences are the runtime instructions (#6533)
'use strict';

/**
 * The hook calls the quick hosts make (#6533, ADR-6178), taken verbatim from the shipped workflow fences and run
 * under a POSIX shell whose `gsd_run` only records its arguments, the shape
 * tests/render-hooks-workstream-6925.test.cjs uses. A test then runs each recorded argument vector through the real
 * CLI, so what a quick path renders is measured, never restated.
 *
 * A call line is a shell line that assigns a variable and invokes `gsd_run loop render-hooks` or
 * `gsd_run quick-tasks-task-json`. A fence is its own shell, so each call runs with its fence from the first line, in
 * a shell of its own that holds only what the workflow text tells the reader to carry (`fenceShell`, and `QUICK_DIR` in
 * a step file whose "From the caller:" line names it). A value that only an earlier fence sets is unset here, and
 * reading it stops the fence.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup, TEST_ENV_BASE } = require('../helpers.cjs');
const { runHook, assertSeamExit } = require('./process-seam.cjs');

const ROOT = path.join(__dirname, '..', '..');
const WORKFLOWS = path.join(ROOT, 'gsd-core', 'workflows');
const posix = (p) => p.split(path.sep).join('/');

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]))
  .filter((f) => f.endsWith('.md'))
  .sort();

/** The files of each logical quick host (ADR-6178 D5): the workflow and its step files. */
function quickHostFiles() {
  return {
    quick: [path.join(WORKFLOWS, 'quick.md'), ...walk(path.join(WORKFLOWS, 'quick'))],
    'quick-batch': [path.join(WORKFLOWS, 'quick-batch.md'), ...walk(path.join(WORKFLOWS, 'quick-batch'))],
  };
}

const CALL_LINE_RE = /^\s*[A-Za-z_][A-Za-z0-9_]*=.*gsd_run (?:loop render-hooks|quick-tasks-task-json)\b/;

/** Every call line of each quick host, as { host, file, line, text }. */
function quickHookCallLines() {
  const out = [];
  for (const [host, files] of Object.entries(quickHostFiles())) {
    for (const file of files) {
      fs.readFileSync(file, 'utf8').split(/\r?\n/).forEach((text, i) => {
        if (CALL_LINE_RE.test(text)) out.push({ host, file: posix(path.relative(ROOT, file)), line: i + 1, text: text.trim() });
      });
    }
  }
  return out;
}

/** What a fence reads from an earlier one if it does not set it itself: never inherited from the test's own shell. */
const FENCE_LOCALS = ['QUICK_MODES', 'QUICK_RESUMED', 'QUICK_DIR', 'STATUS', 'DESCRIPTION', 'GSD_ARGS', 'GSD_WS', 'RESUME_SLUG'];
const quote = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;

/**
 * The first lines of a fence's own shell: `quick_id` and `task_dir` from Step 2's "Parse JSON for" list and the
 * description file of Step 1. Any other variable a fence reads before it sets it is an error (`set -u`).
 */
const fenceShell = ({ quickId = '260101-abc', taskDir, descriptionFile }) => [
  `unset ${FENCE_LOCALS.join(' ')}`,
  `quick_id=${quote(quickId)}; task_dir=${quote(taskDir)}; DESCRIPTION_FILE=${quote(descriptionFile)}`,
  'set -u',
];

/** The typed arguments of a run with the mode set `modes`, resumed or fresh. */
function argumentsFor({ modes = 'none', resumed = false } = {}) {
  const flags = modes === 'none' ? [] : modes.split(',').map((m) => `--${m}`);
  return [resumed ? 'resume demo-task' : 'demo task', ...flags].join(' ');
}

/** The lines of the shell fence that holds line `call.line`, whole or from its first line to the call, with the arguments in. */
function fenceLines(call, args, { whole = false } = {}) {
  const lines = fs.readFileSync(path.join(ROOT, call.file), 'utf8').split(/\r?\n/);
  let open = call.line - 1;
  while (open >= 0 && !/^\s*```/.test(lines[open])) open--;
  assert.ok(open >= 0 && /^\s*```bash\s*$/.test(lines[open]), `${call.file}:${call.line} stands in a bash fence`);
  const end = whole ? lines.findIndex((l, i) => i >= call.line && /^\s*```\s*$/.test(l)) : call.line;
  assert.notEqual(end, -1, `${call.file}:${call.line} stands in a closed fence`);
  const fromCaller = lines.find((l) => l.startsWith('From the caller:')) || '';
  // quick.md Step 4: QUICK_DIR="${task_dir}".
  const carried = fromCaller.includes('`QUICK_DIR`') ? ['QUICK_DIR="${task_dir}"'] : [];
  return [...carried, ...lines.slice(open + 1, end).map((l) => l.split('$ARGUMENTS').join(args))];
}

/**
 * Run each call with its own fence under a stub gsd_run and return, per call line, the argument vectors it passed.
 *
 * @param {Array<{file: string, line: number, text: string}>} calls
 * @param {{quickId?: string, modes?: string, resumed?: boolean, args?: string, description?: string, status?: string}} vars
 *   `args` is the typed text; without it, it is built from `modes` and `resumed`. `status` is what the stub answers
 *   for `query verification.status`
 * @returns {Map<string, string[][]>} `<file>:<line>` → the argv of each gsd_run call the line made
 */
function recordInvocations(calls, vars = {}) {
  const dir = createTempDir('gsd-6533-calls-');
  const outFile = posix(path.join(dir, 'calls.txt'));
  const descriptionFile = path.join(dir, 'description.txt');
  const args = vars.args ?? argumentsFor(vars);
  const script = [
    // A tab separates the arguments: no shipped call passes one. Only the two verbs under test are recorded.
    `gsd_run() { case "$1 $2" in 'loop render-hooks'|'quick-tasks-task-json '*) ;; 'query verification.status') printf '%s\\n' ${quote(vars.status ?? 'passed')}; return 0;; *) return 0;; esac; printf 'ARGS' >> "${outFile}"; for a in "$@"; do printf '\\t%s' "$a" >> "${outFile}"; done; printf '\\n' >> "${outFile}"; }`,
    ...fenceShell({ quickId: vars.quickId, taskDir: posix(dir), descriptionFile: posix(descriptionFile) }),
    ...calls.map((c) => `printf 'CALL:${c.file}:${c.line}\\n' >> "${outFile}"\n(\n${fenceLines(c, args).join('\n')}\n) || exit 1`),
  ].join('\n');
  let out;
  try {
    fs.writeFileSync(descriptionFile, `${vars.description ?? 'demo task'}\n`);
    // A script file, not `bash -c <text>`, as tests/render-hooks-workstream-6925.test.cjs explains for Git Bash.
    const scriptFile = path.join(dir, 'calls.sh');
    fs.writeFileSync(scriptFile, `${script}\n`);
    const r = runHook(posix(scriptFile), [], { interpreter: 'bash', cwd: dir, env: { ...process.env, ...TEST_ENV_BASE } });
    assertSeamExit(assert, r);
    out = fs.readFileSync(outFile, 'utf8');
  } finally {
    cleanup(dir);
  }
  const byCall = new Map();
  let key = null;
  for (const l of out.split(/\r?\n/)) {
    if (l.startsWith('CALL:')) {
      key = l.slice(5);
      byCall.set(key, []);
    } else if (l.startsWith('ARGS') && key) {
      byCall.get(key).push(l.split('\t').slice(1));
    }
  }
  return byCall;
}

/**
 * Run the first `quick.md` line that assigns each of `names`, in file order, under bash with `vars` set, and
 * return each name's value (`undefined` for a name no line assigns): a test measures how the workflow reads the typed
 * arguments instead of restating it.
 *
 * @param {string[]} names
 * @param {Record<string, string>} vars
 * @returns {Record<string, string | undefined>}
 */
function evalAssignments(names, vars = {}) {
  const lines = fs.readFileSync(path.join(WORKFLOWS, 'quick.md'), 'utf8').split(/\r?\n/);
  const found = [];
  for (const name of names) {
    const i = lines.findIndex((l) => l.startsWith(`${name}=`));
    if (i !== -1 && !found.includes(i)) found.push(i);
  }
  const result = Object.fromEntries(names.map((n) => [n, undefined]));
  if (found.length === 0) return result;
  const dir = createTempDir('gsd-6533-assign-');
  const outFile = posix(path.join(dir, 'values.txt'));
  const script = [
    ...Object.entries(vars).map(([k, v]) => `${k}=${quote(v)}`),
    ...found.sort((a, b) => a - b).map((i) => lines[i]),
    ...names.map((n) => `printf '%s=%s\\n' ${n} "\${${n}-}" >> "${outFile}"`),
  ].join('\n');
  let out;
  try {
    const scriptFile = path.join(dir, 'assign.sh');
    fs.writeFileSync(scriptFile, `${script}\n`);
    const r = runHook(posix(scriptFile), [], { interpreter: 'bash', cwd: dir, env: { ...process.env, ...TEST_ENV_BASE } });
    assertSeamExit(assert, r);
    out = fs.readFileSync(outFile, 'utf8');
  } finally {
    cleanup(dir);
  }
  const assigned = new Set(found.map((i) => lines[i].split('=')[0]));
  for (const l of out.split(/\r?\n/)) {
    const eq = l.indexOf('=');
    if (eq > 0 && assigned.has(l.slice(0, eq))) result[l.slice(0, eq)] = l.slice(eq + 1);
  }
  return result;
}

module.exports = { quickHostFiles, quickHookCallLines, recordInvocations, evalAssignments, fenceLines, fenceShell, quote };
