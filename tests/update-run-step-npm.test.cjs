'use strict';

/**
 * The run_update step of gsd-core/workflows/update.md installs GSD without the npm configuration of the project
 * (#7875): npm starts in a new folder outside the project, and the installer of that folder runs with the project
 * as its current folder. The blocks of the step run under bash with a stub npm and a stub npx first on PATH.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { cleanup } = require('./helpers.cjs');
const { have } = require('./helpers/bash-probe.cjs');
const { runHook, requireExited } = require('./helpers/process-seam.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

// The stubs are POSIX shell scripts.
const skip = process.platform === 'win32' ? 'the npm stub is a POSIX shell script' : (!have('bash') && 'no bash');

// The bash blocks of the step, up to the line that reports the result of the install.
function installBlocks() {
  const text = fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'workflows', 'update.md'), 'utf8');
  const lines = splitLines(text);
  const from = lines.indexOf('<step name="run_update">');
  const to = lines.findIndex((line, i) => i > from && line.startsWith('Capture output.'));
  assert.ok(from !== -1 && to > from, 'run_update and its report line must exist');
  const step = lines.slice(from, to);
  return scanFencedBlocks(step)
    .filter((block) => (block.infoString || '').trim() === 'bash')
    .flatMap((block) => step.slice(block.openLineIdx + 1, block.closeLineIdx))
    .join('\n');
}

// npm records its current folder, its arguments, the package.json of the folder and the bytes on its stdin, then
// lays down a package whose installer records its own current folder and arguments.
const NPM_STUB = `#!/bin/sh
{
  printf 'npm-cwd=%s\\n' "$(pwd -P)"
  printf 'npm-args=%s\\n' "$*"
  printf 'npm-package-json=%s\\n' "$(cat package.json)"
  printf 'npm-stdin-bytes=%s\\n' "$(wc -c | tr -d ' ')"
} >> "$STUB_LOG"
[ "$NPM_RC" = 0 ] || exit "$NPM_RC"
mkdir -p node_modules/@opengsd/gsd-core/bin
cat > node_modules/@opengsd/gsd-core/bin/install.js <<'EOF'
const fs = require('node:fs');
fs.appendFileSync(process.env.STUB_LOG, 'installer-cwd=' + fs.realpathSync(process.cwd()) + '\\ninstaller-args=' + process.argv.slice(2).join(' ') + '\\n');
process.exit(Number(process.env.INSTALLER_RC));
EOF
`;

const NPX_STUB = `#!/bin/sh
printf 'npx-cwd=%s\\n' "$(pwd -P)" >> "$STUB_LOG"
`;

function runStep(t, { scope = 'GLOBAL', tag = 'latest', npmRc = 0, installerRc = 0 } = {}) {
  const box = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-update-step-')));
  t.after(() => cleanup(box));
  const [bin, project] = ['bin', 'project'].map((name) => {
    const dir = path.join(box, name);
    fs.mkdirSync(dir);
    return dir;
  });
  fs.writeFileSync(path.join(bin, 'npm'), NPM_STUB, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'npx'), NPX_STUB, { mode: 0o755 });
  const log = path.join(box, 'log');
  fs.writeFileSync(log, '');
  const result = requireExited(
    runHook('-c', [installBlocks()], {
      interpreter: 'bash',
      cwd: project,
      input: 'text on the stdin of the step\n',
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        STUB_LOG: log,
        NPM_RC: String(npmRc),
        INSTALLER_RC: String(installerRc),
        TARGET_RUNTIME: 'claude',
        INSTALL_SCOPE: scope,
        TAG: tag,
      },
    }),
    'run_update',
  );
  const seen = {};
  for (const line of splitLines(fs.readFileSync(log, 'utf8'))) {
    const at = line.indexOf('=');
    if (at !== -1) seen[line.slice(0, at)] = line.slice(at + 1);
  }
  // `mktemp -d` does not use TMPDIR on macOS, so the folder of npm itself is examined.
  const left = seen['npm-cwd'] !== undefined && fs.existsSync(seen['npm-cwd']);
  return { status: result.exitCode, seen, project, left };
}

for (const [scope, flag, tag] of [['GLOBAL', '--global', 'latest'], ['LOCAL', '--local', 'next']]) {
  test(`run_update installs a ${scope} install with npm outside the project`, { skip }, (t) => {
    const { status, seen, project, left } = runStep(t, { scope, tag });
    assert.equal(status, 0);
    assert.equal(seen['npx-cwd'], undefined, 'npx must not run');
    assert.equal(seen['npm-args'], `install --workspaces=false --ignore-scripts --no-audit --no-fund @opengsd/gsd-core@${tag}`);
    assert.ok(path.relative(project, seen['npm-cwd']).startsWith('..'), `npm ran in ${seen['npm-cwd']}`);
    assert.equal(seen['npm-package-json'], '{}');
    assert.equal(seen['npm-stdin-bytes'], '0');
    assert.equal(seen['installer-cwd'], project);
    assert.equal(seen['installer-args'], `--claude ${flag}`);
    assert.equal(left, false, 'the folder is removed');
  });
}

test('run_update keeps the status of a failed npm, runs no installer and removes the folder', { skip }, (t) => {
  const { status, seen, left } = runStep(t, { npmRc: 7 });
  assert.equal(status, 7);
  assert.equal(seen['installer-args'], undefined);
  assert.equal(left, false);
});

test('run_update keeps the status of a failed installer and removes the folder', { skip }, (t) => {
  const { status, seen, left } = runStep(t, { installerRc: 9 });
  assert.equal(status, 9);
  assert.equal(seen['installer-args'], '--claude --global');
  assert.equal(left, false);
});

test('run_update starts nothing for an unknown install type', { skip }, (t) => {
  const { status, seen } = runStep(t, { scope: 'UNKNOWN' });
  assert.notEqual(status, 0);
  assert.deepEqual(seen, {});
});
