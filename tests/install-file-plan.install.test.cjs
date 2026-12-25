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
// Every runtime globally, the local layouts that differ (flat commands, rules, repository-root
// file, hook bus), and a partial profile for one runtime of each install family.
const CELLS = [
  ...Object.keys(RUNTIME_META).map((runtime) => ({ runtime, scope: 'global' })),
  { runtime: 'claude', scope: 'local' },
  { runtime: 'copilot', scope: 'local' },
  { runtime: 'windsurf', scope: 'local' },
  { runtime: 'cline', scope: 'local' },
  { runtime: 'claude', scope: 'global', profile: 'core' },
  { runtime: 'opencode', scope: 'global', profile: 'standard' },
];

/** Writes that are not installed artifacts (40-design.md, "Must not trigger"). */
const UNPLANNED = [
  /[\\/]gsd-local-patches[\\/]/, // patch backups
  /[\\/]gsd-pristine[\\/]/, // patch backups
  /[\\/]\.gsd-(staging|rollback)[^\\/]*([\\/]|$)/, // staging and rollback
  /\.tmp[-.]\d+([-.][0-9a-f]+)?$/, // temp files of atomic writes
  /[\\/]gsd-install-state\.json$/, // the installer migrations journal
  /[\\/]gsd-install-migration\.lock$/, // and its lock, removed before the install ends
];

before(() => {
  throwIfFailed(runNode([BUILD_SCRIPT]),`node ${BUILD_SCRIPT}`);
});

function installRecorded(t, { runtime, scope, profile = 'full' }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `gsd-7472-${runtime}-`)));
  t.after(() => cleanup(root));
  const log = path.join(root, 'writes.json');
  const { configDir } = runMinimalInstall({
    runtime,
    scope,
    root,
    extraArgs: [`--profile=${profile}`],
    extraEnv: { NODE_OPTIONS: `--require=${JSON.stringify(RECORDER)}`, GSD_WRITE_RECORD: log },
  });
  const { createInstallPlan } = require('../gsd-core/bin/lib/install-file-plan.cjs');
  const { files, cleanupDirs } = createInstallPlan({
    runtime,
    scope,
    profile,
    configDir,
    projectDir: root,
    homeDir: root,
    hooksHomeDir: path.join(root, runtime === 'kimi' ? '.kimi' : '.kimi-code'),
    packageRoot: ROOT,
  });
  t.after(() => cleanupDirs.forEach((dir) => cleanup(dir)));
  const writes = JSON.parse(fs.readFileSync(log, 'utf8'))
    .filter((w) => w.path !== log && w.path.startsWith(root + path.sep))
    .filter((w) => !UNPLANNED.some((re) => re.test(w.path)));
  return { configDir, files, writes };
}

describe('#7472 a real install against its plan', () => {
  for (const cell of CELLS) {
    test(`${cell.runtime}/${cell.scope}/${cell.profile ?? 'full'}: planned writes, existing entries, copies through applyPlannedFiles`, (t) => {
      const { configDir, files, writes } = installRecorded(t, cell);
      // A recorder that sees nothing must fail here, not pass the checks below.
      assert.ok(writes.some((w) => w.path === path.join(configDir, 'gsd-core', 'VERSION')), 'VERSION write not recorded');
      assert.ok(writes.some((w) => w.applied), 'no write through applyPlannedFiles recorded');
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
