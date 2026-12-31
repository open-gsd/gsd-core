'use strict';

/**
 * #7876: the oracle of the `gsd-call-failure` text contract. It builds shell blocks from a small grammar. The test
 * asks the contract about each one and runs each accepted block twice in bash: with a `gsd_run` that fails and with
 * one that succeeds. A block whose two runs look the same hides the failure.
 *
 * Every print of a block says "warn", so a line of the block is told apart from a line of `gsd_run` or of the shell.
 * Every block is enumerated, so a failure names the exact block.
 */

const fs = require('node:fs');
const path = require('node:path');
const { runSeamAsync } = require('./process-seam.cjs');

const FAILED = 'gsd_run failed';
// With ONCE set, only the first call of the block fails; with ONLY set, only the call with that argument.
const FAILING = `gsd_run() { if [ -n "\${ONLY-}" ] && [ "$1" != "$ONLY" ]; then echo ok; return 0; fi
if [ -n "\${ONCE-}" ]; then if [ -e "$ONCE" ]; then echo ok; return 0; fi; : >"$ONCE"; fi
echo "${FAILED}" >&2; return 7; }`;
const HEALTHY = 'gsd_run() { echo ok; return 0; }';
const CALLS = ['gsd_run a', 'X=$(gsd_run a)'];
// Each call with its error output moved, and what can print it later.
const REDIRECTED = [
  ['gsd_run a 2>&1', ''], ['X=$(gsd_run a 2>&1)', ''], ['X=$(gsd_run a 2>&1)', 'echo "$X"'],
  ['gsd_run a 2>/dev/null', ''], ['X=$(gsd_run a 2>/dev/null)', ''],
  ['gsd_run a 2>f', ''], ['gsd_run a 2>f', 'cat f'], ['X=$(gsd_run a 2>f)', ''], ['X=$(gsd_run a 2>f)', 'cat f'],
];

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
  '|| RC=$?\nfor RC in 0; do :; done', '|| RC=$?\nread -r RC </dev/null', '|| RC=$?\nexport RC=0',
  '|| RC=$?\nf() { local RC=0; echo "$RC"; }', '|| RC=$?\ndeclare RC=0',
];

/** The places a call with its handler can stand; `f` names the function of a place that has one. */
const WRAPPERS = [
  (b) => b,
  (b) => `{ ${b}\n}`,
  (b) => `{ ${b}\n} || true`,
  (b) => `{ ${b}\n} >out`,
  (b) => `! { ${b}\n}`,
  (b) => `( ${b}\n)`,
  (b) => `( ${b}\n) || true`,
  (b) => `V=$(${b}\n)`,
  (b, f) => `${f}() { ${b}\n}\n${f}`,
  (b, f) => `${f}() { ${b}\n}\n${f} || true`,
  (b, f) => `${f}() { ${b}\n}\nV=$(${f})`,
  (b) => `if true; then ${b}\nfi`,
  (b) => `for i in 1; do ${b}\ndone`,
  (b, f) => `${f}() ( ${b}\n)\n${f}`,
  (b, f) => `${f}() ( ${b}\n)\n${f} || true`,
  (b) => `case a in a) ${b}\n;; esac`,
  (b) => `{ ${b}\n} | cat`,
  (b) => `echo warn | { ${b}\n}`,
  (b) => `{ ${b}\n} &\nwait`,
  (b, f) => `${f}() { ${b}\n}\n${f} || exit`,
];
const RETURNING = WRAPPERS.length - 1;
// The places that are put one inside the other.
const NESTED = [1, 2, 5, 7, 8, 12, 13, 15, 18];

const BODIES = [
  'exit 1', 'exit', 'exit $?', 'echo warn >&2', 'echo warn', 'echo warn >&2; X=""', 'X=""', 'X=unknown', 'X=true',
  'echo warn >&2; X=true', 'VERIFY_ERROR=1', 'false', 'echo warn >&2; false', 'echo warn >&2; exit 1',
  'rc=$?; exit "$rc"', ':', 'continue', 'echo warn; continue', 'echo warn >&2 2>/dev/null',
];

const handlers = () => [...Object.entries(DOCUMENTED), ...OTHER_HANDLERS.map((h) => [null, h])];
const join = (call, handler) => `${call} ${handler}`.trimEnd();

