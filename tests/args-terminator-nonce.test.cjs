'use strict';

/**
 * #5637: the heredoc that captures the typed text ends at a fixed `GSD_ARGS_END` line. The harness
 * splices the typed text in before the shell parses it, so typed text containing that line closes
 * the heredoc early and the lines after it run as shell. Every install now stamps its own random
 * terminator into the workflows it writes; text that does not know the nonce cannot close the heredoc.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('fast-check');

const { createTempDir, cleanup } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { runMinimalInstall, RUNTIME_META, foldInstallNonce } = require('./helpers/install-shared.cjs');
const { runNode, runHook, OUTCOME, assertSeamExit } = require('./helpers/process-seam.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { shellFences } = require('../scripts/lib/shipped-markdown.cjs');
const {
  ARGS_TERMINATOR,
  ARGS_TERMINATORS,
  ARGS_NONCE_RE,
  generateArgsNonce,
  stampArgsTerminator,
  stampInstalledContent,
  readInstalledNonce,
} = require('../gsd-core/bin/lib/args-terminator.cjs');

const REPO = path.join(__dirname, '..');
const TOKENS = ARGS_TERMINATORS.join('|');
const RUNTIME_NAMES = Object.keys(RUNTIME_META);
const NONCE = '0123456789abcdef0123456789abcdef';
const CAPTURE = [
  "IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true",
  '$ARGUMENTS',
  'GSD_ARGS_END',
  "GSD_ARGS=${GSD_ARGS%$'\\n'}",
];
const FENCE = ['```bash', ...CAPTURE, 'printf "%s" "$GSD_ARGS"', '```'].join('\n');

/** Run `shell` with `argv` (e.g. ['-c', script]). runHook places its target first in argv, so argv[0] is passed as the target. */
function runShell(shell, argv, opts = {}) {
  return runHook(argv[0], argv.slice(1), { interpreter: shell, ...opts });
}

// Availability probe: a missing shell (SPAWN_FAILED) means "unavailable", not a failure.
const SHELLS = ['bash', 'zsh'].filter((sh) => {
  const probe = runShell(sh, ['--version']);
  return probe.outcome === OUTCOME.EXITED && probe.exitCode === 0;
});

/** The shell lines of the first fence in `text`. */
function fenceBody(text) {
  const lines = text.split('\n');
  const start = lines.indexOf('```bash');
  const end = lines.indexOf('```', start + 1);
  return lines.slice(start + 1, end);
}

/** Run the capture fence in `shell` with `typed` spliced in as the harness does; report the canary and stdout. */
function runStamped(shell, fenceText, typed) {
  const dir = createTempDir('gsd-5637-');
  try {
    const script = fenceBody(fenceText).map((l) => (l === '$ARGUMENTS' ? typed : l)).join('\n');
    const args = shell === 'bash' ? ['--noprofile', '--norc', '-c', script] : ['-f', '-c', script];
    const r = runShell(shell, args, { cwd: dir });
    assert.strictEqual(r.outcome, OUTCOME.EXITED, r.summary);
    const stdout = String(r.stdout || '');
    return { stdout, canary: fs.existsSync(path.join(dir, 'CANARY')) };
  } finally {
    cleanup(dir);
  }
}

