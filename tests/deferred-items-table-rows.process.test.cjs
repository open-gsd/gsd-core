'use strict';

// allow-test-rule: source-text-is-the-product see #7420
// The shell block of complete-milestone's [A] branch is what the runtime runs: it is read out of
// the shipped Markdown and RUN here, against a stand-in gsd-tools in a scratch project.

/**
 * #7420 — a `|` (or `\`) in an acknowledged item must not break its row in STATE.md. The block
 * prints one finished row per accepted acknowledge call, escaped as `escapeCell` does.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup, readFileNormalized } = require('./helpers.cjs');
const { runHook, requireExited } = require('./helpers/process-seam.cjs');
const { skipUnless, skipIfNoShell, findExecutable } = require('./helpers/bash-probe.cjs');
const { posixBashSkip } = require('./helpers/posix-bash-gate.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const fc = require('./helpers/fast-check-setup.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { escapeCell, parseMarkdownTable } = require('../gsd-core/bin/lib/markdown-table.cjs');

const ELABORATION = path.join(
  __dirname, '..', 'gsd-core', 'workflows', 'complete-milestone', 'detail', 'elaboration.md',
);

const DATE = '2026-01-02';
const MILESTONE = 'v1.0';
const HEADER = [
  '| Category | Item | Status | Deferred At | Milestone |',
  '|----------|------|--------|-------------|-----------|',
];
// In the order the block makes its acknowledge calls, which is the order of the rows.
const CATEGORIES = [
  'debug_sessions', 'threads', 'seeds', 'todos', 'quick_tasks',
  'uat_gaps', 'verification_gaps', 'context_questions', 'deferred_items',
];
const VALUES = ['a|b', 'a\\b', 'a\\|b', 'ab\\'];

// A call is refused when an argument equals FAKE_FAIL (`*`: every call) or it is call number
// FAKE_FAIL_CALL. FAKE_FIRST breaks the audit.
const FAKE_TOOLS = `'use strict';
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'runtime-identity') {
  process.stdout.write('{"packageName":"@opengsd/gsd-core"}');
} else if (args[1] === 'audit-open' && args[2] === '--json') {
  const audit = fs.readFileSync(process.env.FAKE_AUDIT, 'utf8');
  if (process.env.FAKE_FIRST === 'exit') process.exit(1);
  else if (process.env.FAKE_FIRST === 'garbage') process.stdout.write('not json');
  else if (process.env.FAKE_FIRST === 'twice') process.stdout.write(audit + audit);
  else if (process.env.FAKE_FIRST === 'missing-list') process.stdout.write('{"items":{"threads":[]}}');
  else process.stdout.write(audit);
} else if (args[1] === 'audit-open' && args[2] === 'acknowledge') {
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(args.slice(3)) + '\\n');
  const call = fs.readFileSync(process.env.FAKE_LOG, 'utf8').split('\\n').length - 1;
  if (process.env.FAKE_FAIL === '*' || args.includes(process.env.FAKE_FAIL)
    || String(call) === process.env.FAKE_FAIL_CALL) process.exit(1);
  // As the real writer does: no newline at the end.
  process.stdout.write('{"acknowledged":true}');
} else {
  process.exit(2);
}
`;

/** The step-2 fence of § 1: the one that calls `audit-open acknowledge`. */
function block() {
  const lines = readFileNormalized(ELABORATION).split('\n');
  for (const fence of scanFencedBlocks(lines)) {
    const body = lines.slice(fence.openLineIdx + 1, fence.closeLineIdx).join('\n');
    if (body.includes('audit-open acknowledge')) return body;
  }
  return assert.fail('elaboration.md has no fence calling audit-open acknowledge');
}

function emptyItems() {
  return Object.fromEntries(CATEGORIES.map((c) => [c, []]));
}

