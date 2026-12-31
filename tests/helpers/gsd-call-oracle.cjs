'use strict';

/**
 * #7876: the oracle of the `gsd-call-failure` text contract. It builds shell blocks from a small grammar. The test
 * asks the contract about each one and runs each accepted block in bash with a `gsd_run` that fails.
 *
 * Every print of a block says "warn", so a line of the block is told apart from a line of `gsd_run` or of the shell.
 * Every block is enumerated, so a failure names the exact block.
 */

const fs = require('node:fs');
const path = require('node:path');
const { runSeamAsync } = require('./process-seam.cjs');

const FAKE = 'gsd_run() { echo "gsd_run failed" >&2; return 7; }';
const MARKER = 'echo "END [${X-}] [${RC-}] [${rc-}] [${VERIFY_ERROR-}] [${STATE-}]"';
const CALLS = ['gsd_run a', 'X=$(gsd_run a)'];

// Handlers that CONTRIBUTING.md names, each with the name of its form.
const DOCUMENTED = {
  'exit': '|| exit',
  'exit with "$?"': '|| exit "$?"',
  'exit with a number': '|| exit 255',
  'return': '|| return',
  'bare exit alone in a group': '|| { exit; }',
  'clean-up first': '|| { rc=$?; rm -f none; exit "$rc"; }',
  'clean-up with a GSD call': '|| { rc=$?; gsd_run b; exit "$rc"; }',
  'own message': '|| { echo warn >&2; exit 1; }',
  'false at the end': '|| { echo warn >&2; false; }',
  'advisory': '|| echo warn >&2',
  'value of the captured variable': '|| X=unknown',
  'value with a message': '|| { echo warn >&2; X=unknown; }',
  'flag': '|| VERIFY_ERROR=1',
  'named state': '|| STATE=unknown',
  'saved status': '&& RC=0 || RC=$?',
};

const OTHER_HANDLERS = [
  '', '|| exit 1', '|| return 1', '|| exit 0', '|| exit 256', '|| exit $X', '|| true', '|| :', '|| false', '|| echo warn',
  '|| echo >&2', '|| { echo warn >&2; echo warn2; }', '|| RC=$?', '|| ERRORS=0', '|| ERRORS=$?', '|| X=true', '|| X=$?',
  '|| X="no error"', '|| X="$unknown"', '|| Y=unknown', '|| VERIFY_ERROR=$?', '|| VERIFY_ERROR=0',
  '|| { VERIFY_ERROR=1; VERIFY_ERROR=0; }', '|| { rc=$?; exit "$other"; }', '|| { rc=$?; echo warn >&2; }',
  '|| { rc=$?; rc=0; exit "$rc"; }', '|| { rc=$?; true; exit "$rc"; }', '|| { rc=$?; command true; exit "$rc"; }',
  '|| { rc=$?; exec true; exit "$rc"; }', '|| { rc=$?; env true; exit "$rc"; }', '|| { rc=0 echo warn; exit 1; }',
  '|| { rc=$?; echo "${rc:=0}" >&2; exit "$rc"; }', '|| { rc=$?; echo "$[rc=0]" >&2; exit "$rc"; }',
  '|| { rc=$?; echo "$((rc=0))" >&2; exit "$rc"; }', '|| { rc=$?; rm -f "$((rc=0))"; exit "$rc"; }',
  '|| { echo warn >&2; RC=$?; }', '|| { echo warn >&2; } >out', '|| { echo warn >&2; } 2>/dev/null',
  '|| echo warn >&2 2>/dev/null', '|| echo warn 2>/dev/null >&2', '|| { echo warn >&2; exit 1; } || true',
  '|| { echo warn >&2; false; } || true', '|| false && true', '|| exit 1 &', '|| { exit 1 & }',
  '&& RC=0 || RC=$?\nRC=0', '|| RC=$?\nRC=0', '&& true',
];

const lines = (text) => text.split('\n');

