'use strict';

/**
 * #7517: every writer of a config.json takes the lock of the folder that file is in, so one writer does not drop
 * what another saves. The loader's legacy-key write-back runs on a plain read, so it tries once and never waits.
 */

const { test, describe, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup, runGsdTools } = require('./helpers.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
const planningWorkspace = require('../gsd-core/bin/lib/planning-workspace.cjs');
const { loadConfig } = require('../gsd-core/bin/lib/config-loader.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');

const { withPlanningLock, withConfigFileLock, tryWithConfigFileLock } = planningWorkspace;

/** A project whose config.json holds `text`, or has no config.json when it is null. */
function project(t, text) {
  const dir = createTempDir('gsd-7517-lock-');
  t.after(() => cleanup(dir));
  const planning = path.join(dir, '.planning');
  fs.mkdirSync(planning);
  const configPath = path.join(planning, 'config.json');
  if (text !== null) fs.writeFileSync(configPath, text);
  return { dir, planning, configPath, lockPath: path.join(planning, '.lock') };
}

/** A clock that records sleeps, so a wait shows without taking real time. */
function recordingClock() {
  let now = 0;
  const sleeps = [];
  return { sleeps, now: () => now, sleep(ms) { sleeps.push(ms); now += ms + 11000; } };
}

describe('config.json file lock (#7517)', () => {
  test('withConfigFileLock holds the lock of the file\'s folder and releases it', (t) => {
    const { configPath, lockPath } = project(t, '{}\n');

    const held = withConfigFileLock(configPath, () => fs.existsSync(lockPath));

    assert.equal(held, true);
    assert.equal(fs.existsSync(lockPath), false);
  });

  test('withConfigFileLock runs without waiting when this process already holds that lock', (t) => {
    const { dir, configPath, lockPath } = project(t, '{}\n');
    const clock = recordingClock();

    const stillHeld = withPlanningLock(stubProjectContext(dir), () => {
      withConfigFileLock(configPath, () => {}, clock);
      return fs.existsSync(lockPath);
    });

    assert.deepEqual(clock.sleeps, []);
    assert.equal(stillHeld, true, 'the inner call does not release the outer lock');
  });

  test('tryWithConfigFileLock runs under a free lock and releases it', (t) => {
    const { configPath, lockPath } = project(t, '{}\n');
    let held = false;

    assert.equal(tryWithConfigFileLock(configPath, () => { held = fs.existsSync(lockPath); }), true);

    assert.equal(held, true);
    assert.equal(fs.existsSync(lockPath), false);
  });

  test('tryWithConfigFileLock skips a lock that is there, and leaves it', (t) => {
    const { configPath, lockPath } = project(t, '{}\n');
    fs.writeFileSync(lockPath, 'another holder');

    assert.equal(tryWithConfigFileLock(configPath, () => assert.fail('ran')), false);

    assert.equal(fs.readFileSync(lockPath, 'utf8'), 'another holder');
  });

  test('tryWithConfigFileLock skips a lock this process holds', (t) => {
    const { dir, configPath } = project(t, '{}\n');

    const ran = withPlanningLock(stubProjectContext(dir), () => tryWithConfigFileLock(configPath, () => assert.fail('ran')));

    assert.equal(ran, false);
  });

  test('tryWithConfigFileLock makes no folder', (t) => {
    const dir = createTempDir('gsd-7517-lock-nodir-');
    t.after(() => cleanup(dir));

    assert.equal(tryWithConfigFileLock(path.join(dir, '.planning', 'config.json'), () => assert.fail('ran')), false);

    assert.deepEqual(fs.readdirSync(dir), []);
  });
});

describe('the loader\'s legacy-key write-back (#7517)', () => {
  const LEGACY = '{"branching_strategy":"phase"}\n';

  test('writes the migrated keys when the lock is free', (t) => {
    const { dir, configPath, lockPath } = project(t, LEGACY);

    loadConfig(resolveProjectContext(dir));

    assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), { git: { branching_strategy: 'phase' } });
    assert.equal(fs.existsSync(lockPath), false);
  });

  test('changes nothing while another holds the lock, and the read is the same', (t) => {
    const { dir, configPath, lockPath } = project(t, LEGACY);
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid }));

    const config = loadConfig(resolveProjectContext(dir));

    assert.equal(config.branching_strategy, 'phase');
    assert.equal(fs.readFileSync(configPath, 'utf8'), LEGACY);
  });

  test('leaves a file another writer changed after it was read', (t) => {
    const { dir, configPath } = project(t, LEGACY);
    const saved = '{"branching_strategy":"phase","saved_by_other_process":true}\n';
    const realWrite = fs.writeFileSync;
    // The other writer's save lands as the loader makes its lock file.
    const writeMock = mock.method(fs, 'writeFileSync', function (file, data, ...rest) {
      if (path.basename(String(file)) === '.lock') realWrite.call(this, configPath, saved);
      return realWrite.call(this, file, data, ...rest);
    });
    t.after(() => writeMock.mock.restore());

    loadConfig(resolveProjectContext(dir));
    writeMock.mock.restore();

    assert.equal(fs.readFileSync(configPath, 'utf8'), saved);
  });
});

// A leftover lock with no live holder is taken over and then released, so it is gone only if the writer took it.
describe('every config.json writer takes the lock (#7517)', () => {
  for (const [name, args, text] of [
    ['config-set', ['config-set', 'workflow.research', 'false'], '{}\n'],
    ['migrate-config', ['migrate-config'], '{"branching_strategy":"phase"}\n'],
    ['config-new-project', ['config-new-project'], null],
    ['config-ensure-section', ['config-ensure-section'], null],
    ['from-gsd2 --force', ['from-gsd2', '--force'], '{}\n'],
  ]) {
    test(name, (t) => {
      const { dir, lockPath } = project(t, text);
      fs.mkdirSync(path.join(dir, '.gsd'));
      fs.writeFileSync(lockPath, 'leftover');

      const result = runGsdTools(args, dir, { HOME: dir, USERPROFILE: dir });

      assert.equal(result.success, true, result.error);
      assert.equal(fs.existsSync(lockPath), false);
    });
  }
});