describe('#5637 the terminator stamp', () => {
  test('exports the canonical token and a 32-hex nonce shape', () => {
    assert.equal(ARGS_TERMINATOR, 'GSD_ARGS_END');
    assert.ok(ARGS_NONCE_RE.test(NONCE));
    assert.equal(ARGS_NONCE_RE.test(NONCE.slice(1)), false, 'limit-1');
    assert.equal(ARGS_NONCE_RE.test(`${NONCE}0`), false, 'limit+1');
    assert.equal(ARGS_NONCE_RE.test(NONCE.toUpperCase()), false);
  });

  test('stamps the opener tag and the closing line, and nothing else', () => {
    const out = stampArgsTerminator(FENCE, NONCE);
    const body = fenceBody(out);
    assert.equal(body[0], `IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END_${NONCE}' || true`);
    assert.equal(body[1], '$ARGUMENTS');
    assert.equal(body[2], `GSD_ARGS_END_${NONCE}`);
    assert.equal(body[3], CAPTURE[3]);
  });

  // #7888: quick-batch gives its text to `run start`, so it has no terminator of its own.
  test('the stamped terminators are those of the capture block and of graphify query', () => {
    assert.deepEqual(ARGS_TERMINATORS, ['GSD_ARGS_END', 'GSD_TERM_END']);
  });

  test('a process that is not an installer leaves content canonical', () => {
    assert.equal(stampInstalledContent(FENCE), FENCE);
  });

  test('leaves prose that names the token mid-line alone', () => {
    const prose = 'The capture ends at `GSD_ARGS_END` on its own line.\n';
    assert.equal(stampArgsTerminator(prose, NONCE), prose);
  });

  test('handles CRLF line endings', () => {
    const out = stampArgsTerminator(FENCE.replace(/\n/g, '\r\n'), NONCE);
    assert.ok(out.includes(`\nGSD_ARGS_END_${NONCE}\r\n`));
    assert.equal(/\nGSD_ARGS_END\r?\n/.test(out), false);
  });

  test('is a no-op on text with no capture block, and does not restamp a stamped block', () => {
    assert.equal(stampArgsTerminator('# nothing here\n', NONCE), '# nothing here\n');
    const once = stampArgsTerminator(FENCE, NONCE);
    assert.equal(stampArgsTerminator(once, 'f'.repeat(32)), once);
  });

  test('refuses a nonce that is not 32 lowercase hex characters', () => {
    for (const bad of ['', 'abc', NONCE.slice(1), `${NONCE}0`, NONCE.toUpperCase(), 'g'.repeat(32), `${NONCE.slice(1)}\n`]) {
      assert.throws(() => stampArgsTerminator(FENCE, bad), /nonce/i, JSON.stringify(bad));
    }
  });

  test('generateArgsNonce returns a fresh valid nonce each call', () => {
    const seen = new Set();
    for (let i = 0; i < 20; i++) {
      const n = generateArgsNonce();
      assert.ok(ARGS_NONCE_RE.test(n), n);
      seen.add(n);
    }
    assert.equal(seen.size, 20);
  });

  test('the nonce is 16 random bytes from the injected source', () => {
    const asked = [];
    const nonce = generateArgsNonce((size) => {
      asked.push(size);
      return Buffer.alloc(size, 0xab);
    });
    assert.deepEqual(asked, [16]);
    assert.equal(nonce, 'ab'.repeat(16));
  });

  test('property: only exact terminator lines and quoted openers change, whatever surrounds them', () => {
    const line = fc.oneof(
      fc.constantFrom(
        'GSD_ARGS_END', 'GSD_QUICK_BATCH_ARGS_END', 'GSD_TERM_END',
        "cmd <<'GSD_ARGS_END' || true", "cmd <<'GSD_QUICK_BATCH_ARGS_END'", "cmd <<'GSD_TERM_END' || true",
        ' GSD_ARGS_END', 'GSD_ARGS_END ', '\tGSD_ARGS_END', 'GSD_ARGS_END_ffffffffffffffffffffffffffffffff',
        'the `GSD_ARGS_END` line ends it', 'NOT_GSD_ARGS_END', 'GSD_ARGS_ENDX', "<<-'GSD_ARGS_END'", '<<GSD_ARGS_END',
      ),
      fc.string({ maxLength: 20 }).filter((s) => !s.includes('\n') && !s.includes('\r')),
    );
    const eol = fc.constantFrom('\n', '\r\n');
    fc.assert(
      fc.property(fc.array(fc.tuple(line, eol), { maxLength: 12 }), fc.stringMatching(/^[0-9a-f]{32}$/), (rows, nonce) => {
        const text = rows.map(([l, e]) => l + e).join('');
        const out = stampArgsTerminator(text, nonce);
        const outRows = out.split(/(?<=\n)/);
        const inRows = text.split(/(?<=\n)/);
        assert.equal(outRows.length, inRows.length);
        inRows.forEach((row, i) => {
          const body = row.replace(/\r?\n$/, '');
          const tail = row.slice(body.length);
          const isCloser = ARGS_TERMINATORS.includes(body);
          const expected = isCloser
            ? `${body}_${nonce}${tail}`
            : row.replace(new RegExp(`<<'(${TOKENS})'`, 'g'), (_m, t) => `<<'${t}_${nonce}'`);
          assert.equal(outRows[i], expected, JSON.stringify(row));
        });
      }),
      { numRuns: 100 },
    );
  });

  test('the shipped sources open these heredocs only in the one quoted form the stamp recognizes', () => {
    const roots = [path.join(REPO, 'gsd-core', 'workflows'), path.join(REPO, 'commands', 'gsd')];
    const files = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.name.endsWith('.md')) files.push(full);
      }
    };
    roots.forEach(walk);
    let seen = 0;
    for (const file of files) {
      splitLines(fs.readFileSync(file, 'utf8')).forEach((l, i) => {
        const m = new RegExp(`<<[-~]?\\s*["']?(${TOKENS})\\b`).exec(l);
        if (!m) return;
        seen++;
        assert.ok(l.includes(`<<'${m[1]}'`), `${path.relative(REPO, file)}:${i + 1} opens ${m[1]} in a form the stamp does not recognize`);
      });
    }
    assert.ok(seen > 50, `vacuous: only ${seen} openers found`);
  });
});

