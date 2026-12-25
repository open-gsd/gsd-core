'use strict';

/**
 * #7472 (ADR-4909 D3): real installs of the golden runtimes, with every write recorded, against
 * createInstallPlan for the same context.
 */

const { before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runNode } = require('./helpers/process-seam.cjs');
const { throwIfFailed } = require('./helpers/git-fixture.cjs');
const { cleanup } = require('./helpers.cjs');
const { RUNTIME_META, BUILD_SCRIPT, runMinimalInstall } = require('./helpers/install-shared.cjs');

const ROOT = path.join(__dirname, '..');
const RECORDER = path.join(__dirname, 'helpers', 'install-write-recorder.cjs');
const CELLS = [...Object.keys(RUNTIME_META).map((runtime) => ({ runtime, scope: 'global' })), { runtime: 'claude', scope: 'local' }];

/** Writes that are not installed artifacts (40-design.md, "Must not trigger"). */
const UNPLANNED = [
  /[\\/]gsd-local-patches[\\/]/, // patch backups
  /[\\/]gsd-pristine[\\/]/, // patch backups
  /[\\/]\.gsd-(staging|rollback)[^\\/]*([\\/]|$)/, // staging and rollback
  /\.tmp-\d+(-\d+)?$/, // temp files of atomic writes
  /[\\/]gsd-install-state\.json$/, // the installer migrations journal
];

before(() => {
  throwIfFailed(runNode([BUILD_SCRIPT]),`node ${BUILD_SCRIPT}`);
});

function installRecorded(t, { runtime, scope }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `gsd-7472-${runtime}-`)));
  t.after(() => cleanup(root));
  const log = path.join(root, 'writes.json');
  runMinimalInstall({
    runtime,
    scope,
    root,
    extraArgs: ['--profile=full'],
    extraEnv: { NODE_OPTIONS: `--require=${JSON.stringify(RECORDER)}`, GSD_WRITE_RECORD: log },
  });
  const meta = RUNTIME_META[runtime];
  const configDir = scope === 'global' ? path.join(root, meta.globalSuffix) : path.join(root, meta.localDir);
  const { createInstallPlan } = require('../gsd-core/bin/lib/install-file-plan.cjs');
  const { files } = createInstallPlan({
    runtime,
    scope,
    profile: 'full',
    configDir,
    projectDir: root,
    homeDir: root,
    hooksHomeDir: path.join(root, runtime === 'kimi' ? '.kimi' : '.kimi-code'),
    packageRoot: ROOT,
  });
  const writes = JSON.parse(fs.readFileSync(log, 'utf8'))
    .filter((w) => w.path !== log && w.path.startsWith(root + path.sep))
    .filter((w) => !UNPLANNED.some((re) => re.test(w.path)));
  return { files, writes };
}

describe('#7472 a real install against its plan', () => {
  for (const cell of CELLS) {
    test(`${cell.runtime}/${cell.scope}: planned writes, existing entries, copies through applyPlannedFiles`, (t) => {
      const { files, writes } = installRecorded(t, cell);
      const planned = new Set(files.map((f) => path.resolve(f.dest)));

      const unplanned = [...new Set(writes.map((w) => w.path).filter((p) => !planned.has(p)))];
      assert.deepEqual(unplanned, [], 'written but not planned');

      const missing = files.filter((f) => f.condition === undefined && !fs.existsSync(f.dest)).map((f) => f.dest);
      assert.deepEqual(missing, [], 'planned without a condition but absent');

      const copyDests = new Set(files.filter((f) => f.mode === 'copy').map((f) => path.resolve(f.dest)));
      // The write that creates a file is the copy; a later one rewrites the installed file in place.
      const first = new Map();
      for (const w of writes) if (!first.has(w.path)) first.set(w.path, w);
      const outside = [...first.values()].filter((w) => copyDests.has(w.path) && !w.applied).map((w) => `${w.op} ${w.path}`);
      assert.deepEqual(outside, [], 'copied outside applyPlannedFiles');
    });
  }
});
