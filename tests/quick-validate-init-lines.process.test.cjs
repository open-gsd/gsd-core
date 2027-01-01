'use strict';

/**
 * #7297: `/gsd-quick` and `/gsd-quick-batch` pass `--skip-validate` and a resume to init in the shell
 * lines of their workflows. These cases need a real process because bash runs those lines. What init
 * makes of the flags runs in-process in tests/section-manifest-init-facts.test.cjs.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { cleanup, createTempProject } = require('./helpers.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { span } = require('./helpers/doc-bash-span.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { runHook, requireExited } = require('./helpers/process-seam.cjs');

const GSD_TOOLS = path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs');

describe('#7297: bash runs the init lines of the quick workflows with the key on', { skip: skipUnless('bash', 'node') }, () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject('quick-validate-init-lines-');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), JSON.stringify({ workflow: { quick_validate: true } }));
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  /** Run the init lines of `workflow`, from the line `from`, with the real CLI; return init's `modes`. */
  function runInitLines(workflow, from, vars) {
    const script = [
      'gsd_run() { node "$TOOLS_UNDER_TEST" "$@"; }',
      ...span(workflow, from, 'INIT=$(gsd_run query init.'),
      '[ $? -eq 0 ] || exit 1',
      'case "$INIT" in @file:*) INIT=$(cat "${INIT#@file:}");; esac',
      'printf "%s" "$INIT"',
    ].join('\n');
    const r = requireExited(runHook('-c', [script], {
      interpreter: 'bash',
      cwd: tmpDir,
      env: { ...isolatedEnv({ home: tmpDir }), ...vars, TOOLS_UNDER_TEST: GSD_TOOLS },
    }), `init lines of ${workflow}`);
    assert.equal(r.exitCode, 0, r.stderr);
    return JSON.parse(r.stdout).modes;
  }

  test('quick.md: a new task validates, --skip-validate and a resume do not', () => {
    const modes = (args) => runInitLines('gsd-core/workflows/quick.md', 'DISCUSS_PARAM=""', { GSD_ARGS: args, DESCRIPTION: 'fix the login' });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'quick', '260101-abc-fix-login'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'workstreams', 'alpha'), { recursive: true });
    assert.deepEqual(modes('fix the login'), ['validate']);
    assert.deepEqual(modes('--skip-validate fix the login'), []);
    assert.deepEqual(modes('--research --skip-validate fix the login'), ['research']);
    assert.deepEqual(modes('--ws alpha --skip-validate fix the login'), []);
    assert.deepEqual(modes('--ws=alpha --skip-validate fix the login'), []);
    assert.deepEqual(modes('resume fix-login'), []);
  });

  test('quick.md: a task text that names --skip-validate still validates', () => {
    const modes = (flags, text) => runInitLines('gsd-core/workflows/quick.md', 'DISCUSS_PARAM=""', { GSD_ARGS: `${flags}${text}`, DESCRIPTION: text });
    assert.deepEqual(modes('', 'document the --skip-validate flag'), ['validate']);
    assert.deepEqual(modes('--research ', 'document the --skip-validate flag'), ['research', 'validate']);
    assert.deepEqual(modes('', 'fix the login --skip-validate'), ['validate']);
    assert.deepEqual(modes('', '--dry-run and --skip-validate must not go together'), ['validate']);
  });

  test('quick-batch.md: a new batch validates, --skip-validate and a resume do not', () => {
    const modes = (vars) => runInitLines('gsd-core/workflows/quick-batch.md', 'VALIDATE_PARAM=""',
      { GSD_ARGS: '', VALIDATE_MODE: 'false', SKIP_VALIDATE: 'false', RESEARCH_MODE: 'false', RESUME_BATCH_ID: '', ...vars });
    assert.deepEqual(modes({}), ['validate']);
    assert.deepEqual(modes({ SKIP_VALIDATE: 'true' }), []);
    assert.deepEqual(modes({ RESUME_BATCH_ID: '260101-abc' }), []);
  });
});