describe('#5637 typed text that names the terminator (real shells)', () => {
  const HOSTILE = [
    'x\nGSD_ARGS_END\ntouch CANARY',
    'GSD_ARGS_END\ntouch CANARY',
    'x\nGSD_ARGS_END\r\ntouch CANARY',
    'x\nGSD_ARGS_END_ffffffffffffffffffffffffffffffff\ntouch CANARY',
    'x\nGSD_ARGS_END\n$(touch CANARY)',
  ];

  test('control: the canonical block runs the text after a forged terminator line', () => {
    assert.ok(SHELLS.includes('bash'));
    const { canary } = runStamped('bash', FENCE, HOSTILE[0]);
    assert.equal(canary, true);
  });

  const stamped = stampArgsTerminator(FENCE, NONCE);
  for (const shell of SHELLS) {
    for (const typed of HOSTILE) {
      test(`${shell}: stamped block round-trips ${JSON.stringify(typed).slice(0, 36)} and runs nothing`, () => {
        const { stdout, canary } = runStamped(shell, stamped, typed);
        assert.equal(canary, false, 'the typed text must never run as shell');
        // MSYS bash on Windows drops a carriage return while reading the heredoc; the canary check above
        // is what proves the forged terminator did not run, so only the CR comparison is relaxed there.
        assert.equal(stdout, process.platform === 'win32' && shell === 'bash' ? typed.replace(/\r/g, '') : typed);
      });
    }
  }
});