/** One audit item of `category` carrying `value`, with the row it has to read back as. */
function itemFor(category, value) {
  const status = `s ${value}`;
  const phased = { phase: '3', file: `${value}.md` };
  switch (category) {
    case 'debug_sessions':
    case 'threads':
      return { item: { slug: value, status }, cells: [value, status], flags: { '--slug': value } };
    case 'quick_tasks':
      return { item: { slug: value, date: '', status }, cells: [value, status], flags: { '--dir': value } };
    case 'seeds':
      return { item: { seed_id: value, status }, cells: [value, status], flags: { '--seed-id': value } };
    case 'todos':
      return { item: { filename: value }, cells: [value, '(presence-only)'], flags: { '--filename': value } };
    case 'uat_gaps':
    case 'verification_gaps':
      return {
        item: { ...phased, status },
        cells: [`3/${value}.md`, status],
        flags: { '--phase': '3', '--file': `${value}.md` },
      };
    case 'context_questions':
      return {
        item: { ...phased, question_count: 2 },
        cells: [`3/${value}.md`, '2 questions'],
        flags: { '--phase': '3', '--file': `${value}.md` },
      };
    default:
      return {
        item: { phase: '3', file: 'deferred-items.md', text: value },
        cells: [`3/deferred-items.md: ${value}`, 'acknowledged'],
        flags: { '--phase': '3', '--file': 'deferred-items.md', '--text': value },
      };
  }
}

const rowsOf = (stdout) => stdout.split('\n').filter((l) => l.startsWith('| '));

function readTable(rows) {
  const parsed = parseMarkdownTable([...HEADER, ...rows].join('\n'));
  assert.ok(parsed.ok, `table does not parse: ${JSON.stringify(parsed)}\n${rows.join('\n')}`);
  return parsed.value.rows.map((r) => [r.Category, r.Item, r.Status, r['Deferred At'], r.Milestone]);
}

const SKIP = posixBashSkip() || skipUnless('jq');