function handlerBlocks() {
  const out = [];
  for (const call of CALLS) {
    for (const [form, handler] of handlers()) {
      const core = join(call, handler);
      // `return` is a way out only in a function; every other form is named where it stands alone.
      const named = form === 'return' ? RETURNING : 0;
      WRAPPERS.forEach((wrap, at) => out.push({ form: at === named ? form : null, block: wrap(core, 'f') }));
      // What can stand around the statement: a second handler, `!`, `set -e`, `&`.
      const around = [`${core} || true`, `${core} && true`, `! ${core}`, `set -e\n${core}`, `set -e\n! ${core}`,
        `${core} &\nwait`];
      for (const block of around) out.push({ form: null, block });
    }
    for (const [, handler] of Object.entries(DOCUMENTED)) {
      for (const outer of NESTED) {
        for (const inner of NESTED) out.push({ form: null, block: WRAPPERS[outer](WRAPPERS[inner](join(call, handler), 'f'), 'g') });
      }
    }
    for (const block of [call, `echo warn\n${call}`]) out.push({ form: 'last command', block, last: true });
    out.push({ form: 'false at the end', block: `${call} || { echo warn >&2; false; }`, last: true });
  }
  for (const [call, later] of REDIRECTED) {
    for (const [, handler] of handlers()) {
      const block = [join(call, handler), later].filter(Boolean).join('\n');
      for (const at of [0, 1, 12]) out.push({ form: null, block: WRAPPERS[at](block, 'f') });
    }
  }
  return out;
}

const TURN = 'echo "turn [${X-}] [${RC-}] [${rc-}] [${VERIFY_ERROR-}] [${STATE-}]"';
const RESET = 'X=""; RC=0; rc=0; VERIFY_ERROR=""; STATE=""';

/** Two turns or two calls of which only the first call fails, and saves in a child shell. */
function flowBlocks() {
  const out = [];
  for (const call of CALLS) {
    const second = call.replace('gsd_run a', 'gsd_run b');
    for (const [, handler] of handlers()) {
      const core = join(call, handler);
      for (const inside of ['', `\n${TURN}`]) {
        for (const reset of ['', `${RESET}\n`]) {
          out.push({ form: null, once: true, block: `for i in 1 2; do ${reset}${core}${inside}\ndone` });
        }
        out.push({ form: null, once: true, block: `i=0\nwhile [ $i -lt 2 ]; do i=$((i+1))\n${core}${inside}\ndone` });
      }
      out.push({ form: null, once: true, block: `${core}\n${join(second, handler)}` });
      for (const [open, close] of [['( ', '\n)'], ['V=$( ', '\n)']]) {
        for (const read of ['', `\n${TURN}`]) out.push({ form: null, block: `${open}${core}${read}${close}` });
      }
      out.push({ form: null, block: `V=$( ${core}\n${TURN}\n)\necho "$V"` });
    }
    for (const save of ['RC=$?', 'rc=$?']) {
      for (const rest of ['', `\n${TURN}`, '\nexit "$RC"', '\necho "warn $RC" >&2', '\nexit "$rc"']) {
        for (const [open, close] of [['( ', '\n)'], ['V=$( ', '\n)']]) {
          out.push({ form: null, block: `${open}${call}\n${save}${rest}${close}` });
        }
      }
    }
  }
  return out;
}

function ifBlocks() {
  const out = [];
  const wrappers = [WRAPPERS[0], WRAPPERS[2], WRAPPERS[4], WRAPPERS[7], WRAPPERS[8], WRAPPERS[12], WRAPPERS[3],
    (b) => `{ ${b}\n} 2>/dev/null`];
  for (const call of [...CALLS, 'X=$(gsd_run a 2>&1)']) {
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
          out.push({ form, block: wrap(shape, 'f') });
        }));
      }
    }
    for (const body of BODIES) {
      out.push({ form: null, once: true, block: `for i in 1 2; do if ! ${call}; then ${body}; fi\ndone` });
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
    out.push({ form: null, once: true, block: `for i in 1 2; do ${call}\nRC=$?\ndone` });
    out.push({ form: null, once: true, block: `for i in 1 2; do ${call}\nRC=$?\n${TURN}\ndone` });
  }
  return out;
}