/** `[name, block]` of the places a call with its handler can stand. */
const WRAPPERS = [
  (b) => b,
  (b) => `{ ${b}\n}`,
  (b) => `{ ${b}\n} || true`,
  (b) => `{ ${b}\n} >out`,
  (b) => `! { ${b}\n}`,
  (b) => `( ${b}\n)`,
  (b) => `( ${b}\n) || true`,
  (b) => `V=$(${b}\n)`,
  (b) => `f() { ${b}\n}\nf`,
  (b) => `f() { ${b}\n}\nf || true`,
  (b) => `f() { ${b}\n}\nV=$(f)`,
  (b) => `if true; then ${b}\nfi`,
  (b) => `for i in 1; do ${b}\ndone`,
  (b) => `f() { ${b}\n}\nf || exit`,
];

const BODIES = [
  'exit 1', 'exit', 'exit $?', 'echo warn >&2', 'echo warn', 'echo warn >&2; X=""', 'X=""', 'X=unknown', 'X=true',
  'echo warn >&2; X=true', 'VERIFY_ERROR=1', 'false', 'echo warn >&2; false', 'echo warn >&2; exit 1',
  'rc=$?; exit "$rc"', ':', 'continue', 'echo warn; continue', 'echo warn >&2 2>/dev/null',
];

function handlerBlocks() {
  const handlers = [...Object.entries(DOCUMENTED), ...OTHER_HANDLERS.map((h) => [null, h])];
  const out = [];
  for (const call of CALLS) {
    for (const [form, handler] of handlers) {
      const core = `${call} ${handler}`.trimEnd();
      // `return` is a way out only in a function; every other form is named where it stands alone.
      const named = form === 'return' ? WRAPPERS.length - 1 : 0;
      WRAPPERS.forEach((wrap, at) => out.push({ form: at === named ? form : null, block: wrap(core) }));
      // What can stand around the statement: a second handler, `!`, `set -e`.
      for (const text of [`${core} || true`, `${core} && true`, `! ${core}`, `set -e\n${core}`, `set -e\n! ${core}`]) {
        out.push({ form: null, block: text });
      }
    }
    for (const block of [call, `echo start\n${call}`]) out.push({ form: 'last command', block, last: true });
    out.push({ form: 'false at the end', block: `${call} || { echo warn >&2; false; }`, last: true });
  }
  return out;
}

function ifBlocks() {
  const out = [];
  const wrappers = [WRAPPERS[0], WRAPPERS[2], WRAPPERS[4], WRAPPERS[7], WRAPPERS[8], WRAPPERS[12], WRAPPERS[3],
    (b) => `{ ${b}\n} 2>/dev/null`];
  for (const call of CALLS) {
    const conditions = [call, `${call} && true`, `${call} || true`, `true && ${call}`, `true; ${call}`, `${call} || exit 1`];
    for (const condition of conditions) {
      for (const body of BODIES) {
        const shapes = [
          `if ! ${condition}; then ${body}; fi`,
          `if ${condition}; then :; else ${body}; fi`,
          `if false; then :; elif ! ${condition}; then ${body}; fi`,
          `if ! ${condition}; then ${body}; elif true; then :; fi`,
          `if [ 1 = 1 ] && ! ${condition}; then ${body}; fi`,
          `if [ 1 = 1 ] && ${condition}; then :; else ${body}; fi`,
        ];
        shapes.forEach((shape, at) => wrappers.forEach((wrap, w) => {
          const plain = condition === call && at < 2;
          if (!plain && w !== 0 && w !== 5) return;
          const form = plain && w === 0 && body === 'echo warn >&2; exit 1' ? 'branch' : null;
          out.push({ form, block: wrap(shape) });
        }));
      }
    }
    for (const body of ['echo warn >&2; false', 'false']) {
      const block = `if ! ${call}; then ${body}; fi`;
      out.push({ form: 'false in the branch of a last if', block, last: true });
      out.push({ form: null, block: `{ ${block}; } || true` });
    }
  }
  return out;
}