describe('#7420 deferred item rows (real shell and jq processes: the shipped shell block is the subject)', { skip: SKIP }, () => {
  let dir;
  beforeEach(() => {
    dir = createTempDir('gsd-7420-');
    fs.mkdirSync(path.join(dir, 'gsd-core', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'gsd-core', 'bin', 'gsd-tools.cjs'), FAKE_TOOLS);
  });
  afterEach(() => cleanup(dir));

  function run(items, {
    shell = 'bash', fail = '', failCall = '', first = '', sentinel = false, pathValue, asWindows = false,
  } = {}) {
    const shipped = block().replace('v[X.Y]', MILESTONE);
    const auditFile = path.join(dir, 'audit.json');
    const json = JSON.stringify({ items });
    if (sentinel) {
      const payload = path.join(dir, 'payload.json');
      fs.writeFileSync(payload, json);
      fs.writeFileSync(auditFile, `@file:${payload}`);
    } else {
      fs.writeFileSync(auditFile, json);
    }
    const log = path.join(dir, 'ack.log');
    fs.writeFileSync(log, '');
    // `date` is a shell function here, so the rows carry a fixed day.
    const script = [
      `date() { printf '%s\\n' ${DATE}; }`,
      'gsd_run() { node "$RUNTIME_DIR/gsd-core/bin/gsd-tools.cjs" "$@"; }',
      // What Windows does to the block: a native jq.exe ends each line with CR, and Git Bash
      // started by a native process makes one backslash of a doubled one.
      ...(asWindows ? [
        'jq() ( set -o pipefail; command jq "$@" | awk \'{ printf "%s\\r\\n", $0 }\' )',
        shipped.replaceAll('\\\\', '\\'),
      ] : [shipped]),
    ].join('\n');
    const env = isolatedEnv({
      home: dir,
      ...(pathValue === undefined ? {} : { path: pathValue }),
      override: {
        RUNTIME_DIR: dir, FAKE_AUDIT: auditFile, FAKE_LOG: log, FAKE_FAIL: fail,
        FAKE_FAIL_CALL: failCall, FAKE_FIRST: first, GSD_WS: '',
      },
    });
    delete env.CLAUDE_ENV_FILE;
    const argv = shell.endsWith('zsh') ? ['-f', ['-c', script]] : ['-c', [script]];
    const r = requireExited(
      runHook(argv[0], argv[1], { interpreter: shell, cwd: dir, env }),
      `${shell} <complete-milestone acknowledge block>`,
    );
    const acks = splitLines(fs.readFileSync(log, 'utf8')).filter(Boolean).map((l) => JSON.parse(l));
    return { status: r.exitCode, stdout: r.stdout, stderr: r.stderr, rows: rowsOf(r.stdout), acks };
  }

  for (const shell of ['bash', 'zsh']) {
    test(`${shell}: every category keeps five cells for values with pipes and backslashes`, (t) => {
      if (shell === 'zsh' && skipIfNoShell(t, 'zsh')) return;
      const items = emptyItems();
      const expectedRows = [];
      const expectedFlags = [];
      for (const category of CATEGORIES) {
        for (const value of VALUES) {
          const { item, cells, flags } = itemFor(category, value);
          items[category].push(item);
          expectedRows.push([category, ...cells, DATE, MILESTONE]);
          expectedFlags.push({ category, flags });
        }
      }
      const r = run(items, { shell });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(readTable(r.rows), expectedRows);
      for (const { category, flags } of expectedFlags) {
        const found = r.acks.some((args) => args[args.indexOf('--category') + 1] === category
          && Object.entries(flags).every(([flag, v]) => args[args.indexOf(flag) + 1] === v));
        assert.ok(found, `${category}: acknowledge did not get ${JSON.stringify(flags)}`);
      }
    });
  }

  test('halved backslashes and a jq that ends lines with CR leave calls and rows the same', () => {
    const items = emptyItems();
    for (const category of CATEGORIES) {
      items[category].push(...VALUES.map((value) => itemFor(category, value).item));
    }
    const plain = run(items);
    const r = run(items, { asWindows: true });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.acks.length, CATEGORIES.length * VALUES.length);
    assert.deepEqual(r.acks, plain.acks);
    assert.deepEqual(r.rows, plain.rows);
  });

  test('values without pipes or backslashes print the row the template shows', () => {
    const items = emptyItems();
    items.debug_sessions.push({ slug: 'my-slug', status: 'investigating' });
    items.todos.push({ filename: 'a.md' });
    const r = run(items);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.rows, [
      `| debug_sessions | my-slug | investigating | ${DATE} | ${MILESTONE} |`,
      `| todos | a.md | (presence-only) | ${DATE} | ${MILESTONE} |`,
    ]);
  });

  test('the rows come in the order of the calls', () => {
    const items = emptyItems();
    items.quick_tasks.push({ slug: 'q', date: '2026-01-01', status: 'missing' });
    items.deferred_items.push({ phase: '3', file: 'deferred-items.md', text: 'd' });
    items.threads.push({ slug: 't', status: 'open' });
    const r = run(items);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(readTable(r.rows).map((row) => row[0]), ['threads', 'quick_tasks', 'deferred_items']);
  });

  test('the @file: form of the audit prints the same rows', () => {
    const items = emptyItems();
    items.seeds.push({ seed_id: 'SEED|1', status: 'dormant' });
    const r = run(items, { sentinel: true });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(readTable(r.rows), [['seeds', 'SEED|1', 'dormant', DATE, MILESTONE]]);
  });

  test('new rows appended under an older table leave the older row unchanged', () => {
    const items = emptyItems();
    items.threads.push({ slug: 'x|y', status: 'open' });
    const r = run(items);
    assert.equal(r.status, 0, r.stderr);
    const older = '| seeds | SEED-001 | dormant | 2025-12-01 | v0.9 |';
    const state = [...HEADER, older, ...r.rows].join('\n');
    assert.equal(state.split('\n')[HEADER.length], older);
    assert.deepEqual(readTable([older, ...r.rows]), [
      ['seeds', 'SEED-001', 'dormant', '2025-12-01', 'v0.9'],
      ['threads', 'x|y', 'open', DATE, MILESTONE],
    ]);
  });

  test('skipped entries print no row; archived and active phase items both do', () => {
    const items = emptyItems();
    for (const category of CATEGORIES) items[category].push({ scan_error: true });
    items.todos.push({ _remainder_count: 3, filename: '' });
    items.uat_gaps.push({ phase: '1', file: 'a.md', status: 'partial' });
    items.uat_gaps.push({ phase: '1', file: 'a.md', status: 'partial', archived_milestone: 'v0.9' });
    items.deferred_items.push({ phase: '2', file: 'deferred-items.md', text: 'later', archived_milestone: 'v0.9' });
    const r = run(items);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(readTable(r.rows), [
      ['uat_gaps', '1/a.md', 'partial', DATE, MILESTONE],
      ['uat_gaps', '1/a.md', 'partial', DATE, MILESTONE],
      ['deferred_items', '2/deferred-items.md: later', 'acknowledged', DATE, MILESTONE],
    ]);
    assert.equal(r.acks.length, 3);
  });

  test('an empty audit prints no row', () => {
    const r = run(emptyItems());
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.rows, []);
  });

  test('a refused item gets no row, every accepted one does, and the block exits 1', () => {
    const items = emptyItems();
    items.threads.push({ slug: 'ok', status: 'open' }, { slug: 'bad', status: 'open' }, { slug: 'ok-2', status: 'open' });
    items.seeds.push({ seed_id: 'SEED-1', status: 'dormant' });
    const r = run(items, { fail: 'bad' });
    assert.equal(r.status, 1, r.stderr);
    assert.deepEqual(readTable(r.rows), [
      ['threads', 'ok', 'open', DATE, MILESTONE],
      ['threads', 'ok-2', 'open', DATE, MILESTONE],
      ['seeds', 'SEED-1', 'dormant', DATE, MILESTONE],
    ]);
  });

  test('an item whose identifier is empty is reported, not passed over', () => {
    const named = { threads: 'slug', seeds: 'seed_id', todos: 'filename', quick_tasks: 'dir' };
    const items = emptyItems();
    items.threads.push({ slug: '', status: 'open' }, { slug: 'ok', status: 'open' });
    items.seeds.push({ seed_id: '', status: 'dormant' });
    items.todos.push({ filename: '' });
    items.quick_tasks.push({ slug: '', date: '', status: 'open' });
    const r = run(items);
    assert.equal(r.status, 1, r.stderr);
    assert.deepEqual(readTable(r.rows), [['threads', 'ok', 'open', DATE, MILESTONE]]);
    for (const [category, name] of Object.entries(named)) {
      assert.ok(r.stderr.includes(`${category}: no ${name} could be read from {`), r.stderr);
    }
  });

  for (const shell of ['bash', 'zsh']) {
    test(`${shell}: a deferred text with a NUL byte is reported and never names another item`, (t) => {
      if (shell === 'zsh' && skipIfNoShell(t, 'zsh')) return;
      const items = emptyItems();
      for (const text of ['abc\u0000def', 'abc']) {
        items.deferred_items.push({ phase: '3', file: 'deferred-items.md', text });
      }
      const r = run(items, { shell });
      assert.equal(r.status, 1, r.stderr);
      assert.deepEqual(r.acks.map((args) => args[args.indexOf('--text') + 1]), ['abc']);
      assert.deepEqual(readTable(r.rows).map((row) => row[1]), ['3/deferred-items.md: abc']);
      assert.match(r.stderr, /deferred_items: the text is empty or holds a NUL byte/);
    });
  }

  test('when every acknowledge call is refused there is no row', () => {
    const items = emptyItems();
    items.threads.push({ slug: 'a', status: 'open' }, { slug: 'b', status: 'open' });
    const r = run(items, { fail: '*' });
    assert.equal(r.status, 1, r.stderr);
    assert.deepEqual(r.rows, []);
  });

  test('seven todos over two passes give one row each', () => {
    const todo = (n) => ({ filename: `t${n}.md` });
    const first = emptyItems();
    first.todos.push(...[1, 2, 3, 4, 5].map(todo), { _remainder_count: 2, filename: '' });
    const second = emptyItems();
    second.todos.push(todo(6), todo(7));
    const rows = [];
    for (const items of [first, second]) {
      const r = run(items);
      assert.equal(r.status, 0, r.stderr);
      rows.push(...r.rows);
    }
    assert.deepEqual(readTable(rows).map((row) => row[1]), [1, 2, 3, 4, 5, 6, 7].map((n) => `t${n}.md`));
  });

  test('equal deferred text in two folders, the second refused, gives the first row and exit 1', () => {
    const items = emptyItems();
    items.deferred_items.push(
      { phase: '02-a', file: 'deferred-items.md', text: 'same' },
      { phase: '02-b', file: 'deferred-items.md', text: 'same' },
    );
    const r = run(items, { failCall: '2' });
    assert.equal(r.status, 1, r.stderr);
    assert.deepEqual(readTable(r.rows), [
      ['deferred_items', '02-a/deferred-items.md: same', 'acknowledged', DATE, MILESTONE],
    ]);
  });

  test('line breaks and control characters in a status stay inside one cell', () => {
    const items = emptyItems();
    items.threads.push({ slug: 't', status: 'open\r## Heading\u001b\u0085\u2028x' });
    const r = run(items);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.rows, [`| threads | t | open ## Heading   x | ${DATE} | ${MILESTONE} |`]);
  });

  for (const first of ['exit', 'garbage', 'twice', 'missing-list']) {
    test(`a broken audit (${first}) stops the block before any acknowledge call`, () => {
      const items = emptyItems();
      items.threads.push({ slug: 'ok', status: 'open' });
      const r = run(items, { first });
      assert.equal(r.status, 1, r.stderr);
      assert.deepEqual(r.acks, []);
      assert.deepEqual(r.rows, []);
      assert.match(r.stderr, first === 'exit' ? /audit-open failed/ : /the audit failed or is not the expected JSON/);
    });
  }

  test('without jq the block says so and calls nothing', () => {
    const emptyBin = path.join(dir, 'empty-bin');
    fs.mkdirSync(emptyBin);
    const items = emptyItems();
    items.threads.push({ slug: 'ok', status: 'open' });
    const r = run(items, { shell: findExecutable('bash'), pathValue: emptyBin });
    assert.equal(r.status, 1, r.stderr);
    assert.deepEqual(r.acks, []);
    assert.match(r.stderr, /jq is missing/);
  });

  test('the jq cell escaping agrees with escapeCell', () => {
    const def = block().split('\n').map((l) => l.trim()).find((l) => l.startsWith('def cell:'));
    assert.ok(def, 'the block must define the jq function `cell` on one line');
    const agree = (values) => {
      const r = requireExited(
        runHook('-c', [`${def} map(cell)`], { interpreter: 'jq', input: JSON.stringify(values) }),
        'jq cell',
      );
      assert.equal(r.exitCode, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), values.map(escapeCell));
    };
    // U+FEFF is left out: String#trim strips it and jq's `\s` does not; parity is needed for
    // ordinary whitespace only.
    agree([...VALUES, '', ' a ', 'a\nb', 'a\r\n\r\nb', 'a\n\n\nb', 'a\rb', '\n|\n', '\\\\|', '\u00a0a\u3000', '\u0085a\u007f', 'a\u0000b', 'a\tb']);
    const piece = fc.constantFrom(
      'a', 'b', '|', '\\', ' ', '\t', '\n', '\r', '\u0000', '\u001b', '\u0085', '\u00a0', '\u2028', '\u2029', '\u3000',
    );
    const value = fc.array(piece, { maxLength: 12 }).map((parts) => parts.join(''));
    fc.assert(fc.property(fc.array(value, { minLength: 1, maxLength: 40 }), agree), { numRuns: 30 });
  });
});