/** A function in the background, its process id kept, and what a later `wait` does with it. */
function jobBlocks() {
  const out = [];
  const way = '[ "$RC" -eq 0 ] || exit "$RC"';
  const keeps = ['P="$!"', 'P="$P $!"', 'echo "$!"', '# $!', 'true\nP="$!"', ':'];
  const waits = [
    'wait "$P" || RC=$?', 'for J in $P; do\n  wait "$J" || RC=$?\ndone', 'wait', 'wait "$P"', 'wait "$P"\necho done',
    'wait "$P" || true', 'wait || RC=$?', ':',
  ];
  for (const body of ['gsd_run a || exit', 'gsd_run a']) {
    for (const keep of keeps) {
      for (const wait of waits) {
        for (const after of [way, 'echo done', '']) {
          for (const init of ['P=""; RC=0', 'RC=0']) {
            const single = init === 'RC=0' && keep === 'P="$!"';
            const form = body.endsWith('exit') && single && wait === waits[0] && after === way ? 'background job' : null;
            out.push({ form, block: [`f() { ${body}; }`, init, 'f &', keep, wait, after].filter(Boolean).join('\n') });
          }
        }
      }
    }
  }
  // Two jobs, of which only the first fails: in a loop and in a row.
  const lists = ['P="$!"', 'P=$!', 'P="$P $!"', 'P+=" $!"'];
  for (const keep of lists) {
    for (const wait of waits.slice(0, 2)) {
      const top = 'f() { gsd_run "$1" || exit; }\nP=""; RC=0';
      const form = keep === 'P="$P $!"' && wait === waits[1] ? 'list of jobs' : null;
      for (const jobs of [`for i in a b; do f "$i" &\n${keep}\ndone`, `f a &\n${keep}\nf b &\n${keep}`]) {
        out.push({ form: jobs.startsWith('for') ? form : null, only: 'a', block: `${top}\n${jobs}\n${wait}\n${way}` });
      }
    }
  }
  return out;
}

/** A call whose message is in a variable or a file, its status saved, and the places of the print. */
function messageBlocks() {
  const out = [];
  const messages = [
    ['X=$(gsd_run a 2>&1)', 'echo "$X"'], ['gsd_run a 2>f', 'cat f >&2'], ['X=$(gsd_run a 2>f)', 'cat f >&2'],
    ['gsd_run a 2>err', 'X=error'], ['gsd_run a 2>err', 'cat err >&2'],
  ];
  const saves = [(c) => `${c}\nRC=$?`, (c) => `RC=0\n${c} || RC=$?`, (c) => `${c} && RC=0 || RC=$?`];
  const tails = [
    (p) => `${p}\n[ "$RC" -eq 0 ] || exit 1`,
    (p) => `[ "$RC" -eq 0 ] || exit 1\n${p}`,
    (p) => `if [ "$RC" -ne 0 ]; then exit "$RC"; fi\n${p}`,
    (p) => `[ "$RC" -eq 0 ] || { ${p}; exit 1; }`,
    (p) => `if [ "$RC" -ne 0 ]; then ${p}; exit 1; fi`,
    (p) => `if [ "$RC" -ne 0 ]; then echo failed; exit 1; fi\n${p}`,
    (p) => `if [ "$RC" -ne 0 ]; then echo warn failed; fi\n${p}`,
    (p) => `if [ "$RC" -eq 0 ]; then ${p}; fi\nexit "$RC"`,
    (p) => `[ "$RC" -eq 0 ] && ${p}\nexit "$RC"`,
    (p) => `if [ "$RC" -ne 0 ]; then echo warn >&2; else ${p}; fi`,
    (p) => `${p}\necho "warn $RC" >&2`,
    (p) => `echo "warn $RC" >&2\n${p}`,
    (p) => `[ "$RC" -ne 0 ] || ${p}\nexit "$RC"`,
    (p) => `case $RC in 0) ${p};; esac\nexit "$RC"`,
    (p) => `case $RC in 0) ;; *) ${p};; esac\nexit "$RC"`,
  ];
  const tests = ['[ "$RC" = 0 ]', '[ "$RC" != 0 ]', '[ "$RC" -gt 0 ]', '[[ $RC -ne 0 ]]', '(( RC ))',
    '[ "$RC" -ne 0 ] && true', '[ "$RC" -eq 0 ] && true'];
  for (const test of tests) {
    tails.push((p) => `if ${test}; then ${p}; fi\nexit "$RC"`, (p) => `if ${test}; then :; else ${p}; fi\nexit "$RC"`);
  }
  for (const [call, print] of messages) {
    for (const save of saves) {
      tails.forEach((tail, at) => {
        const form = print !== 'X=error' && at === 0 ? 'print before the exit' : null;
        out.push({ form, block: `${save(call)}\n${tail(print)}` });
      });
    }
  }
  return out;
}

const ASSIGNED_RE = /(?<![\w$-])(X|RC|rc|VERIFY_ERROR|STATE|Y|V)(?==)/g;

