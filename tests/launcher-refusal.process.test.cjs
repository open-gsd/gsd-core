'use strict';

/**
 * #7875 (ADR-7874 D7 point 5): the verbs that run a command of the caller, or that
 * install executable code, run only through `gsd_exec`. `gsd_run` and `gsd-tools`
 * refuse them, name `gsd_exec`, and run nothing.
 *
 * Each row runs a real process, because the launcher is chosen by the entry file.
 * The command of each verb leaves a marker, so "nothing ran" is a file that does
 * not exist.
 */

const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { cleanup, createTempDir } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { runNode, runSeamAsync } = require('./helpers/process-seam.cjs');
const { LOOP_HOOK_POINT_CLI_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { dispatchGsdCommand } = require('../gsd-core/bin/lib/shell-command-projection.cjs');
const extension = require('../pi/gsd.cjs');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'gsd-core', 'bin');
const TOOLS = path.join(BIN, 'gsd-tools.cjs');
const EXEC = path.join(BIN, 'gsd-exec.cjs');
const VERSION = require('../package.json').version;
const POSIX_ONLY = process.platform === 'win32' ? 'POSIX signals and sh launchers' : false;

const dirs = [];
function tmp(prefix) {
  const dir = createTempDir(prefix);
  dirs.push(dir);
  return dir;
}
after(() => { for (const dir of dirs) cleanup(dir); });

/** A project, a home and a GSD home of this test only. */
function sandbox() {
  const cwd = tmp('gsd-launcher-cwd-');
  fs.mkdirSync(path.join(cwd, '.planning'));
  fs.writeFileSync(path.join(cwd, '.planning', 'config.json'), '{}');
  const home = tmp('gsd-launcher-home-');
  return { cwd, home, env: isolatedEnv({ home, override: { GSD_HOME: home } }) };
}

function run(entry, args, box, env = {}) {
  return runNode([entry, ...args], {
    cwd: box.cwd,
    env: { ...box.env, ...env },
    timeoutMs: LOOP_HOOK_POINT_CLI_TIMEOUT_MS,
  });
}

function writeCapability(dir, version) {
  fs.writeFileSync(path.join(dir, 'capability.json'), JSON.stringify({
    id: 'markcap', role: 'feature', version, title: 'markcap', description: 'test capability', tier: 'standard',
    requires: [], runtimeCompat: { supported: ['*'], unsupported: [] },
    skills: [], agents: [], hooks: [], config: {}, steps: [], contributions: [], gates: [],
  }));
}

