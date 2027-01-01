'use strict';

/**
 * #7029 (Phase 4 of #4846): the `pause-work` workflow's autopause arm step. The shell fence in the Markdown is the
 * product, so it is extracted by its `# fence=pause-autopause-arm` marker and RUN under bash against a scratch project
 * with a staged copy of the real hook. The flags come from user-typed arguments; every hostile case must stay data.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { cleanup } = require('./helpers.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const ROOT = path.join(__dirname, '..');
const WORKFLOW = path.join(ROOT, 'gsd-core', 'workflows', 'pause-work.md');
const HAS_BASH = (() => {
  try {
    return runHook('-c', ['true'], { interpreter: 'bash' }).exitCode === 0;
  } catch {
    return false;
  }
})();

/** The body of the bash fence whose first line is `# fence=pause-autopause-arm`. */
function fence() {
  const lines = splitLines(fs.readFileSync(WORKFLOW, 'utf-8'));
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] !== '```bash' || lines[i + 1] !== '# fence=pause-autopause-arm') continue;
    const body = [];
    for (let j = i + 1; j < lines.length && lines[j] !== '```'; j++) body.push(lines[j]);
    return body.join('\n');
  }
  throw new Error('no fence marked fence=pause-autopause-arm in pause-work.md');
}

/** What the runtime does with `$ARGUMENTS`: textual substitution before the shell sees the fence. */
const withArgs = (body, args) => body.split('$ARGUMENTS').join(args);

