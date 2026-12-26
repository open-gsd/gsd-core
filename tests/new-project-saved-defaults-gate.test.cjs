'use strict';

// #6683: new-project Step 5 offered "Use as-is" for a defaults.json that held none of the workflow preference
// keys the step labels (an installer-written `resolve_model_ids` / `runtime` only file). The step now computes
// which labelled keys the file holds and takes the fresh path, with one reason line, when there are none.
// Every case runs the bash block the workflow ships.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fc = require('fast-check');

const { extractBashBlockContaining } = require('./helpers/pr-branch-filter.cjs');
const { cleanup } = require('./helpers.cjs');
const { runHook } = require('./helpers/process-seam.cjs');

const WORKFLOW = path.join(__dirname, '..', 'gsd-core', 'workflows', 'new-project.md');
const LABELLED = [
  'mode', 'granularity', 'parallelization', 'commit_docs', 'model_profile',
  'workflow.research', 'workflow.plan_check', 'workflow.verifier',
  'plan_review.source_grounding', 'workflow.agent_hint_routing',
];

function gateBlock() {
  return extractBashBlockContaining(fs.readFileSync(WORKFLOW, 'utf8').replace(/\r\n/g, '\n'), 'SAVED_PREF_KEYS=');
}

/** Run the shipped gate against a GSD_HOME holding `defaults` (a string, or null for no file). */
function runGate(defaults) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6683-'));
  try {
    if (defaults !== null) {
      fs.mkdirSync(path.join(home, '.gsd'), { recursive: true });
      fs.writeFileSync(path.join(home, '.gsd', 'defaults.json'), defaults);
    }
    const r = runHook('-c', [`${gateBlock()}\nprintf '\\n@@%s' "$SAVED_PREF_KEYS"`], {
      interpreter: 'bash',
      env: { ...process.env, GSD_HOME: home },
    });
    assert.equal(r.exitCode, 0, r.stderr);
    const [out, keys] = r.stdout.split('\n@@');
    const lines = out.split('\n').filter(Boolean);
    const values = lines.filter((line) => /^[\w.]+=/.test(line));
    const reason = lines.filter((line) => !values.includes(line)).join('\n');
    return { keys: keys === '' ? [] : keys.split(' '), values, reason, output: r.stdout, stderr: r.stderr };
  } finally {
    cleanup(home);
  }
}

/** Build a defaults object holding exactly `keys` (dotted keys nest), plus the installer-written ones. */
function defaultsWith(keys) {
  const obj = { resolve_model_ids: 'omit', runtime: 'claude' };
  for (const k of keys) {
    const [a, b] = k.split('.');
    if (b) obj[a] = { ...(obj[a] || {}), [b]: true };
    else obj[a] = 'x';
  }
  return JSON.stringify(obj);
}

describe('#6683 new-project saved-defaults gate', () => {
  test('a missing defaults file keeps the current behavior: no keys, no reason line', () => {
    const r = runGate(null);
    assert.deepEqual(r.keys, []);
    assert.equal(r.reason, '');
  });

  test('a file holding only installer-written keys asks fresh, with one reason line', () => {
    const r = runGate(JSON.stringify({ resolve_model_ids: 'omit', runtime: 'claude' }));
    assert.deepEqual(r.keys, []);
    assert.equal(r.reason.split('\n').length, 1, r.reason);
    assert.match(r.reason, /no workflow preferences/);
  });

  test('limit-1 / limit / limit+1: zero, one and two labelled keys', () => {
    assert.deepEqual(runGate(defaultsWith([])).keys, []);
    assert.deepEqual(runGate(defaultsWith(['mode'])).keys, ['mode']);
    assert.deepEqual(runGate(defaultsWith(['mode', 'workflow.research'])).keys, ['mode', 'workflow.research']);
  });

  test('a subset lists only the keys present and prints no reason', () => {
    const r = runGate(defaultsWith(['granularity', 'plan_review.source_grounding']));
    assert.deepEqual(r.keys, ['granularity', 'plan_review.source_grounding']);
    assert.equal(r.reason, '');
  });

  test('a file with every labelled key lists all ten', () => {
    assert.deepEqual(runGate(defaultsWith(LABELLED)).keys, LABELLED);
  });

  test('a nested workflow object holding no labelled key counts as no preferences', () => {
    const r = runGate(JSON.stringify({ workflow: { unrelated: true }, runtime: 'claude' }));
    assert.deepEqual(r.keys, []);
    assert.match(r.reason, /no workflow preferences/);
  });

  test('a file that is not valid JSON counts as no preferences, with the reason line', () => {
    const r = runGate('{ not json');
    assert.deepEqual(r.keys, []);
    assert.match(r.reason, /no workflow preferences/);
  });

  test('JSON that is not an object, and null values, hold no preferences', () => {
    for (const raw of ['null', '[]', '"x"', '42', 'true', '{"workflow":null,"runtime":"x"}', '{"mode":null}']) {
      const r = runGate(raw);
      assert.deepEqual(r.keys, [], raw);
      assert.match(r.reason, /no workflow preferences/, raw);
    }
  });

  test('an empty file keeps the missing-file behavior: no keys, no reason line', () => {
    const r = runGate('');
    assert.deepEqual(r.keys, []);
    assert.equal(r.reason, '');
  });

  // #7525: the step shows the saved values from this output; the model does not open the file.
  test('the block prints each labelled value and nothing else the file holds', () => {
    const r = runGate(JSON.stringify({
      mode: 'yolo', commit_docs: false, parallelization: { enabled: true, note: 'MADEUP-object' },
      workflow: { research: true, unrelated: 'MADEUP-unlabelled' }, brave_search: 'MADEUP-key-field',
      openai_api_key: 'MADEUP-credential',
    }));
    assert.deepEqual(r.values, ['mode="yolo"', 'parallelization=(custom)', 'commit_docs=false', 'workflow.research=true']);
    assert.ok(!r.output.includes('MADEUP'), r.output);
  });

  test('property: any subset of the labelled keys is reported exactly, unlabelled keys never are', () => {
    fc.assert(
      fc.property(fc.subarray(LABELLED), (subset) => {
        const expected = LABELLED.filter((k) => subset.includes(k));
        return JSON.stringify(runGate(defaultsWith(subset)).keys) === JSON.stringify(expected);
      }),
      { numRuns: 20 },
    );
  });

  // #7525: a labelled setting is printed only when its value is one the setting allows.
  test('a labelled setting with a value it does not allow prints as (custom)', () => {
    const r = runGate(JSON.stringify({
      mode: 'MADEUP-mode', granularity: 'MADEUP-granularity', model_profile: 'MADEUP-profile',
      commit_docs: 'MADEUP-flag', parallelization: 12345678, workflow: { research: 'MADEUP-research' },
    }));
    assert.deepEqual(r.values, [
      'mode=(custom)', 'granularity=(custom)', 'parallelization=(custom)', 'commit_docs=(custom)',
      'model_profile=(custom)', 'workflow.research=(custom)',
    ]);
    assert.ok(!r.output.includes('MADEUP'), r.output);
  });

  test('every allowed value prints as it is', () => {
    const r = runGate(JSON.stringify({
      mode: 'interactive', granularity: 'fine', model_profile: 'adaptive', commit_docs: true, parallelization: false,
    }));
    assert.deepEqual(r.values, [
      'mode="interactive"', 'granularity="fine"', 'parallelization=false', 'commit_docs=true', 'model_profile="adaptive"',
    ]);
  });

  test('when node cannot run, the block does not say the file holds no preferences', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-7525-'));
    try {
      fs.mkdirSync(path.join(home, '.gsd'), { recursive: true });
      fs.writeFileSync(path.join(home, '.gsd', 'defaults.json'), '{"mode":"yolo"}');
      const r = runHook('-c', [`node() { return 127; }\n${gateBlock()}`], { interpreter: 'bash', env: { ...process.env, GSD_HOME: home } });
      assert.equal(r.exitCode, 0, r.stderr);
      assert.doesNotMatch(r.stdout, /no workflow preferences/);
      assert.match(r.stdout, /could not be read/);
    } finally {
      cleanup(home);
    }
  });
});