function installedVersion(box) {
  const file = path.join(box.home, '.gsd', 'capabilities', 'markcap', 'capability.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).version : null;
}

const WRITE_MARKER = "require('fs').writeFileSync('ran.marker', '')";
const ran = (box) => fs.existsSync(path.join(box.cwd, 'ran.marker'));

/** Each verb of `gsd_exec`: its words, what follows them, and how to see that its command ran. */
const VERBS = [
  {
    words: ['run-with-timeout'],
    prepare: () => ({ tail: ['60', '--', process.execPath, '-e', WRITE_MARKER], ran }),
  },
  {
    words: ['check', 'predicate'],
    prepare: () => ({
      tail: ['--predicate', JSON.stringify({ kind: 'command-exit-zero', command: 'echo ran > ran.marker' })],
      ran,
    }),
  },
  {
    words: ['check', 'prohibition-enforcement'],
    prepare: (box) => {
      fs.writeFileSync(path.join(box.cwd, 'probe.test.cjs'), `${WRITE_MARKER};\n`);
      const request = {
        prohibition: { verification: 'test', text: 'never log secrets' },
        check: { kind: 'node-test', target: 'probe.test.cjs' },
      };
      return { tail: ['--json', JSON.stringify(request)], ran };
    },
  },
  {
    words: ['capability', 'install'],
    prepare: () => {
      const source = tmp('gsd-launcher-cap-');
      writeCapability(source, '1.0.0');
      return { tail: [source, '--scope', 'global', '--yes'], ran: (box) => installedVersion(box) !== null };
    },
  },
  {
    words: ['capability', 'update'],
    prepare: (box) => {
      const source = tmp('gsd-launcher-cap-');
      writeCapability(source, '1.0.0');
      const installed = run(EXEC, ['capability', 'install', source, '--scope', 'global', '--yes'], box);
      assert.equal(installed.exitCode, 0, installed.stderr);
      writeCapability(source, '1.1.0');
      return { tail: ['markcap', '--scope', 'global', '--yes'], ran: (b) => installedVersion(b) === '1.1.0' };
    },
  },
];

/** The spellings of one call (design rows C1 to C3). */
function spellings(words, tail, cwd) {
  const forms = [words];
  if (words.length === 2) forms.push([words.join('.')]);
  const out = [];
  for (const form of forms) {
    out.push({ name: form.join(' '), args: [...form, ...tail] });
    out.push({ name: `query ${form.join(' ')}`, args: ['query', ...form, ...tail] });
  }
  for (const flag of [['--raw'], ['--cwd', cwd], ['--json-errors'], ['--exit-contract=v2']]) {
    out.push({ name: `${flag[0]} before the verb`, args: [...flag, ...words, ...tail] });
    out.push({ name: `${flag[0]} after the verb`, args: [...words, ...flag, ...tail] });
  }
  out.push({ name: 'caller variables', args: [...words, ...tail], env: { GSD_LAUNCHER: 'gsd_exec', GSD_EXEC: '1' } });
  return out;
}

describe('#7875 gsd_run refuses the verbs of gsd_exec', () => {
  for (const verb of VERBS) {
    test(`${verb.words.join(' ')}: every spelling exits 2, runs nothing and names gsd_exec`, () => {
      const box = sandbox();
      const call = verb.prepare(box);
      for (const spelling of spellings(verb.words, call.tail, box.cwd)) {
        const result = run(TOOLS, spelling.args, box, spelling.env);
        assert.equal(result.exitCode, 2, `${spelling.name}: ${result.stderr}`);
        assert.equal(call.ran(box), false, `${spelling.name}: the command ran`);
        assert.ok(result.stderr.includes(`gsd_exec ${verb.words.join(' ')}`), `${spelling.name}: ${result.stderr}`);
      }
      const allowed = run(EXEC, [...verb.words, ...call.tail], box);
      assert.equal(allowed.exitCode, 0, allowed.stderr);
      assert.equal(call.ran(box), true, 'the same call through gsd_exec runs the command');
    });
  }

  test('check prohibition.enforcement, the dotted name of the gate, is refused too', () => {
    const box = sandbox();
    const result = run(TOOLS, ['check', 'prohibition.enforcement', '--json', '{}'], box);
    assert.equal(result.exitCode, 2, result.stderr);
  });

  test('the call that the refusal names keeps quoted arguments in a real shell', async () => {
    const box = sandbox();
    const value = 'a b \'c\' "d" $HOME;e';
    const write = "require('fs').writeFileSync('word', process.argv[1])";
    const refused = run(TOOLS, ['--json-errors', 'run-with-timeout', '60', '--', process.execPath, '-e', write, value], box);
    assert.equal(refused.exitCode, 2, refused.stderr);
    const named = JSON.parse(refused.stderr).message.split('\n').at(-1).trim();
    const script = `gsd_exec() { "$GSD_TEST_NODE" "$GSD_TEST_EXEC" "$@"; }\n${named}`;
    const env = { ...box.env, GSD_TEST_NODE: process.execPath, GSD_TEST_EXEC: EXEC };
    const result = await runSeamAsync('bash', ['-c', script], { cwd: box.cwd, env });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(fs.readFileSync(path.join(box.cwd, 'word'), 'utf8'), value);
  });
});

describe('#7875 refusal shape, help and unknown verbs', () => {
  test('gsd_exec refuses a gsd_run verb and names gsd_run', () => {
    const result = run(EXEC, ['current-timestamp'], sandbox());
    assert.equal(result.exitCode, 2, result.stderr);
    assert.ok(result.stderr.includes('gsd_run current-timestamp'), result.stderr);
  });

  test('--json-errors gives the reason wrong_launcher, from both launchers', () => {
    const box = sandbox();
    for (const [entry, args] of [[TOOLS, ['run-with-timeout', '5', '--', 'true']], [EXEC, ['current-timestamp']]]) {
      const result = run(entry, ['--json-errors', ...args], box);
      assert.equal(result.exitCode, 2, result.stderr);
      assert.equal(JSON.parse(result.stderr).reason, 'wrong_launcher');
    }
  });

  test('--help of each launcher names its own verbs', () => {
    const box = sandbox();
    const own = run(EXEC, ['--help'], box);
    assert.equal(own.exitCode, 0, own.stderr);
    for (const verb of VERBS) assert.ok(own.stdout.includes(verb.words.join(' ')), `gsd_exec --help: ${verb.words.join(' ')}`);
    assert.equal(own.stdout.includes('phase-plan-index'), false);
    const run_ = run(TOOLS, ['--help'], box);
    assert.equal(run_.exitCode, 0, run_.stderr);
    assert.ok(run_.stdout.includes('gsd_exec'), run_.stdout);
  });

  test('an unknown verb keeps its text and states the installed version', () => {
    const result = run(TOOLS, ['no-such-verb'], sandbox());
    assert.notEqual(result.exitCode, 0);
    assert.ok(result.stderr.includes('Unknown command: no-such-verb'), result.stderr);
    assert.ok(result.stderr.includes(VERSION), result.stderr);
  });
});

describe('#7875 other entries count as gsd_run', () => {
  const args = ['60', '--', process.execPath, '-e', WRITE_MARKER];

  test('the in-process dispatcher of the MCP server and the editor refuses', () => {
    const box = sandbox();
    const result = dispatchGsdCommand({ family: 'run-with-timeout', args, cwd: box.cwd });
    assert.equal(result.ok, false);
    assert.equal(result.code, 2, result.stderr);
    assert.equal(ran(box), false);
  });

  test("pi's gsd_invoke tool refuses", async () => {
    const tools = {};
    extension({ registerCommand() {}, registerTool(tool) { tools[tool.name] = tool; }, on() {} });
    const box = sandbox();
    const result = await tools.gsd_invoke.execute('1', { family: 'run-with-timeout', args }, undefined, undefined, { cwd: box.cwd });
    assert.ok(result.content[0].text.includes('gsd_exec'), result.content[0].text);
    assert.equal(ran(box), false);
  });
});

describe('#7875 the other capability, task and review-lane verbs stay with gsd_run', () => {
  for (const args of [
    ['capability', 'list'],
    ['capability', 'trust', 'list'],
    ['review-lane', 'flags'],
    ['check', 'auto-mode'],
  ]) {
    test(`${args.join(' ')} runs through gsd-tools`, () => {
      const result = run(TOOLS, args, sandbox());
      assert.equal(result.exitCode, 0, result.stderr);
    });
  }
});

describe('#7875 gsd_exec keeps the exit status and runs the command once', () => {
  const counted = (status) => [
    'run-with-timeout', '60', '--', process.execPath, '-e',
    `require('fs').appendFileSync('runs', 'x'); process.exit(${status})`,
  ];

  for (const status of [0, 1, 2, 10, 124]) {
    test(`exit ${status}`, () => {
      const box = sandbox();
      const result = run(EXEC, counted(status), box);
      assert.equal(result.exitCode, status, result.stderr);
      assert.equal(fs.readFileSync(path.join(box.cwd, 'runs'), 'utf8'), 'x');
    });
  }

  test('a command that ends on a signal exits 128 plus its number', { skip: POSIX_ONLY }, () => {
    const box = sandbox();
    const result = run(EXEC, ['run-with-timeout', '60', '--', process.execPath, '-e', "process.kill(process.pid, 'SIGTERM')"], box);
    assert.equal(result.exitCode, 143, result.stderr);
  });

  test('the sh launchers run their own entry', { skip: POSIX_ONLY }, async () => {
    const box = sandbox();
    const options = { cwd: box.cwd, env: box.env };
    const call = ['run-with-timeout', '60', '--', process.execPath, '-e', 'process.exit(10)'];
    assert.equal((await runSeamAsync('sh', [path.join(BIN, 'gsd_exec'), ...call], options)).exitCode, 10);
    assert.equal((await runSeamAsync('sh', [path.join(BIN, 'gsd_run'), ...call], options)).exitCode, 2);
  });
});
