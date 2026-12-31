// allow-test-rule: source-text-is-the-product the quick workflows' .md fences are the runtime instructions (#6533)
'use strict';

/**
 * The hook calls the quick hosts make (#6533, ADR-6178), taken verbatim from the shipped workflow fences and run
 * under a POSIX shell. A test then runs each recorded argument vector through the real CLI, so what a quick path
 * renders is measured, never restated.
 *
 * A call line is a shell line that invokes `gsd_run loop render-hooks` or `gsd_run quick-tasks-task-json`. A fence is
 * its own shell, so each call runs with its whole fence, in a shell of its own with `set -u`.
 *
 * #7888: a fence reads the run record, not the typed text. So each shell gets a real run: `run start quick` with the
 * typed text, then `init.quick`, as Steps 1 and 2 do. Its `gsd_run` answers `run get` from the built CLI, records the
 * two verbs under test and does nothing for any other verb. The placeholders `{quick_id}`, `{run}` and `{task_key}`
 * are replaced as the workflow tells the reader to. A recorded argument vector has no `--run`, so a test can run it in
 * a project of its own.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup, homeSandboxEnv, TEST_ENV_BASE, TOOLS_PATH } = require('../helpers.cjs');
const { runHook, assertSeamExit } = require('./process-seam.cjs');
const { makeProject, ok, startRun } = require('./quick-run-cli.cjs');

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

const CALL_LINE_RE = /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=.*)?gsd_run (?:loop render-hooks|quick-tasks-task-json)\b/;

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

/** The typed arguments of a run with the mode set `modes`, resumed or fresh. */
function argumentsFor({ modes = 'none', resumed = false } = {}) {
  const flags = modes === 'none' ? [] : modes.split(',').map((m) => `--${m}`);
  return [resumed ? 'resume demo-task' : 'demo task', ...flags].join(' ');
}

/**
 * A project with a quick run of the typed text `args`, after `init.quick`. For `resume <slug>` the project holds the
 * task `260101-abc-<slug>` first. `cleanup()` removes the project.
 */
function startQuickRun(args) {
  const removers = [];
  const project = makeProject({ after: (fn) => removers.push(fn) }, {
    workstreams: /--ws[= \t]+alpha\b/.test(args) ? ['alpha'] : [],
  });
  const slug = /^resume[ \t]+([a-z0-9-]+)/.exec(args);
  if (slug) fs.mkdirSync(path.join(project.planning, 'quick', `260101-abc-${slug[1]}`), { recursive: true });
  const run = startRun(project, 'quick', args);
  const init = ok(project, ['query', 'init.quick', '--run', run]);
  return { project, run, init, cleanup: () => removers.forEach((fn) => fn()) };
}

/** The lines of the whole shell fence that holds line `call.line`, with the placeholders replaced. */
function fenceLines(call, { run, quickId = '260101-abc', taskKey = 'task' }) {
  const lines = fs.readFileSync(path.join(ROOT, call.file), 'utf8').split(/\r?\n/);
  let open = call.line - 1;
  while (open >= 0 && !/^\s*```/.test(lines[open])) open--;
  assert.ok(open >= 0 && /^\s*```bash\s*$/.test(lines[open]), `${call.file}:${call.line} stands in a bash fence`);
  const end = lines.findIndex((l, i) => i >= call.line && /^\s*```\s*$/.test(l));
  assert.notEqual(end, -1, `${call.file}:${call.line} stands in a closed fence`);
  return lines.slice(open + 1, end)
    .map((l) => l.split('{run}').join(run).split('{quick_id}').join(quickId).split('{task_key}').join(taskKey));
}

const realGsdRun = `"${posix(process.execPath)}" "${posix(TOOLS_PATH)}" "$@"`;

/** Run `script` under `interpreter` in the project of `quickRun`. */
function runScript(quickRun, script, { interpreter = 'bash' } = {}) {
  const dir = createTempDir('gsd-6533-fence-');
  try {
    // A script file, not `bash -c <text>`, as tests/render-hooks-workstream-6925.test.cjs explains for Git Bash.
    const file = path.join(dir, 'fence.sh');
    fs.writeFileSync(file, `${script.join('\n')}\n`);
    return runHook(posix(file), [], {
      interpreter,
      cwd: quickRun.project.root,
      env: { ...process.env, ...TEST_ENV_BASE, ...homeSandboxEnv(quickRun.project.home), GSD_WORKSTREAM: '', GSD_PROJECT: '' },
    });
  } finally {
    cleanup(dir);
  }
}

/**
 * Run the whole fence of `call` for `quickRun`. `run get` reaches the built CLI; `gsdRun` is what the stub does for
 * every other verb.
 */
function runFence(quickRun, call, { quickId, gsdRun = ':', interpreter } = {}) {
  return runScript(quickRun, [
    `gsd_run() { case "$1 $2" in 'run get') ${realGsdRun};; *) ${gsdRun};; esac; }`,
    'set -u',
    ...fenceLines(call, { run: quickRun.run, quickId }),
  ], { interpreter });
}

/**
 * Run each call with its own fence and return, per call line, the argument vectors it passed.
 *
 * @param {Array<{file: string, line: number, text: string}>} calls
 * @param {{quickId?: string, modes?: string, resumed?: boolean, args?: string}} vars
 *   `args` is the typed text; without it, it is built from `modes` and `resumed`
 * @returns {Map<string, string[][]>} `<file>:<line>` → the argv of each gsd_run call the line made
 */
function recordInvocations(calls, vars = {}) {
  const quickRun = startQuickRun(vars.args ?? argumentsFor(vars));
  const dir = createTempDir('gsd-6533-calls-');
  const outFile = posix(path.join(dir, 'calls.txt'));
  try {
    const script = [
      // A tab separates the arguments: no shipped call passes one. Only the two verbs under test are recorded.
      `record() { printf 'ARGS' >> "${outFile}"; for a in "$@"; do printf '\\t%s' "$a" >> "${outFile}"; done; printf '\\n' >> "${outFile}"; }`,
      `gsd_run() { case "$1 $2" in 'run get') ${realGsdRun};; 'loop render-hooks') record "$@";; 'quick-tasks-task-json '*) cat >/dev/null; record "$@";; esac; }`,
      'set -u',
      ...calls.map((c) => `printf 'CALL:${c.file}:${c.line}\\n' >> "${outFile}"\n(\n${fenceLines(c, { run: quickRun.run, quickId: vars.quickId }).join('\n')}\n) >/dev/null || exit 1`),
    ];
    const r = runScript(quickRun, script);
    assertSeamExit(assert, r);
    const byCall = new Map();
    let key = null;
    for (const l of fs.readFileSync(outFile, 'utf8').split(/\r?\n/)) {
      if (l.startsWith('CALL:')) {
        key = l.slice(5);
        byCall.set(key, []);
      } else if (l.startsWith('ARGS') && key) {
        const argv = l.split('\t').slice(1);
        const at = argv.indexOf('--run');
        if (at !== -1) argv.splice(at, 2);
        byCall.get(key).push(argv);
      }
    }
    return byCall;
  } finally {
    cleanup(dir);
    quickRun.cleanup();
  }
}

module.exports = { quickHostFiles, quickHookCallLines, recordInvocations, startQuickRun, runFence };