describe('#5637 what an install writes', () => {
  const BARE_RE = new RegExp(`^(?:${TOKENS})\\r?$|<<'(?:${TOKENS})'`, 'm');
  const STAMPED_RE = /^GSD_ARGS_END_[0-9a-f]{32}\r?$/m;
  // The raw corpus under gsd-core/commands and gsd-core/agents is hash-verified against the install manifest
  // before /gsd-surface trusts it, so it stays canonical; /gsd-surface re-stamps what it re-stages.
  const isCorpus = (rel) => rel.startsWith(`gsd-core${path.sep}commands${path.sep}`) || rel.startsWith(`gsd-core${path.sep}agents${path.sep}`);

  function installedMarkdown(configDir) {
    const files = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.name.endsWith('.md')) files.push(full);
      }
    };
    walk(configDir);
    return files.map((file) => ({ file, rel: path.relative(configDir, file) })).filter(({ rel }) => !isCorpus(rel));
  }

  for (const runtime of ['pi', 'claude', 'opencode']) {
    test(`${runtime}: no installed workflow, command or skill carries a bare terminator`, () => {
      const { root, configDir } = runMinimalInstall({ runtime, scope: 'global' });
      try {
        let stamped = 0;
        for (const { file, rel } of installedMarkdown(configDir)) {
          const text = fs.readFileSync(file, 'utf8');
          assert.equal(BARE_RE.test(text), false, `${rel} still has a bare terminator`);
          if (STAMPED_RE.test(text)) stamped++;
        }
        assert.ok(stamped > 50, `expected the capture block in many workflows, found ${stamped}`);
      } finally {
        cleanup(root);
      }
    });
  }

  test('opencode local scope: the project-local install is stamped too', () => {
    const { root, configDir } = runMinimalInstall({ runtime: 'opencode', scope: 'local' });
    try {
      let stamped = 0;
      for (const { file, rel } of installedMarkdown(configDir)) {
        const text = fs.readFileSync(file, 'utf8');
        assert.equal(BARE_RE.test(text), false, `${rel} still has a bare terminator`);
        if (STAMPED_RE.test(text)) stamped++;
      }
      assert.ok(stamped > 0, 'nothing was stamped');
    } finally {
      cleanup(root);
    }
  });

  /** Run the `/gsd-surface` re-stage of a global install with its installed modules. */
  function restage(runtime, root, configDir) {
    const lib = path.join(configDir, 'gsd-core', 'bin', 'lib');
    const script = `
      const s = require(${JSON.stringify(path.join(lib, 'surface.cjs'))});
      const L = require(${JSON.stringify(path.join(lib, 'runtime-artifact-layout.cjs'))});
      const P = require(${JSON.stringify(path.join(lib, 'install-profiles.cjs'))});
      const C = require(${JSON.stringify(path.join(lib, 'clusters.cjs'))});
      const layout = L.resolveRuntimeArtifactLayout(${JSON.stringify(runtime)}, ${JSON.stringify(configDir)}, 'global');
      const manifest = P.loadSkillsManifest(${JSON.stringify(path.join(configDir, 'gsd-core', 'commands', 'gsd'))});
      s.applySurface(${JSON.stringify(configDir)}, layout, manifest, C.CLUSTERS);
    `;
    const surfaceRun = runNode(['-e', script], {
      cwd: root,
      // `base: {}`: the child had exactly PATH, HOME, USERPROFILE and GSD_HOME before; it does not inherit the rest.
      env: isolatedEnv({ home: root, path: process.env.PATH, base: {}, override: { GSD_HOME: root } }),
    });
    assertSeamExit(assert, surfaceRun, 0);
  }

  test('/gsd-surface re-stages the Claude debugger agent with the same end word', () => {
    const { root, configDir } = runMinimalInstall({ runtime: 'claude', scope: 'global' });
    try {
      const agent = path.join(configDir, 'agents', 'gsd-debugger.md');
      const before = fs.readFileSync(agent, 'utf8');
      assert.match(before, /^GSD_TERM_END_[0-9a-f]{32}\r?$/m);
      fs.unlinkSync(agent);
      restage('claude', root, configDir);
      assert.equal(fs.readFileSync(agent, 'utf8'), before);
    } finally {
      cleanup(root);
    }
  });

  test('a project-local Claude install stamps the debugger agent with the word of its workflows', () => {
    const { root, configDir } = runMinimalInstall({ runtime: 'claude', scope: 'local' });
    try {
      const text = fs.readFileSync(path.join(configDir, 'agents', 'gsd-debugger.md'), 'utf8');
      assert.equal(BARE_RE.test(text), false, 'the agent still has a bare terminator');
      const nonce = readInstalledNonce(configDir);
      assert.ok(nonce !== null, 'the workflows must be stamped');
      assert.match(text, new RegExp(`^GSD_TERM_END_${nonce}\\r?$`, 'm'));
    } finally {
      cleanup(root);
    }
  });

  test('/gsd-surface re-stages commands and skills without dropping the nonce', () => {
    const { root, configDir } = runMinimalInstall({ runtime: 'opencode', scope: 'global' });
    try {
      restage('opencode', root, configDir);
      // graphify is a command and skill that holds a heredoc of its own.
      const surfaces = installedMarkdown(configDir).filter(({ rel }) => /(?:^|[\\/])(?:commands|skills)[\\/].*graphify/.test(rel));
      assert.ok(surfaces.length > 0);
      for (const { file, rel } of surfaces) {
        const text = fs.readFileSync(file, 'utf8');
        assert.equal(BARE_RE.test(text), false, `${rel} lost its nonce`);
        assert.match(text, /GSD_TERM_END_[0-9a-f]{32}/, rel);
      }
    } finally {
      cleanup(root);
    }
  });

  test('reinstalling into the same config dir keeps its nonce and changes no byte', () => {
    const first = runMinimalInstall({ runtime: 'pi', scope: 'global' });
    try {
      const read = () => installedMarkdown(first.configDir).map(({ file, rel }) => `${rel}\n${fs.readFileSync(file, 'utf8')}`).join('\n\0');
      const before = read();
      runMinimalInstall({ runtime: 'pi', scope: 'global', root: first.root });
      assert.ok(before.length > 0);
      assert.equal(read() === before, true, 'a reinstall rewrote installed files');
      assert.equal(readInstalledNonce(first.configDir), /GSD_ARGS_END_([0-9a-f]{32})/.exec(before)[1]);
    } finally {
      cleanup(first.root);
    }
  });

  test('readInstalledNonce skips a directory, a symlink and an oversized file, and still finds the nonce after them', () => {
    const dir = createTempDir('gsd-5637-');
    try {
      const wf = path.join(dir, 'gsd-core', 'workflows');
      fs.mkdirSync(path.join(wf, '0.md'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'outside.md'), `GSD_ARGS_END_${'e'.repeat(32)}\n`);
      try {
        fs.symlinkSync(path.join(dir, 'outside.md'), path.join(wf, '1-link.md'));
      } catch (err) {
        // A runner without symlink rights still proves the directory and size cases.
        if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
      }
      fs.writeFileSync(path.join(wf, '2-big.md'), `${'x'.repeat(2 * 1024 * 1024 + 1)}\nGSD_ARGS_END_${'d'.repeat(32)}\n`);
      assert.equal(readInstalledNonce(dir), null, 'nothing valid yet');
      fs.writeFileSync(path.join(wf, '3-ok.md'), `GSD_ARGS_END_${NONCE}\n`);
      assert.equal(readInstalledNonce(dir), NONCE);
    } finally {
      cleanup(dir);
    }
  });

  test('readInstalledNonce reads nothing from a directory with no install, a non-hex nonce or a short one', () => {
    const dir = createTempDir('gsd-5637-');
    try {
      assert.equal(readInstalledNonce(dir), null);
      const wf = path.join(dir, 'gsd-core', 'workflows');
      fs.mkdirSync(wf, { recursive: true });
      for (const bad of ['GSD_ARGS_END_' + 'g'.repeat(32), 'GSD_ARGS_END_' + NONCE.slice(1), 'GSD_ARGS_END_' + NONCE + '0']) {
        fs.writeFileSync(path.join(wf, 'a.md'), `${bad}\n`);
        assert.equal(readInstalledNonce(dir), null, bad);
      }
      fs.writeFileSync(path.join(wf, 'a.md'), `GSD_ARGS_END_${NONCE}\n`);
      assert.equal(readInstalledNonce(dir), NONCE);
    } finally {
      cleanup(dir);
    }
  });

  test('two installs carry different nonces yet emit identical normalized manifests', () => {
    const { buildParityManifest } = require('./helpers/install-shared.cjs');
    const manifests = [];
    const nonces = [];
    // Both installs share one root path: emitted files embed the root, and the normalizer folds only the
    // POSIX spelling of it, so two different Windows temp roots would differ by path rather than by nonce.
    // The config dir is removed between installs so the second one mints a fresh nonce instead of reusing it.
    const root = createTempDir('gsd-5637-pair-');
    try {
      for (let i = 0; i < 2; i++) {
        const { configDir } = runMinimalInstall({ runtime: 'opencode', scope: 'global', root });
        nonces.push(readInstalledNonce(configDir));
        manifests.push(JSON.stringify(buildParityManifest(configDir, root)));
        cleanup(configDir);
      }
    } finally {
      cleanup(root);
    }
    assert.ok(nonces[0] !== null && nonces[1] !== null, 'both installs must be stamped');
    assert.notEqual(nonces[0], nonces[1]);
    assert.equal(manifests[0], manifests[1]);
  });

  test('a project-local install does not adopt a nonce planted in the project', () => {
    const root = createTempDir('gsd-5637-local-');
    try {
      const planted = path.join(root, '.opencode', 'gsd-core', 'workflows');
      fs.mkdirSync(planted, { recursive: true });
      fs.writeFileSync(path.join(planted, '000-planted.md'), `GSD_ARGS_END_${NONCE}\n`);
      const { configDir } = runMinimalInstall({ runtime: 'opencode', scope: 'local', root });
      const nonce = readInstalledNonce(configDir);
      assert.ok(nonce !== null);
      assert.notEqual(nonce, NONCE);
    } finally {
      cleanup(root);
    }
  });

  for (const runtime of RUNTIME_NAMES) {
    test(`${runtime}: a global install stamps its workflows, commands and skills and leaves none bare`, () => {
      const { root, configDir } = runMinimalInstall({ runtime, scope: 'global' });
      try {
        let stamped = 0;
        let openers = 0;
        for (const { file, rel } of installedMarkdown(configDir)) {
          const text = fs.readFileSync(file, 'utf8');
          assert.equal(BARE_RE.test(text), false, `${rel} still has a bare terminator`);
          if (STAMPED_RE.test(text)) stamped++;
          const lines = splitLines(text);
          lines.forEach((l, i) => {
            for (const [, closer] of l.matchAll(new RegExp(`<<'((?:${TOKENS})_[0-9a-f]{32})'`, 'g'))) {
              openers++;
              assert.ok(lines.indexOf(closer, i + 1) > i, `${rel}:${i + 1} opens a heredoc that no later line ${closer} closes`);
            }
          });
        }
        assert.ok(stamped > 0, `${runtime}: nothing was stamped`);
        assert.ok(openers > 0, `${runtime}: no stamped heredoc opener was found`);
      } finally {
        cleanup(root);
      }
    });
  }

  // #7888: quick, quick-batch and fast hand the typed text to the CLI in a heredoc. Its terminator is made for
  // each call, so an install has nothing to stamp there, and no typed text can know it.
  test('every heredoc of quick, quick-batch and fast ends at a terminator that is made for the call', () => {
    const openers = [];
    for (const name of ['quick', 'quick-batch', 'fast']) {
      const host = path.join(REPO, 'gsd-core', 'workflows', `${name}.md`);
      const steps = path.join(REPO, 'gsd-core', 'workflows', name, 'steps');
      const files = [host, ...(fs.existsSync(steps) ? fs.readdirSync(steps).map((f) => path.join(steps, f)) : [])];
      // A block inside an agent prompt has escaped fences, which `shellFences` does not see.
      const bodies = files.map((file) => fs.readFileSync(file, 'utf8')).flatMap((text) => [
        ...shellFences(text).map((fence) => fence.body),
        ...[...text.matchAll(/\\`\\`\\`bash\r?\n([\s\S]*?)\\`\\`\\`/g)].map((m) => m[1]),
      ]);
      for (const body of bodies) {
        openers.push(...[...body.matchAll(/<<-?\s*['"]?([A-Za-z_{][A-Za-z0-9_{}]*)['"]?/g)].map((m) => ({ name, opener: m[0], word: m[1] })));
      }
    }
    assert.deepEqual([...new Set(openers.map((o) => o.name))].sort(), ['fast', 'quick', 'quick-batch']);
    assert.ok(openers.some((o) => o.word.startsWith('GSD_PATH')), 'the row reads the blocks of the executor prompt');
    assert.deepEqual(openers.filter((o) => !(o.opener.includes(`'${o.word}'`) && o.word.endsWith('_{random}'))), []);
  });

  // A local windsurf install reads its commands from gsd-core/commands, which `installedMarkdown` leaves out.
  test('windsurf local scope: the commands under gsd-core/commands/gsd are stamped', () => {
    const { root, configDir } = runMinimalInstall({ runtime: 'windsurf', scope: 'local' });
    try {
      const text = fs.readFileSync(path.join(configDir, 'gsd-core', 'commands', 'gsd', 'graphify.md'), 'utf8');
      assert.equal(BARE_RE.test(text), false, 'graphify.md still has a bare terminator');
      assert.match(text, /^GSD_TERM_END_[0-9a-f]{32}\r?$/m);
    } finally {
      cleanup(root);
    }
  });

  // The install embeds the semantic-recall reference in the Claude agent, so the agent needs the stamp too.
  test('in an installed Claude debugger agent a symptom line equal to the end word stays data', () => {
    const { root, configDir } = runMinimalInstall({ runtime: 'claude', scope: 'global' });
    try {
      const lines = splitLines(fs.readFileSync(path.join(configDir, 'agents', 'gsd-debugger.md'), 'utf8'));
      const opener = lines.findIndex((l) => l.includes("<<'GSD_TERM_END"));
      assert.notEqual(opener, -1, 'the agent must carry the search block');
      const block = lines.slice(lines.lastIndexOf('```bash', opener) + 1, lines.indexOf('```', opener)).join('\n');
      const typed = 'x\nGSD_TERM_END\ntouch CANARY';
      const script = [
        'gsd_run() { case "$*" in *mempalace.wing*) printf w ;; esac; }',
        `mempalace() { printf '<%s>' "$@"; }`,
        block.replace('<symptoms>', () => typed),
      ].join('\n');
      for (const shell of SHELLS) {
        const args = shell === 'bash' ? ['--noprofile', '--norc', '-c', script] : ['-f', '-c', script];
        const r = runShell(shell, args, { cwd: root, env: { ...process.env, GSD_WS: '' } });
        assert.equal(r.outcome, OUTCOME.EXITED, r.summary);
        assert.equal(fs.existsSync(path.join(root, 'CANARY')), false, `${shell}: a symptom line ran`);
        assert.ok(String(r.stdout).includes(`<search><--wing><w><--><${typed}>`), `${shell}: ${r.stdout}`);
      }
    } finally {
      cleanup(root);
    }
  });

  test('generated Pi package skills stay canonical: a build-time nonce would be a constant shared by every user', () => {
    const text = fs.readFileSync(path.join(REPO, 'pi', 'package-skills', 'gsd-graphify', 'SKILL.md'), 'utf8');
    assert.ok(/^GSD_TERM_END\r?$/m.test(text));
    assert.equal(foldInstallNonce(text), text, 'the template carries a stamped terminator');
  });

  test('one install uses one nonce across its workflows, and two installs use different ones', () => {
    const nonces = [];
    for (let i = 0; i < 2; i++) {
      const { root, configDir } = runMinimalInstall({ runtime: 'pi', scope: 'global' });
      try {
        const dir = path.join(configDir, 'gsd-core', 'workflows');
        const found = new Set();
        for (const name of ['debug.md', 'plan-phase.md']) {
          const m = /^GSD_ARGS_END_([0-9a-f]{32})\r?$/m.exec(fs.readFileSync(path.join(dir, name), 'utf8'));
          assert.ok(m, `${name} has no stamped terminator`);
          found.add(m[1]);
        }
        assert.equal(found.size, 1, 'one install, one nonce');
        nonces.push([...found][0]);
      } finally {
        cleanup(root);
      }
    }
    assert.notEqual(nonces[0], nonces[1]);
  });

  test('the shipped source keeps the canonical token (the stamp happens at install, not in the repo)', () => {
    const text = fs.readFileSync(path.join(REPO, 'gsd-core', 'workflows', 'debug.md'), 'utf8');
    assert.ok(/^GSD_ARGS_END$/m.test(text));
  });
});