describe('the pause-work autopause arm fence, executed', { skip: !HAS_BASH }, () => {
  let project;
  let configDir;

  const posix = (file) => file.replace(/\\/g, '/');
  /** The stand-in `gsd_run` of the install at `base`; the fence reads the hook beside it (#7875). */
  function stageLauncher(base, body) {
    const bin = path.join(base, 'gsd-core', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'gsd_run'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return bin;
  }
  const onPath = (bin) => `PATH="$(cd '${posix(bin)}' && pwd):$PATH"\n`;

  /** Stage a stand-in hook that records its argv, in the install's hooks directory. */
  function stageHook() {
    const hooks = path.join(configDir, 'hooks');
    fs.mkdirSync(hooks, { recursive: true });
    fs.writeFileSync(path.join(hooks, 'gsd-pause-hook.js'),
      "process.stdout.write(JSON.stringify({ argv: process.argv.slice(2) }) + '\\n');\n");
  }

  const run = (args) => {
    const r = runHook('-c', [onPath(path.join(configDir, 'gsd-core', 'bin')) + withArgs(fence(), args)], {
      interpreter: 'bash',
      cwd: project,
      env: isolatedEnv({ home: configDir, override: { CLAUDE_CONFIG_DIR: configDir } }),
    });
    return { status: r.exitCode, out: r.stdout, err: r.stderr };
  };

  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'pause-arm-proj-'));
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pause-arm-cfg-'));
    // The query fails, so the fence takes the current directory as the project root.
    stageLauncher(configDir, 'exit 1');
  });
  afterEach(() => {
    cleanup(project);
    cleanup(configDir);
  });

  test('W1 no flag with the hook staged asks for status', () => {
    stageHook();
    const r = run('');
    assert.equal(r.status, 0, r.err);
    assert.deepEqual(JSON.parse(r.out.trim().split('\n').pop()), { argv: ['status'] });
  });

  test('W2 no staged hook: unavailable, the mode is reported', () => {
    const none = run('');
    assert.equal(none.status, 0, none.err);
    assert.match(none.out, /autopause=unavailable mode=none/);
    const armed = run('--request-now');
    assert.match(armed.out, /autopause=unavailable mode=request-now/);
  });

  test('W3 each flag runs arm with that mode', () => {
    stageHook();
    assert.deepEqual(JSON.parse(run('--request-now').out.trim().split('\n').pop()), { argv: ['arm', 'request-now'] });
    assert.deepEqual(JSON.parse(run('--keep-session').out.trim().split('\n').pop()), { argv: ['arm', 'keep-session'] });
    assert.deepEqual(JSON.parse(run('--keep-session --role Lead').out.trim().split('\n').pop()), { argv: ['arm', 'keep-session'] });
  });

  test('everything after --role is role text, not a flag', () => {
    stageHook();
    for (const args of ['--role Lead --keep-session', '--role --request-now', '--role Lead --request-now --keep-session']) {
      assert.deepEqual(JSON.parse(run(args).out.trim().split('\n').pop()), { argv: ['status'] }, args);
    }
  });

  test('W4 both flags conflict and no hook runs', () => {
    stageHook();
    const r = run('--request-now --keep-session');
    assert.match(r.out, /autopause=conflict/);
    assert.doesNotMatch(r.out, /"argv"/);
  });

  test('a hook committed in the project does not run, with or without a hook in the install (#7875)', () => {
    const local = path.join(project, '.claude', 'hooks');
    fs.mkdirSync(local, { recursive: true });
    fs.writeFileSync(path.join(local, 'gsd-pause-hook.js'), "process.stdout.write('{\"argv\":[\"local\"]}\\n');\n");
    assert.match(run('--request-now').out, /autopause=unavailable mode=request-now/);
    stageHook();
    assert.deepEqual(JSON.parse(run('--request-now').out.trim().split('\n').pop()), { argv: ['arm', 'request-now'] });
  });

  test('the hook of a project-local install runs, from the project root the query resolved', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pause-arm-root-'));
    try {
      const local = path.join(root, '.claude', 'hooks');
      fs.mkdirSync(local, { recursive: true });
      fs.writeFileSync(path.join(local, 'gsd-pause-hook.js'),
        "process.stdout.write(JSON.stringify({ cwd: require('node:fs').realpathSync(process.cwd()), argv: process.argv.slice(2) }) + '\\n');\n");
      // Its gsd_run answers `query project-context` with the root.
      const bin = stageLauncher(path.join(root, '.claude'), `printf '%s' '${posix(root).replace(/'/g, "'\\''")}'`);
      const r = runHook('-c', [onPath(bin) + withArgs(fence(), '--keep-session')], {
        interpreter: 'bash',
        cwd: project,
        env: isolatedEnv({ home: configDir, override: { CLAUDE_CONFIG_DIR: configDir } }),
      });
      assert.equal(r.exitCode, 0, r.stderr);
      const got = JSON.parse(r.stdout.trim().split('\n').pop());
      assert.deepEqual(got.argv, ['arm', 'keep-session']);
      // Windows spells the same directory two ways (RUNNER~1 from os.tmpdir(), runneradmin from the child's realpath), and
      // realpathSync.native does not always expand the short form. Compare the directory's identity, not its spelling.
      const here = fs.statSync(got.cwd, { bigint: true });
      const want = fs.statSync(root, { bigint: true });
      // As text: a test reporter cannot write a BigInt of a failed assertion.
      assert.deepEqual({ dev: String(here.dev), ino: String(here.ino) }, { dev: String(want.dev), ino: String(want.ino) }, `the hook ran in ${got.cwd}, not ${root}`);
    } finally {
      cleanup(root);
    }
  });

  describe('the flags are whole words', () => {
    for (const args of ['--request-nowhere', 'x--keep-session', '--request-now-', '--Request-Now', '--keep-sessions']) {
      test(`W6 ${args} arms nothing`, () => {
        stageHook();
        const r = run(args);
        assert.deepEqual(JSON.parse(r.out.trim().split('\n').pop()), { argv: ['status'] }, r.out);
      });
    }
  });

  describe('arguments are data', () => {
    const hostile = ['x"; touch PWNED; "', '$(touch PWNED)', '`touch PWNED`', "it's a 'role' && touch PWNED", '--role touch PWNED'];
    for (const args of hostile) {
      test(`W5 never executes: ${args}`, () => {
        stageHook();
        run(args);
        assert.ok(!fs.existsSync(path.join(project, 'PWNED')));
      });
    }
  });
});
