// allow-test-rule: source-text-is-the-product the quick workflows' .md fences are the runtime instructions (#6533)
'use strict';

/**
 * The hook calls the quick hosts make (#6533, ADR-6178), taken verbatim from the shipped workflow fences and run
 * under a POSIX shell whose `gsd_run` only records its arguments, the shape
 * tests/render-hooks-workstream-6925.test.cjs uses. A test then runs each recorded argument vector through the real
 * CLI, so what a quick path renders is measured, never restated.
 *
 * A call line is a shell line that assigns a variable and invokes `gsd_run loop render-hooks` or
 * `gsd_run quick-tasks-task-json`. The lines run in file order, one script per run, with the variables a quick run
 * sets before them (`quick_id`, `QUICK_MODES`, `QUICK_RESUMED`, `DESCRIPTION`).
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

/**
 * Run the call lines in order under a stub gsd_run and return, per call line, the argument vectors it passed.
 *
 * @param {Array<{file: string, line: number, text: string}>} calls
 * @param {{quickId?: string, modes?: string, resumed?: boolean, description?: string}} vars
 * @returns {Map<string, string[][]>} `<file>:<line>` → the argv of each gsd_run call the line made
 */
function recordInvocations(calls, vars = {}) {
  const dir = createTempDir('gsd-6533-calls-');
  const outFile = posix(path.join(dir, 'calls.txt'));
  const quote = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
  const script = [
    // A tab separates the arguments: no shipped call passes one.
    `gsd_run() { printf 'ARGS' >> "${outFile}"; for a in "$@"; do printf '\\t%s' "$a" >> "${outFile}"; done; printf '\\n' >> "${outFile}"; }`,
    'unset GSD_WS',
    `quick_id=${quote(vars.quickId ?? '260101-abc')}`,
    `QUICK_MODES=${quote(vars.modes ?? 'none')}`,
    `QUICK_RESUMED=${quote(vars.resumed ? 'true' : '')}`,
    `DESCRIPTION=${quote(vars.description ?? 'demo task')}`,
    ...calls.map((c) => `printf 'CALL:${c.file}:${c.line}\\n' >> "${outFile}"; ${c.text}`),
  ].join('\n');
  let out;
  try {
    // A script file, not `sh -c <text>`, as tests/render-hooks-workstream-6925.test.cjs explains for Git Bash.
    const scriptFile = path.join(dir, 'calls.sh');
    fs.writeFileSync(scriptFile, `${script}\n`);
    const r = runHook(posix(scriptFile), [], { interpreter: 'sh', cwd: dir, env: { ...process.env, ...TEST_ENV_BASE } });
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
 * Run the first `quick.md` line that assigns each of `names`, in file order, under a POSIX shell with `vars` set,
 * and return each name's value (`undefined` for a name no line assigns). Step 2 derives the run's resume state and
 * mode set this way, so a test measures the derivation instead of restating it.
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
  const quote = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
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
    const r = runHook(posix(scriptFile), [], { interpreter: 'sh', cwd: dir, env: { ...process.env, ...TEST_ENV_BASE } });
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

module.exports = { quickHostFiles, quickHookCallLines, recordInvocations, evalAssignments };
