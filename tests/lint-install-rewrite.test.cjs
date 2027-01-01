// #6054 (ADR-4909 D5): the check that no installed text names a command its runtime does not register.
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const check = require('../scripts/lint-install-rewrite.cjs');
const { readGsdCommandNames } = require('../gsd-core/bin/lib/command-roster.cjs');
const { runtimes } = require('../gsd-core/bin/lib/capability-registry.cjs');
const { runNode, requireExited } = require('./helpers/process-seam.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { rewriteCommandForms } = require('../gsd-core/bin/lib/runtime-slash.cjs');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'lint-install-rewrite.cjs');
const NAMES = readGsdCommandNames();

/**
 * Run the script with a fake installer and a home and temp directory that must stay empty.
 * `preload` is the source of a module every process of the run loads first.
 */
function run(t, installerSource, { runtime = 'claude', preload, pathBefore, ci = false, killed = false } = {}) {
  const root = createTempDir('gsd-6054-check-');
  t.after(() => cleanup(root));
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  for (const dir of [home, tmp]) fs.mkdirSync(dir);
  const installer = path.join(root, 'installer.cjs');
  fs.writeFileSync(installer, installerSource);
  const override = { TMPDIR: tmp, TEMP: tmp, TMP: tmp, CI: ci ? '1' : '' };
  if (preload !== undefined) {
    const file = path.join(root, 'preload.cjs');
    fs.writeFileSync(file, preload);
    override.NODE_OPTIONS = `--require=${JSON.stringify(file)}`;
  }
  const env = isolatedEnv({ home, claudeConfigDir: path.join(home, 'claude'), override });
  if (pathBefore !== undefined) env.PATH = `${pathBefore}${path.delimiter}${env.PATH}`;
  const ran = runNode([SCRIPT, '--runtime', runtime, '--installer', installer], { env });
  const result = killed ? ran : requireExited(ran, 'lint-install-rewrite');
  assert.deepEqual(fs.readdirSync(home), [], 'the check wrote into the caller home');
  assert.deepEqual(fs.readdirSync(tmp), [], 'the check left a temporary folder behind');
  return result;
}

/** An installer that writes `files` (path below the home, or the project for a local install). */
function installerOf(globalDir, files) {
  return `
const fs = require('node:fs');
const path = require('node:path');
if (process.argv[3] === '--global') {
  const root = path.join(process.env.HOME, ${JSON.stringify(globalDir)});
  for (const [rel, text] of Object.entries(${JSON.stringify({ 'gsd-core/VERSION': '1\n', ...files })})) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
} else {
  fs.writeFileSync(path.join(process.cwd(), 'left.txt'), '');
}
`;
}

/** An installer that writes `files` below `configDir` of the home, or of the project for a local install. */
function installerInBothScopes(configDir, files) {
  return `
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(process.argv[3] === '--global' ? process.env.HOME : process.cwd(), ${JSON.stringify(configDir)});
for (const [rel, text] of Object.entries(${JSON.stringify({ 'gsd-core/VERSION': '1\n', ...files })})) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
}
`;
}

describe('#6054 the command: positive controls', () => {
  // [kind, installed path, text, found, expected], one installer run per runtime.
  const controls = {
    claude: ['.claude', [
      ['workflow', 'gsd-core/workflows/help.md', 'run /gsd:quick', '/gsd:quick', '/gsd-quick'],
      ['shell-var on claude', 'gsd-core/workflows/quick.md', 'run $gsd-quick', '$gsd-quick', '/gsd-quick'],
    ]],
    zcode: ['.zcode', [
      ['agent', 'agents/gsd-planner.md', 'name: gsd:quick', 'gsd:quick', 'gsd-quick'],
      ['command', 'commands/gsd-add-tests.md', 'Example: /gsd:add-tests 12', '/gsd:add-tests', '/gsd-add-tests'],
    ]],
    opencode: ['.config/opencode', [
      ['hook', 'hooks/gsd-workflow-guard.js', "const x = '/gsd:fast';", '/gsd:fast', '/gsd-fast'],
    ]],
    codex: ['.codex', [
      ['hyphen on codex', 'gsd-core/workflows/help.md', 'run /gsd-quick', '/gsd-quick', '$gsd-quick'],
    ]],
    pi: ['.pi/agent', [
      ['hyphen on pi', 'gsd-core/workflows/help.md', 'run `/gsd-quick`', '/gsd-quick', '/skill:gsd-quick'],
    ]],
  };

  for (const [runtime, [dir, rows]] of Object.entries(controls)) {
    test(`${runtime}: exit 1 naming runtime, scope, path, line and both forms`, (t) => {
      const files = Object.fromEntries(rows.map(([, rel, text]) => [rel, `first\r\n${text}\r\n`]));
      const result = run(t, installerOf(dir, files), { runtime });
      assert.equal(result.exitCode, 1, result.stderr);
      for (const [kind, rel, , found, expected] of rows) {
        const line = `${runtime}/global home/${dir}/${rel}:2: found ${found}, expected ${expected}`;
        assert.ok(result.stderr.split('\n').includes(line), `${kind}: no line "${line}"`);
        // The full cell: this stand-in writes the same files for a lean profile, which lists fewer.
        assert.ok(!result.stderr.includes(`${runtime}/global: written and not listed: <CONFIG_DIR>/${rel}`), `${kind}: ${rel} is not a listed file`);
      }
    });
  }
});

describe('#7854 the command: what an installed text names and the install does not hold', () => {
  test('exit 1 naming the dangling `@`-ref and the dangling file in both scopes', (t) => {
    const files = {
      'gsd-core/workflows/help.md': '@~/.claude/gsd-core/references/gone.md\nRead `gsd-core/templates/gone.md`.\n',
    };
    const result = run(t, installerInBothScopes('.claude', files));
    assert.equal(result.exitCode, 1, result.stderr);
    const lines = result.stderr.split('\n');
    for (const [root, cell] of [['home', 'claude/global'], ['project', 'claude/local']]) {
      const at = `${root}/.claude/gsd-core/workflows/help.md`;
      for (const [line, finding] of [[1, 'dangling_ref ~/.claude/gsd-core/references/gone.md'],
        [2, 'dangling_file gsd-core/templates/gone.md']]) {
        const expected = `${at}:${line}: ${finding} is not installed in ${cell}`;
        assert.ok(lines.includes(expected), `no line "${expected}" in\n${result.stderr}`);
      }
    }
  });
});

describe('#6054 scan', () => {
  test('paths, marks, unknown names and registered forms are not findings', () => {
    const text = [
      'skills/gsd-quick/SKILL.md', '~/.pi/gsd-quick.md', '.claude/commands/gsd-quick.md', '/gsd-core/bin',
      '<!-- gsd:section id="a" -->', '[gsd:dispatch phase="1"]', 'gsd:unknown', 'gsd-tools', '/gsd quick',
    ].join('\n');
    for (const runtime of ['claude', 'codex', 'pi']) assert.deepEqual(check.scanText(text, runtime, NAMES), []);
    assert.deepEqual(check.scanText('/gsd-quick', 'claude', NAMES), []);
    assert.deepEqual(check.scanText('$gsd-quick', 'codex', NAMES), []);
    assert.deepEqual(check.scanText('/skill:gsd-quick', 'pi', NAMES), []);
  });

  test('the other spellings are findings', () => {
    assert.deepEqual(check.scanText('/skill:gsd-quick /gsd-core:gsd-quick', 'claude', NAMES).map((f) => f.found),
      ['/skill:gsd-quick', '/gsd-core:gsd-quick']);
    assert.deepEqual(check.scanText('(/gsd:quick/gsd:help)', 'claude', NAMES).map((f) => f.found), ['/gsd:quick', '/gsd:help']);
  });

  // ADR-4909 D5: a command nobody registers is as wrong as a registered one in another form.
  test('a command no runtime registers is a finding, in every form and for every runtime', () => {
    const text = 'run /gsd-add-todo\n`$gsd-edit-phase 5`\n/skill:gsd-note list\nRun /gsd:set-profile.';
    for (const runtime of Object.keys(runtimes)) {
      assert.deepEqual(check.scanText(text, runtime, NAMES), ['/gsd-add-todo', '$gsd-edit-phase', '/skill:gsd-note', '/gsd:set-profile']
        .map((found, index) => ({ line: index + 1, found, expected: 'a registered command' })));
    }
  });

  test('a file name, a path and a section mark are not an unregistered command', () => {
    const text = [
      '"$X"/gsd-local-patches', '<pluginRoot>/gsd-core', '/gsd-tools.cjs', '/gsd-handoff/', ')/gsd-plan-head-before-',
      '<!-- /gsd:section -->', '`/gsd-<cmd>`', 'gsd-add-todo', '</gsd:protected>', '<config-dir>/gsd-core/bin',
    ].join('\n');
    assert.deepEqual(check.scanText(text, 'claude', NAMES), []);
  });

  test('a command no runtime registers is seen behind a tag and in a slash list', () => {
    assert.deepEqual(check.scanText('<b>/gsd-note</b> </p>/gsd-add-todo\n(/gsd-note/gsd-add-todo)', 'claude', NAMES)
      .map(({ line, found }) => [line, found]), [
      [1, '/gsd-note'], [1, '/gsd-add-todo'], [2, '/gsd-note'], [2, '/gsd-add-todo'],
    ]);
  });

  test('a path that was turned into a command is a finding', () => {
    const mangled = [
      ['codex', 'for f in "$RUN_DIR"$gsd-review-*.md; do', '"$gsd-review'],
      ['codex', 'ls ${X}$gsd-review', '}$gsd-review'],
      ['codex', 'rm $gsd-review-*.err', '$gsd-review-*'],
      ['pi', 'cat "$X"/skill:gsd-review', '"/skill:gsd-review'],
      ['codex', 'cat <run-dir>$gsd-review', '$gsd-review'],
      ['pi', 'ls skills/*/skill:gsd-review', '/skill:gsd-review'],
      ['codex', 'rm -rf skills/*$gsd-review', '$gsd-review'],
      ['codex', 'rm -rf skills/**"$gsd-review"', '$gsd-review'],
      ['pi', 'ls a*/skill:gsd-review', '/skill:gsd-review'],
      ['codex', 'cat "<run-dir>"$gsd-review', '$gsd-review'],
      ['codex', 'cat <CONFIG_DIR>$gsd-review', '$gsd-review'],
    ];
    for (const [runtime, line, found] of mangled) {
      assert.deepEqual(check.scanText(line, runtime, NAMES), [{ line: 1, found, expected: 'a path, not a command' }], line);
    }
  });

  test('a path that stayed a path and a quoted command are not findings', () => {
    const text = '"$X"/gsd-review ${X}/gsd-review "$RUN_DIR"/gsd-review-*.md';
    for (const runtime of ['claude', 'codex', 'pi']) assert.deepEqual(check.scanText(text, runtime, NAMES), []);
    assert.deepEqual(check.scanText('echo "$gsd-review" ("$gsd-review 3") **$gsd-review**', 'codex', NAMES), []);
  });

  // The converter leaves these, so an install that holds them is right in every form.
  test('a path the rewrite leaves alone is no finding', () => {
    const text = 'cat <run-dir>/gsd-review "<run-dir>"/gsd-review <CONFIG_DIR>/gsd-review\n'
      + 'rm -rf skills/*/gsd-review **/x/*/gsd-review a*/gsd-review ?/gsd-review [id]/gsd-review %APPDATA%/gsd-review dir\\/gsd-review';
    for (const runtime of ['claude', 'codex', 'pi']) assert.deepEqual(check.scanText(text, runtime, NAMES), []);
  });

  // The converter leaves a hyphen form behind a star, which may be a glob. The check says so.
  test('an unconverted name directly behind a star that opens a word is a finding', () => {
    const texts = ['rm -rf */gsd-review', 'rm -rf */gsd-review build*', '*/gsd-review*', '**/gsd-review', '**/gsd-review 3**',
      '***/gsd-review***', '*"/gsd-review"*', '"*"/gsd-review'];
    for (const runtime of ['codex', 'pi']) {
      for (const text of texts) {
        assert.deepEqual(check.scanText(text, runtime, NAMES),
          [{ line: 1, found: '/gsd-review', expected: '`/gsd:review` in the source, or a path that does not start with a star' }], text);
      }
    }
    for (const text of texts) assert.deepEqual(check.scanText(text, 'claude', NAMES), [], text);
    for (const runtime of ['codex', 'pi']) assert.deepEqual(check.scanText('/gsd-review*.{md,err}', runtime, NAMES), []);
  });

  test('the colon form converts behind any star, and one left over is a finding', () => {
    const authored = '**/gsd:review <N> with *care***\n**bold\n/gsd:review**\n*/gsd:review*.';
    for (const runtime of ['claude', 'codex', 'pi']) {
      assert.deepEqual(check.scanText(rewriteCommandForms(authored, runtime, NAMES), runtime, NAMES), []);
      assert.deepEqual(check.scanText('*/gsd:review\n**/gsd:plan-phase\nskills/*/gsd:review', runtime, NAMES)
        .map(({ line, found }) => [line, found]), [[1, '/gsd:review'], [2, '/gsd:plan-phase'], [3, '/gsd:review']]);
    }
  });

  test('a colon form left over behind a `$` is a finding', () => {
    assert.deepEqual(check.scanText('run $gsd:review', 'codex', NAMES),
      [{ line: 1, found: 'gsd:review', expected: 'gsd-review' }]);
  });

  test('a mention closed by `*.` is read, and a `$` form behind a star of a path is mangled', () => {
    assert.deepEqual(check.scanText('*/gsd-review*.', 'codex', NAMES),
      [{ line: 1, found: '/gsd-review', expected: '`/gsd:review` in the source, or a path that does not start with a star' }]);
    assert.deepEqual(check.scanText('/gsd-review*.md', 'codex', NAMES), []);
    for (const runtime of ['claude', 'pi']) {
      assert.deepEqual(check.scanText('rm -rf skills/*$gsd-review', runtime, NAMES),
        [{ line: 1, found: '$gsd-review', expected: 'a path, not a command' }]);
    }
  });

  test('a long run of stars before many names is read', () => {
    const text = `${'*'.repeat(100000)}${'/gsd-review '.repeat(5000)}`;
    // Four stars and more are a glob, so the first name is none.
    assert.equal(check.scanText(text, 'codex', NAMES).length, 4999);
  });

  test('a compiled surface that spells a literal command or leaves a token is a finding', async () => {
    const surfaces = [{ label: 'health rule X', render: () => ['Run /gsd-quick to repair', 'then {cmd:health}'] }];
    assert.deepEqual(await check.compiledFindings(surfaces, ['codex'], NAMES), [
      { runtime: 'codex', path: 'health rule X', line: 1, found: '/gsd-quick', expected: '$gsd-quick' },
      { runtime: 'codex', path: 'health rule X', line: 2, found: '{cmd:health}', expected: '$gsd-health' },
    ]);
  });
});

describe('#6054 which profiles are installed', () => {
  // The named paths are those of the global scope; the local one holds the same file in every profile.
  const meta = { configDir: '<HOME>/.x', includePrefix: { default: '' } };
  const manifestOf = (core, standard, full) => ({
    cells: { 'x/global': meta, 'x/local': meta },
    groups: [['core', core], ['standard', standard], ['full', full]].flatMap(([profile, paths]) => [
      { cells: [`x/global/${profile}`], condition: null, paths },
      { cells: [`x/local/${profile}`], condition: null, paths: ['a'] },
    ]),
  });
  const planned = (manifest) => check.planInstalls(manifest, ['x'])
    .filter((p) => p.scope === 'global').map((p) => `${p.runtime}/${p.scope}/${p.profile}`);

  test('a standard profile that holds a file full does not is installed too', () => {
    assert.deepEqual(planned(manifestOf(['a'], ['a', 's'], ['a'])), ['x/global/full', 'x/global/standard']);
  });

  test('a core profile that holds a file neither of the others does is installed too', () => {
    assert.deepEqual(planned(manifestOf(['a', 'c'], ['a'], ['a'])), ['x/global/full', 'x/global/core']);
  });

  test('profiles inside full add no install', () => {
    assert.deepEqual(planned(manifestOf(['a'], ['a', 'b'], ['a', 'b', 'f'])), ['x/global/full']);
    assert.deepEqual(planned(manifestOf(['s'], ['s'], ['a'])), ['x/global/full', 'x/global/standard']);
  });
});

describe('#6054 manifest comparison', () => {
  const listed = { required: ['a/b', 'c'], optional: ['d'] };

  test('an unlisted file and a missing listed file are both reported', () => {
    assert.deepEqual(check.compareWithManifest(['a/b', 'e'], listed), { unlisted: ['e'], missing: ['c'] });
    assert.deepEqual(check.compareWithManifest(['a/b', 'c', 'd'], listed), { unlisted: [], missing: [] });
  });
});

test('#6054 the check covers every installable runtime of the registry', () => {
  const installable = Object.keys(runtimes).filter((id) => runtimes[id].runtime.configHome.kind !== 'none').sort();
  assert.deepEqual(check.runtimeIds(), installable);
});

describe('#6054 the command', () => {
  test('an install that fails exits 2', (t) => {
    assert.equal(run(t, 'process.exit(1);\n').exitCode, 2);
  });

  test('an empty tree exits 2', (t) => {
    assert.equal(run(t, '\n').exitCode, 2);
  });

  test('a written file the manifest does not list exits 1', (t) => {
    const result = run(t, "require('node:fs').writeFileSync(require('node:path').join(process.env.HOME, 'x.md'), 'x');\n");
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /written and not listed: <HOME>\/x\.md/);
    assert.match(result.stderr, /listed and not written: /);
  });

  test('the installer finds on PATH one folder, with the programs it needs and no other', (t) => {
    const result = run(t, `
const fs = require('node:fs');
const path = require('node:path');
const dirs = process.env.PATH.split(path.delimiter);
process.stderr.write('PATH=' + dirs.length + ':' + fs.readdirSync(dirs[0]).sort().join(',') + '\\n');
process.exit(1);
`);
    assert.equal(result.exitCode, 2);
    // Windows also keeps System32, the second entry.
    const expected = process.platform === 'win32' ? /^PATH=2:node\.exe$/m : /^PATH=1:bash,node$/m;
    assert.match(result.stderr, expected);
  });

  test('under CI each install is named on stderr when it starts and when it ends', (t) => {
    const result = run(t, 'process.exit(1);\n', { ci: true });
    for (const cell of ['claude/global', 'claude/local']) {
      const lines = result.stderr.split('\n');
      assert.ok(lines.includes(`lint-install-rewrite: start ${cell}`), `no start line for ${cell}`);
      assert.ok(lines.includes(`lint-install-rewrite: end ${cell}`), `no end line for ${cell}`);
    }
  });

  test('a symbolic link in an installed tree is a finding, and skipped files are counted', (t) => {
    const installer = `${installerOf('.claude', { 'gsd-core/blob.bin': 'a\u0000/gsd:quick' })}
if (process.argv[3] === '--global' && process.platform !== 'win32') {
  fs.symlinkSync('VERSION', path.join(process.env.HOME, '.claude', 'gsd-core', 'link'));
}
`;
    const result = run(t, installer);
    assert.equal(result.exitCode, 1, result.stderr);
    const links = process.platform === 'win32' ? 0 : 1;
    assert.match(result.stderr, new RegExp(`skipped: 1 binary file\\(s\\), ${links} symbolic link\\(s\\)`));
    if (links === 1) {
      assert.match(result.stderr, /^claude\/global: symbolic link in the installed tree: <CONFIG_DIR>\/gsd-core\/link$/m);
    }
  });

  // The fake prints a line only it holds, so the findings below come from the installed file.
  test('the gsd-tools of an installed tree is the one that runs, in both scopes', (t) => {
    const lib = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib');
    // It answers with every capability and health code, so that no surface counts as silent.
    const tools = `
const path = require('node:path');
const lib = (name) => require(path.join(${JSON.stringify(lib)}, name));
const [verb, , point] = process.argv.slice(2);
const hooks = verb === 'loop' ? Object.values(lib('capability-registry.cjs').byLoopPoint[point]).flat() : [];
process.stdout.write(JSON.stringify({
  marker: 'run /gsd-quick, said the installed tools',
  rendered: hooks.map(({ capId }) => ({ capId })),
  fired: lib('health-diagnostic.cjs').RULES.map(({ code }) => ({ code })),
}));
`;
    const result = run(t, installerInBothScopes('.codex', { 'gsd-core/bin/gsd-tools.cjs': tools }), { runtime: 'codex' });
    assert.equal(result.exitCode, 1, result.stderr);
    for (const scope of ['global', 'local']) {
      for (const surface of ['capability texts', 'smart-entry menu', 'health advice']) {
        assert.match(result.stderr, new RegExp(`^codex/${scope} ${surface}:\\d+: found /gsd-quick, expected \\$gsd-quick$`, 'm'));
      }
    }
  });

  test('#6053: a read of a stamped setting that the installer does not recognize is a finding', (t) => {
    const read = (args, after = ' || exit') => `X=$(gsd_run query config-get ${args})${after}`;
    const ws = '${GSD_WS:+--ws=${GSD_WS##* }}';
    const good = 'runtime --default claude --raw';
    const text = [
      read(`runtime --default claude --raw ${ws}`),
      read('workflow.use_worktrees --default true --raw'),
      // No --default: the read shows the stored value.
      read(`workflow.use_worktrees --raw ${ws}`),
      'Run `gsd_run query config-get workflow.use_worktrees`.',
      read('runtime --raw --default claude'),
      read('workflow.use_worktrees --raw --default true --ws a'),
      // A continued line: the installer matches one line, so it does not rewrite this one.
      'X=$(gsd_run query config-get \\',
      '  runtime --default claude --raw) || exit',
      read('"runtime" --default claude --raw'),
      read('--raw runtime'),
      // Each read by itself: a recognized one does not cover the next.
      `${read(good)}; ${read('runtime --raw')}`,
      read('workflow.use_worktrees --raw || echo true'),
      // A redirect or a fallback after the read is not the form the installer rewrites.
      read(`${good} 2>/dev/null || echo claude`, ''),
      read('workflow.use_worktrees --default true --raw 2>/dev/null'),
      // No key: with two ways to read each pair, the check would never end.
      read(`${'--a ${GSD_WS}} '.repeat(60)}x`),
      read('--raw ${GSD_WS} runtime'),
      // An empty default: the read shows the stored value or nothing.
      read(`workflow.use_worktrees --default "" --raw ${ws}`),
    ].join('\n');
    const result = run(t, installerInBothScopes('.claude', { 'gsd-core/workflows/x.md': text }));
    assert.equal(result.exitCode, 1, result.stderr);
    for (const scope of ['global', 'local']) {
      const lines = [...result.stderr.matchAll(new RegExp(`^claude/${scope} .*/x\\.md:(\\d+): unrecognized_setting_read`, 'gm'))];
      assert.deepEqual(lines.map((m) => m[1]), ['5', '6', '7', '9', '10', '11', '12', '13', '14', '16'], result.stderr);
    }
  });

  test('an installed tree without gsd-tools is a finding', (t) => {
    const result = run(t, installerOf('.claude', {}));
    assert.equal(result.exitCode, 1, result.stderr);
    assert.match(result.stderr, /^claude\/global: no gsd-core\/bin\/gsd-tools\.cjs in the installed tree$/m);
  });

  test('an installed gsd-tools that fails is reported for every cell, with the other findings', (t) => {
    const files = { 'gsd-core/bin/gsd-tools.cjs': 'process.exit(1);\n', 'gsd-core/workflows/x.md': 'run /gsd:quick\n' };
    const result = run(t, installerInBothScopes('.claude', files));
    assert.equal(result.exitCode, 2, result.stderr);
    for (const scope of ['global', 'local']) {
      assert.match(result.stderr, new RegExp(`^claude/${scope}: lint-install-rewrite: gsd-tools .* failed for claude`, 'm'));
      assert.match(result.stderr, new RegExp(`^claude/${scope} .*/x\\.md:1: found /gsd:quick, expected /gsd-quick$`, 'm'));
    }
  });

  // POSIX only: mode bits do not hide a folder on Windows, and root reads every folder.
  test('a PATH folder that cannot be read is passed over',
    { skip: process.platform === 'win32' || process.getuid() === 0 }, (t) => {
      const locked = createTempDir('gsd-6054-locked-');
      fs.chmodSync(locked, 0o000);
      t.after(() => {
        fs.chmodSync(locked, 0o700);
        cleanup(locked);
      });
      const result = run(t, 'process.exit(1);\n', { pathBefore: locked });
      assert.equal(result.exitCode, 2, result.stderr);
      assert.match(result.stderr, /claude\/global: the install failed/);
    });

  test('the advertised next command is read', (t) => {
    const preload = `
require(${JSON.stringify(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'runtime-artifact-layout.cjs'))}).resolveAdvertisedNewProject =
  () => ({ kind: 'command', command: '/gsd-new-project' });
`;
    const result = run(t, installerOf('.codex', {}), { runtime: 'codex', preload });
    assert.equal(result.exitCode, 1, result.stderr);
    assert.match(result.stderr, /^codex advertised next command:1: found \/gsd-new-project, expected \$gsd-new-project$/m);
    assert.match(result.stderr, /lint-install-rewrite: took \d+ s\s*$/);
  });

  test('a re-staging that fails is reported with the findings of its cell', (t) => {
    const stubs = {
      'runtime-artifact-layout.cjs': 'module.exports = { resolveRuntimeArtifactLayout() {}, findInstallSourceRoot() {} };',
      'install-profiles.cjs': 'module.exports = { loadSkillsManifest() {} };',
      'clusters.cjs': 'module.exports = {};',
      'capability-registry.cjs': 'module.exports = {};',
      'surface.cjs': 'exports.applySurface = () => { throw new Error("no surface"); };',
    };
    const files = Object.fromEntries(Object.entries(stubs).map(([name, text]) => [`gsd-core/bin/lib/${name}`, text]));
    const result = run(t, installerOf('.claude', {
      ...files, 'gsd-core/commands/gsd/quick.md': 'x', 'gsd-core/workflows/x.md': 'run /gsd:quick\n',
    }));
    assert.equal(result.exitCode, 2, result.stderr);
    assert.match(result.stderr, /^claude\/global: re-staging from the corpus failed$/m);
    assert.match(result.stderr, /^claude\/global .*\/x\.md:1: found \/gsd:quick, expected \/gsd-quick$/m);
  });

  test('what re-staging from the corpus writes is scanned, links included', (t) => {
    const win32 = process.platform === 'win32';
    const stubs = {
      'runtime-artifact-layout.cjs': 'module.exports = { resolveRuntimeArtifactLayout() {}, findInstallSourceRoot() {} };',
      'install-profiles.cjs': 'module.exports = { loadSkillsManifest() {} };',
      'clusters.cjs': 'module.exports = {};',
      'capability-registry.cjs': 'module.exports = {};',
      'surface.cjs': `
const fs = require('node:fs');
const path = require('node:path');
exports.applySurface = (configDir) => {
  fs.writeFileSync(path.join(configDir, 'restaged.md'), 'run /gsd:quick');
  if (process.platform !== 'win32') fs.symlinkSync('restaged.md', path.join(configDir, 'restaged-link'));
};
`,
    };
    const files = Object.fromEntries(Object.entries(stubs).map(([name, text]) => [`gsd-core/bin/lib/${name}`, text]));
    const result = run(t, installerOf('.claude', { ...files, 'gsd-core/commands/gsd/quick.md': 'x' }));
    assert.equal(result.exitCode, 1, result.stderr);
    const lines = result.stderr.split('\n');
    assert.ok(lines.includes('claude/global home/.claude/restaged.md:1: found /gsd:quick, expected /gsd-quick (after re-staging from the corpus)'), result.stderr);
    if (!win32) assert.ok(lines.includes('claude/global: symbolic link in the installed tree: <CONFIG_DIR>/restaged-link'), result.stderr);
  });

  // POSIX only: Windows has no signal a process can answer.
  for (const signal of ['SIGINT', 'SIGTERM']) {
    test(`${signal} ends the installs and removes the temporary folders`, { skip: process.platform === 'win32' }, (t) => {
      // The fake asks its parent, the check, to end, and stays until that has happened.
      const result = run(t, `
const parent = process.ppid;
if (process.argv[3] === '--global') process.kill(parent, '${signal}');
setInterval(() => { if (process.ppid !== parent) process.exit(); }, 50);
`, { killed: true });
      assert.equal(result.signal, signal, result.stderr);
    });
  }

  test('a command named like a mark is refused', () => {
    assert.deepEqual(check.reservedNames(NAMES), []);
    assert.deepEqual(check.reservedNames([...NAMES, 'section', 'dispatch', 'quick-cell']), ['section', 'dispatch', 'quick-cell']);
  });

  test('a machine that reports no processor still installs every cell', (t) => {
    const result = run(t, 'process.exit(1);\n', { preload: "require('node:os').cpus = () => [];\n" });
    assert.equal(result.exitCode, 2, result.stderr || result.stdout);
    assert.match(result.stderr, /claude\/global: the install failed/);
    assert.match(result.stderr, /claude\/local: the install failed/);
  });
});