function nextBlocks() {
  const out = [];
  const tests = ['-ne 0', '-eq 0', '-eq 124', '-ne 1', '-gt 7'];
  const next = [
    ['status read by the next statement', 'RC=$?'], [null, 'rc=$?'], [null, 'RC=$?\nRC=0'], [null, 'echo warn; RC=$?'],
    [null, 'true\nRC=$?'], [null, 'exit 1'], [null, 'exit'], [null, 'exit $?'], [null, 'return 1'], [null, 'echo "$?"'],
    [null, 'RC="$?"; unset RC'],
  ];
  for (const test of tests) {
    for (const body of BODIES) {
      next.push([null, `if [ $? ${test} ]; then ${body}; fi`], [null, `if [ $? ${test} ]; then :; else ${body}; fi`]);
    }
    next.push([null, `if [ $? ${test} ] || [ -z "$X" ]; then echo warn >&2; exit 1; fi`]);
  }
  for (const call of CALLS) {
    for (const [form, statement] of next) {
      for (const before of ['', 'set -e\n']) {
        out.push({ form: before ? null : form, block: `${before}${call}\n${statement}` });
      }
    }
  }
  return out;
}

/** Each block of the grammar as `{ form, last, lines }`; `lines` hold the marker unless the call is last. */
function blocks() {
  return [...handlerBlocks(), ...ifBlocks(), ...nextBlocks()]
    .map(({ form, block, last = false }) => ({ form, last, lines: lines(last ? block : `${block}\n${MARKER}`) }));
}

/** Whether the run of an accepted block shows the failure. */
function shows({ last }, { status, stdout, stderr }) {
  const ended = stdout.includes('END [');
  if (status !== 0 && !ended) return true;
  if (last) return false;
  if (/^warn/m.test(stderr) || /^warn/m.test(stdout)) return true;
  const values = /^END \[(.*)\] \[(.*)\] \[(.*)\] \[(.*)\] \[(.*)\]$/m.exec(stdout)?.slice(1);
  if (!values) return false;
  const [x, upper, lower, flag, state] = values;
  const names = (value) => /fail|unknown|error/.test(value) && !value.startsWith('no ');
  return [x, upper, lower, flag, state].some((value) => value === '7' || names(value)) || flag === '1';
}

/** Runs `accepted` in one bash process below `dir`; returns the blocks that hide the failure. */
async function hiddenFailures(accepted, dir) {
  const script = [FAKE];
  accepted.forEach((block, n) => {
    script.push('(', ...block.lines, `) >${n}.o 2>${n}.e </dev/null`, `echo ${n} $? >>status`);
  });
  fs.writeFileSync(path.join(dir, 'blocks.sh'), `${script.join('\n')}\n`);
  const result = await runSeamAsync('bash', ['blocks.sh'], { cwd: dir });
  const read = (name) => fs.readFileSync(path.join(dir, name), 'utf8');
  const statuses = new Map(read('status').trim().split('\n').map((line) => line.split(' ').map(Number)));
  if (statuses.size !== accepted.length) throw new Error(`bash ran ${statuses.size} of ${accepted.length}: ${result.stderr}`);
  return accepted.flatMap((block, n) => {
    const run = { status: statuses.get(n), stdout: read(`${n}.o`), stderr: read(`${n}.e`) };
    return shows(block, run) ? [] : [{ block: block.lines.join('\n'), ...run }];
  });
}

/** Builds the blocks, keeps those that `check` accepts and runs them. */
async function oracle(check, dir) {
  const all = blocks();
  const accepted = all.filter((block) => check(block.lines.join('\n')).findings.length === 0);
  const forms = [...Object.keys(DOCUMENTED), 'last command', 'branch', 'false in the branch of a last if',
    'status read by the next statement'];
  return {
    generated: all.length,
    accepted: accepted.length,
    missingForms: forms.filter((form) => !accepted.some((block) => block.form === form)),
    hidden: await hiddenFailures(accepted, dir),
  };
}

module.exports = { oracle };