/**
 * Each block of the grammar as `{ form, last, once, text }`. A block that is not judged by its status alone ends
 * with a marker: one that reads nothing, and one that reads each variable that the block assigns.
 */
function blocks() {
  const all = [...handlerBlocks(), ...flowBlocks(), ...ifBlocks(), ...nextBlocks(), ...jobBlocks(), ...messageBlocks()];
  return all.flatMap(({ form, block, last = false, once = false, only }) => {
    if (last) return [{ form, last, once, text: block }];
    const names = [...new Set(block.match(ASSIGNED_RE))];
    const markers = ['echo END', ...(names.length ? [`echo "END ${names.map((n) => `[\${${n}-}]`).join(' ')}"`] : [])];
    return markers.map((marker) => ({ form, last, once, only, text: `${block}\n${marker}` }));
  });
}

const own = (text) => text.split('\n').filter((line) => line !== FAILED && line !== 'ok').join('\n');

/** Whether the failing run of an accepted block shows the failure, against the healthy run. */
function shows({ last }, failing, healthy) {
  const { status, stdout, stderr } = failing;
  if (!`${stdout}${stderr}`.includes(FAILED)) return false;
  // A block that fails with each `gsd_run` never reads as a normal answer.
  if (status !== 0 && healthy.status !== 0 && !/^END/m.test(`${stdout}${healthy.stdout}`)) return true;
  if (status === healthy.status && own(stdout) === own(healthy.stdout) && own(stderr) === own(healthy.stderr)) return false;
  if (status !== 0 && !/^END/m.test(stdout)) return true;
  if (last) return false;
  const values = [...stdout.matchAll(/^(?:END|turn) .*$/gm)].flatMap(([line]) => [...line.matchAll(/\[([^\]]*)\]/g)])
    .map((match) => match[1]);
  // A normal answer in the place of the failed call is wrong, warning or not.
  if (values.some((value) => value === 'true' || value.startsWith('no '))) return false;
  if (/^warn(?!$)|^warn$/m.test(stderr) || /^warn/m.test(stdout)) return true;
  return values.some((value) => value === '7' || value === '1' || /fail|unknown|error/.test(value));
}

/** Runs `accepted` with `stub` in one bash process below `dir`; returns the result of each block. */
async function runAll(stub, accepted, dir) {
  fs.mkdirSync(dir);
  // A variable that the developer's shell exports has no effect.
  const script = ['unset ONCE ONLY X RC rc other unknown VERIFY_ERROR STATE V Y ERRORS P J i', stub];
  accepted.forEach((block, n) => {
    const once = block.only ? `ONLY=${block.only}` : block.once ? `ONCE=once.${n}` : ':';
    script.push('(', once, block.text, `) >${n}.o 2>${n}.e </dev/null`, `echo ${n} $? >>status`);
  });
  fs.writeFileSync(path.join(dir, 'blocks.sh'), `${script.join('\n')}\n`);
  const result = await runSeamAsync('bash', ['blocks.sh'], { cwd: dir });
  const read = (name) => fs.readFileSync(path.join(dir, name), 'utf8');
  const statuses = new Map(read('status').trim().split('\n').map((line) => line.split(' ').map(Number)));
  if (statuses.size !== accepted.length) throw new Error(`bash ran ${statuses.size} of ${accepted.length}: ${result.stderr}`);
  return accepted.map((_, n) => ({ status: statuses.get(n), stdout: read(`${n}.o`), stderr: read(`${n}.e`) }));
}

/** Builds the blocks, keeps those that `check` accepts and runs them twice. */
async function oracle(check, dir) {
  const all = blocks();
  const accepted = all.filter((block) => check(block.text).findings.length === 0);
  const [failing, healthy] = await Promise.all([
    runAll(FAILING, accepted, path.join(dir, 'failing')),
    runAll(HEALTHY, accepted, path.join(dir, 'healthy')),
  ]);
  const forms = [...Object.keys(DOCUMENTED), 'last command', 'branch', 'false in the branch of a last if',
    'status read by the next statement', 'background job', 'list of jobs', 'print before the exit'];
  return {
    generated: all.length,
    accepted: accepted.length,
    missingForms: forms.filter((form) => !accepted.some((block) => block.form === form)),
    hidden: accepted.flatMap((block, n) => (shows(block, failing[n], healthy[n]) ? []
      : [{ block: block.text, ...failing[n] }])),
  };
}

module.exports = { oracle };
