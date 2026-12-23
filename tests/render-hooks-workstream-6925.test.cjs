// allow-test-rule: source-text-is-the-product the workflow .md fences are the runtime instructions (#6925)
'use strict';

// #6925: workflows derive GSD_WS from their arguments and forward it to their other gsd_run calls, but the
// `loop render-hooks` calls passed no --ws, so hooks came from the active workstream's config instead of the
// named one. Each call line is extracted verbatim from the workflow fences and executed against a stub gsd_run.
// #6533: `quick-tasks-task-json` looks the task up in the workstream's quick directory, so its call is held to it too.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup, TEST_ENV_BASE } = require('./helpers.cjs');
const { runHook } = require('./helpers/process-seam.cjs');

const ROOT = path.join(__dirname, '..');
// Workflows plus the shipped references they splice into their own fences.
const SCAN_DIRS = [path.join(ROOT, 'gsd-core', 'workflows'), path.join(ROOT, 'gsd-core', 'references')];
const posix = (p) => p.split(path.sep).join('/');

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));

const SCOPED_VERBS = ['loop render-hooks', 'quick-tasks-task-json'];

/** Every shell line that invokes `gsd_run <verb>` for a scoped verb, as { file, line, text, verb } (text trimmed). */
function scopedCalls() {
  const out = [];
  for (const file of SCAN_DIRS.flatMap(walk).filter((f) => f.endsWith('.md'))) {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((text, i) => {
      // posix(): the file name is embedded in a printf argument, where a Windows backslash would be an escape.
      // Shell assignment lines only: reference prose also names `gsd_run loop render-hooks <point>`.
      const verb = /^\s*[A-Za-z_][A-Za-z0-9_]*=/.test(text) ? SCOPED_VERBS.find((v) => text.includes(`gsd_run ${v}`)) : undefined;
      if (verb) out.push({ file: posix(path.relative(ROOT, file)), line: i + 1, text: text.trim(), verb });
    });
  }
  return out;
}

/** Run every call line under a stub gsd_run and return the argument vector each invocation received. */
function invocations(calls, gsdWs) {
  // The stub writes to a file: most call lines run inside $(...) and `2>/dev/null`, which swallow stdout/stderr.
  const dir = createTempDir('gsd-6925-');
  const outFile = posix(path.join(dir, 'calls.txt'));
  const script = [
    `gsd_run() { printf "ARGS:" >> "${outFile}"; for a in "$@"; do printf " [%s]" "$a" >> "${outFile}"; done; printf "\\n" >> "${outFile}"; }`,
    gsdWs === undefined ? 'unset GSD_WS' : `GSD_WS='${gsdWs}'`,
    ...calls.map((c) => `printf "CALL:${c.file}:${c.line}\\n" >> "${outFile}"; ${c.text}`),
  ].join('\n');
  let out;
  try {
    // A script file, not `sh -c <text>`: Git Bash on Windows re-parses a long inline argv (quotes, `$(`, `${..}`) and
    // reported "unexpected EOF while looking for matching ')'" on the last call line, where the file form reads it whole.
    const scriptFile = path.join(dir, 'calls.sh');
    fs.writeFileSync(scriptFile, `${script}\n`);
    const r = runHook(posix(scriptFile), [], { interpreter: 'sh', cwd: dir, env: { ...process.env, ...TEST_ENV_BASE } });
    assert.equal(r.exitCode, 0, r.stderr);
    out = fs.readFileSync(outFile, 'utf8');
  } finally {
    cleanup(dir);
  }
  const byCall = new Map();
  let key = null;
  for (const l of out.split(/\r?\n/)) {
    if (l.startsWith('CALL:')) { key = l.slice(5); byCall.set(key, []); } else if (l.startsWith('ARGS:') && key) byCall.get(key).push(l.slice(5).trim());
  }
  return byCall;
}

describe('#6925 loop render-hooks and quick-tasks-task-json calls forward the named workstream', () => {
  const calls = scopedCalls();
  const renders = calls.filter((c) => c.verb === 'loop render-hooks');

  test('the scan finds exactly the known call sites (a new call site updates this count and must forward --ws)', () => {
    assert.equal(renders.length, 34, `expected 34 render-hooks calls, saw ${renders.length}`);
    assert.deepEqual(calls.filter((c) => !renders.includes(c)).map((c) => `${c.verb} ${c.file}`), ['quick-tasks-task-json gsd-core/workflows/quick.md']);
    assert.ok(calls.some((c) => c.file === 'gsd-core/references/autonomous-ui-design-contract.md'), 'the references directory is scanned');
  });

  test('with GSD_WS set, every call passes --ws=<name>', () => {
    const got = invocations(calls, '--ws B');
    for (const c of calls) {
      const key = `${c.file}:${c.line}`;
      const args = got.get(key) || [];
      assert.ok(args.length >= 1, `${key} did not invoke gsd_run`);
      assert.ok(args.every((a) => a.includes('[--ws=B]')), `${key} omits --ws=B: ${args.join(' | ')}`);
    }
  });

  test('control: with GSD_WS unset, no call gains a --ws argument', () => {
    const got = invocations(calls, undefined);
    for (const c of calls) {
      const key = `${c.file}:${c.line}`;
      const args = got.get(key) || [];
      assert.ok(args.length >= 1, `${key} did not invoke gsd_run`);
      assert.ok(args.every((a) => !a.includes('--ws')), `${key} passes --ws with no workstream: ${args.join(' | ')}`);
    }
  });

  test('control: the hook point and its own flags are kept in order', () => {
    const got = invocations(calls, '--ws B');
    for (const c of renders) {
      const point = /render-hooks\s+("?[^\s"]+"?)/.exec(c.text)[1].replace(/"/g, '');
      const args = got.get(`${c.file}:${c.line}`) || [];
      assert.ok(args.every((a) => a.startsWith('[loop] [render-hooks]')), `${c.file}:${c.line}`);
      if (!point.startsWith('$')) assert.ok(args.every((a) => a.includes(`[${point}]`)), `${c.file}:${c.line} lost ${point}`);
    }
  });
});