// #7525: a committed config.json holds API keys, so a diff a shipped prompt runs must leave it out.
describe('a diff that a shipped prompt runs leaves the planning config files out (#7525)', () => {
  const { createTempDir } = require('./helpers.cjs');
  const { gitOrThrow } = require('./helpers/git-fixture.cjs');

  const CONFIGS = [
    '.planning/config.json',
    '.planning/config.json.bak',
    '.planning/workstreams/alpha/config.json',
    '.planning/payments/config.json',
    'app/.planning/config.json',
  ];
  const OWN = ['config.json', 'src/config.json', '.planning/STATE.md', 'src/a.js'];

  /** A repository whose branch `base` lacks the files, with one commit and one uncommitted change after it. */
  function repository(t) {
    const dir = createTempDir('gsd-7525-diff-');
    t.after(() => cleanup(dir));
    const git = (...args) => gitOrThrow(args, { cwd: dir });
    const write = (file, text) => {
      fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    };
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'test');
    write('readme', 'base\n');
    git('add', '-A');
    git('commit', '-qm', 'base');
    git('branch', 'base');
    for (const file of CONFIGS) write(file, 'MADEUP-committed\n');
    for (const file of OWN) write(file, 'OWN-committed\n');
    git('add', '-A');
    git('commit', '-qm', 'work');
    for (const file of CONFIGS) write(file, 'MADEUP-uncommitted\n');
    for (const file of OWN) write(file, 'OWN-uncommitted\n');
    return dir;
  }

  function run(command, cwd) {
    const result = runHook('-c', [command], { interpreter: 'bash', cwd });
    assert.strictEqual(result.exitCode, 0, result.stderr);
    return result.stdout;
  }

  /** The text of a shipped prompt. */
  function shipped(file) {
    return fs.readFileSync(path.join(__dirname, '..', file), 'utf-8');
  }

  function assertLeftOut(output) {
    assert.ok(!output.includes('MADEUP'), 'a planning config file reached the diff');
    for (const file of OWN) assert.ok(output.includes(`b/${file}`), `${file} is missing from the diff`);
  }

  test('ship.md: the diff for the external review command, from the root and from a subfolder', (t) => {
    const line = shipped('gsd-core/workflows/ship.md').split(/\r?\n/).find((l) => l.trim().startsWith('DIFF=$('));
    assert.ok(line, 'ship.md has no DIFF= line');
    const command = `BASE_BRANCH=base\n${line.trim()}\nprintf '%s' "$DIFF"`;
    const dir = repository(t);
    for (const cwd of [dir, path.join(dir, 'src')]) assertLeftOut(run(command, cwd));
  });

  for (const [file, start] of [
    ['commands/gsd/forensics.md', 'git diff'],
    ['gsd-core/references/debugger-fix-acceptance.md', 'git diff'],
    ['gsd-core/workflows/execute-phase/detail/elaboration.md', 'git diff --'],
    ['gsd-core/references/git-integration.md', 'git diff <hash>'],
  ]) {
    test(`${file}: the diff it names`, (t) => {
      const span = shipped(file).split('`').find((part) => part.startsWith(start) && !part.includes('\n'));
      assert.ok(span, `${file} names no \`${start}\` command`);
      assertLeftOut(run(span.replace('<hash>^..<hash>', 'HEAD^..HEAD'), repository(t)));
    });
  }
});
