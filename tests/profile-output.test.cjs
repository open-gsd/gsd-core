// allow-test-rule: source-text-is-the-product
// Reads .md/.json/.yml product files whose deployed text IS what the
// runtime loads — testing text content tests the deployed contract.

/**
 * Profile Output Tests
 *
 * Tests for profile rendering commands and PROFILING_QUESTIONS data.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {
  runGsdTools,
  runGsdToolsCaptured,
  createTempProject,
  createTempGitProject,
  createTempDir,
  cleanup,
  withIsolatedProcessState,
  homeSandboxEnv,
} = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const fc = require('./helpers/fast-check-setup.cjs');

// A home folder of its own, never the project: `gsd_run` keeps the files of a home below a temp
// folder out of the temp exception (#7875).
let home;
beforeEach(() => { home = createTempDir('gsd-home-'); });
afterEach(() => { cleanup(home); });

const {
  PROFILING_QUESTIONS,
  CLAUDE_INSTRUCTIONS,
  skillsTableCell,
} = require('../gsd-core/bin/lib/profile-output.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

// ─── PROFILING_QUESTIONS data ─────────────────────────────────────────────────

describe('PROFILING_QUESTIONS', () => {
  test('is a non-empty array', () => {
    assert.ok(Array.isArray(PROFILING_QUESTIONS));
    assert.ok(PROFILING_QUESTIONS.length > 0);
  });

  test('each question has required fields', () => {
    for (const q of PROFILING_QUESTIONS) {
      assert.ok(q.dimension, `question missing dimension`);
      assert.ok(q.header, `${q.dimension} missing header`);
      assert.ok(q.question, `${q.dimension} missing question`);
      assert.ok(Array.isArray(q.options), `${q.dimension} options should be array`);
      assert.ok(q.options.length >= 2, `${q.dimension} should have at least 2 options`);
    }
  });

  test('each option has label, value, and rating', () => {
    for (const q of PROFILING_QUESTIONS) {
      for (const opt of q.options) {
        assert.ok(opt.label, `${q.dimension} option missing label`);
        assert.ok(opt.value, `${q.dimension} option missing value`);
        assert.ok(opt.rating, `${q.dimension} option missing rating`);
      }
    }
  });

  test('all dimension keys are unique', () => {
    const dims = PROFILING_QUESTIONS.map(q => q.dimension);
    const unique = [...new Set(dims)];
    assert.strictEqual(dims.length, unique.length);
  });
});

// ─── CLAUDE_INSTRUCTIONS ──────────────────────────────────────────────────────

describe('CLAUDE_INSTRUCTIONS', () => {
  test('is a non-empty object', () => {
    assert.ok(typeof CLAUDE_INSTRUCTIONS === 'object');
    assert.ok(Object.keys(CLAUDE_INSTRUCTIONS).length > 0);
  });

  test('each dimension has at least one instruction', () => {
    for (const [dim, instructions] of Object.entries(CLAUDE_INSTRUCTIONS)) {
      assert.ok(typeof instructions === 'object', `${dim} should be an object`);
      assert.ok(Object.keys(instructions).length > 0, `${dim} should have instructions`);
    }
  });

  test('every PROFILING_QUESTIONS dimension has CLAUDE_INSTRUCTIONS', () => {
    for (const q of PROFILING_QUESTIONS) {
      assert.ok(
        CLAUDE_INSTRUCTIONS[q.dimension],
        `${q.dimension} has questions but no CLAUDE_INSTRUCTIONS`
      );
    }
  });
});

// ─── write-profile command ────────────────────────────────────────────────────

describe('write-profile command', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('writes USER-PROFILE.md from analysis JSON', () => {
    const analysis = {
      profile_version: '1.0',
      dimensions: {
        communication_style: { rating: 'terse-direct', confidence: 'HIGH' },
        decision_speed: { rating: 'fast-intuitive', confidence: 'MEDIUM' },
        explanation_depth: { rating: 'concise', confidence: 'HIGH' },
        debugging_approach: { rating: 'fix-first', confidence: 'LOW' },
        ux_philosophy: { rating: 'function-first', confidence: 'MEDIUM' },
        vendor_philosophy: { rating: 'pragmatic', confidence: 'HIGH' },
        frustration_triggers: { rating: 'over-explanation', confidence: 'LOW' },
        learning_style: { rating: 'hands-on', confidence: 'MEDIUM' },
      },
    };

    const analysisPath = path.join(tmpDir, 'analysis.json');
    fs.writeFileSync(analysisPath, JSON.stringify(analysis));

    const result = runGsdTools(['write-profile', '--input', analysisPath, '--raw'], tmpDir, isolatedEnv({ home }));
    assert.ok(result.success, `Failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.ok(out.profile_path, 'should return profile_path');
    assert.ok(out.dimensions_scored > 0, 'should have scored dimensions');
  });

  test('#1114: default output resolves the active runtime config home (codex)', () => {
    const analysis = {
      profile_version: '1.0',
      dimensions: { communication_style: { rating: 'terse-direct', confidence: 'HIGH' } },
    };
    const analysisPath = path.join(tmpDir, 'analysis.json');
    const codexHome = path.join(tmpDir, 'codex-home');
    fs.writeFileSync(analysisPath, JSON.stringify(analysis));

    const result = runGsdTools(
      ['write-profile', '--input', analysisPath, '--raw'],
      tmpDir,
      { CODEX_HOME: codexHome, GSD_RUNTIME: 'codex' }
    );
    assert.ok(result.success, `Failed: ${result.error}`);
    const out = JSON.parse(result.output);
    // Must land in the Codex home (so Codex advisor-mode finds it), NOT .claude.
    assert.strictEqual(out.profile_path, path.join(codexHome, 'gsd-core', 'USER-PROFILE.md'));
    assert.ok(!out.profile_path.includes(`${path.sep}.claude${path.sep}`),
      `codex profile must not be written under .claude; got ${out.profile_path}`);
    assert.ok(fs.existsSync(out.profile_path), 'runtime-aware profile should be written to disk');
  });

  test('#1114: default output is the .claude config home for the claude runtime', () => {
    const analysis = {
      profile_version: '1.0',
      dimensions: { communication_style: { rating: 'terse-direct', confidence: 'HIGH' } },
    };
    const analysisPath = path.join(tmpDir, 'analysis.json');
    fs.writeFileSync(analysisPath, JSON.stringify(analysis));

    // Clear ambient runtime vars so the test is hermetic regardless of the
    // developer's shell (a stray GSD_RUNTIME/CLAUDE_CONFIG_DIR would redirect it).
    const result = runGsdTools(['write-profile', '--input', analysisPath, '--raw'], tmpDir,
      isolatedEnv({ home, claudeConfigDir: '', override: { GSD_RUNTIME: '', CODEX_HOME: '' } }));
    assert.ok(result.success, `Failed: ${result.error}`);
    const out = JSON.parse(result.output);
    // os.homedir() returns HOME verbatim, so assert on the suffix to stay
    // robust against macOS /var → /private/var symlink normalization.
    assert.ok(
      out.profile_path.endsWith(path.join('.claude', 'gsd-core', 'USER-PROFILE.md')),
      `claude profile must be under .claude/gsd-core; got ${out.profile_path}`
    );
    assert.ok(fs.existsSync(out.profile_path), 'profile should be written to disk');
  });

  test('#1114: config.runtime=codex (no GSD_RUNTIME) also resolves the Codex home', () => {
    const analysis = {
      profile_version: '1.0',
      dimensions: { communication_style: { rating: 'terse-direct', confidence: 'HIGH' } },
    };
    const analysisPath = path.join(tmpDir, 'analysis.json');
    const codexHome = path.join(tmpDir, 'codex-home');
    fs.writeFileSync(analysisPath, JSON.stringify(analysis));
    fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), JSON.stringify({ runtime: 'codex' }));

    // No GSD_RUNTIME — the runtime must be read from config.runtime.
    const result = runGsdTools(
      ['write-profile', '--input', analysisPath, '--raw'],
      tmpDir,
      { CODEX_HOME: codexHome, GSD_RUNTIME: '' }
    );
    assert.ok(result.success, `Failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.profile_path, path.join(codexHome, 'gsd-core', 'USER-PROFILE.md'));
  });

  test('#2665: ambient CLAUDE_CONFIG_DIR cannot escape a HOME-only sandbox', () => {
    // The defect: TEST_ENV_BASE blanked session-identity vars but none of the
    // config-LOCATION vars, and the dot-home resolver is env-first. So an
    // ambient CLAUDE_CONFIG_DIR in the DEVELOPER'S shell beat a HOME-only `{ HOME: tmpDir }`
    // and the suite wrote into their real config directory. Setting it on the
    // PARENT process is the actual vector — passing it in the per-call env
    // argument would test nothing, because that path was never broken. The per-call env is
    // homeSandboxEnv(), the HOME/USERPROFILE pair alone, NOT isolatedEnv(): isolatedEnv blanks
    // CLAUDE_CONFIG_DIR itself, which would hide a regression in the scrub this test guards
    // (helpers.cjs inProcessOptions).
    const analysis = {
      profile_version: '1.0',
      dimensions: { communication_style: { rating: 'terse-direct', confidence: 'HIGH' } },
    };
    const analysisPath = path.join(tmpDir, 'analysis.json');
    fs.writeFileSync(analysisPath, JSON.stringify(analysis));

    const ambientConfigDir = path.join(tmpDir, 'ambient-live-config');
    fs.mkdirSync(ambientConfigDir, { recursive: true });

    const out = withIsolatedProcessState(() => {
      process.env.CLAUDE_CONFIG_DIR = ambientConfigDir;
      const result = runGsdTools(
        ['write-profile', '--input', analysisPath, '--raw'],
        tmpDir,
        homeSandboxEnv(home)
      );
      assert.ok(result.success, `Failed: ${result.error}`);
      return JSON.parse(result.output);
    });

    assert.deepStrictEqual(
      fs.readdirSync(ambientConfigDir),
      [],
      'a call site that sandboxes HOME must not write into an ambient CLAUDE_CONFIG_DIR'
    );
    // Containment via path.relative, not startsWith: startsWith(ambientConfigDir)
    // also matches a SIBLING like `<tmp>/ambient-live-config-2`, so it can report
    // a false leak. A path is inside the dir iff the relative path neither escapes
    // with '..' nor is absolute.
    const rel = path.relative(ambientConfigDir, out.profile_path);
    assert.ok(
      rel.startsWith('..') || path.isAbsolute(rel),
      `profile must not resolve under the ambient config dir, got: ${out.profile_path}`
    );
  });

  test('errors when --input is missing', () => {
    const result = runGsdTools('write-profile --raw', tmpDir);
    assert.ok(!result.success, 'should fail without --input');
    assert.ok(result.error.includes('--input'), 'should mention --input');
  });

  // #6747: the profile workflow hands write-profile the install root's USER-PROFILE.md as
  // `--profile-path`, so a custom config dir is honoured. It is a path only: unlike a
  // user-typed `--output` it never opts into writing a character device or FIFO in place.
  describe('--profile-path (#6747)', () => {
    const analysis = {
      profile_version: '1.0',
      dimensions: { communication_style: { rating: 'terse-direct', confidence: 'HIGH' } },
    };

    function writeProfile(flag, target) {
      const analysisPath = path.join(tmpDir, 'analysis.json');
      fs.writeFileSync(analysisPath, JSON.stringify(analysis));
      return runGsdTools(['write-profile', '--input', analysisPath, flag, target, '--raw'], tmpDir, isolatedEnv({ home }));
    }

    test('writes the profile at an absolute path and at a project-relative path', () => {
      const absolute = path.join(tmpDir, 'cfg', 'gsd-core', 'USER-PROFILE.md');
      const first = writeProfile('--profile-path', absolute);
      assert.ok(first.success, `Failed: ${first.error}`);
      assert.strictEqual(JSON.parse(first.output).profile_path, absolute);
      assert.ok(fs.readFileSync(absolute, 'utf8').includes('terse-direct'));

      const second = writeProfile('--profile-path', path.join('rel', 'USER-PROFILE.md'));
      assert.ok(second.success, `Failed: ${second.error}`);
      assert.ok(fs.existsSync(path.join(tmpDir, 'rel', 'USER-PROFILE.md')));
    });

    test('--output wins when both are given', () => {
      const analysisPath = path.join(tmpDir, 'analysis.json');
      fs.writeFileSync(analysisPath, JSON.stringify(analysis));
      const typed = path.join(tmpDir, 'typed.md');
      const result = runGsdTools(
        ['write-profile', '--input', analysisPath, '--profile-path', path.join(tmpDir, 'workflow.md'), '--output', typed, '--raw'],
        tmpDir,
        isolatedEnv({ home }),
      );
      assert.ok(result.success, `Failed: ${result.error}`);
      assert.ok(fs.existsSync(typed));
      assert.ok(!fs.existsSync(path.join(tmpDir, 'workflow.md')));
    });

    test('a missing --profile-path value, or the next flag in its place, is a usage error and writes nothing', () => {
      const analysisPath = path.join(tmpDir, 'analysis.json');
      fs.writeFileSync(analysisPath, JSON.stringify(analysis));
      for (const argv of [
        ['write-profile', '--input', analysisPath, '--profile-path'],
        ['write-profile', '--profile-path', '--input', analysisPath],
        ['write-profile', '--input', analysisPath, '--profile-path', '--json'],
      ]) {
        const before = fs.readdirSync(tmpDir).sort();
        const result = runGsdTools(argv, tmpDir, isolatedEnv({ home }));
        assert.ok(!result.success, `${argv.join(' ')} must fail`);
        assert.ok(result.error.includes('--profile-path'), `error names the flag: ${result.error}`);
        assert.deepStrictEqual(fs.readdirSync(tmpDir).sort(), before, `${argv.join(' ')} wrote a file`);
        // A dropped flag writes the profile at its default path, below the home of this test.
        assert.ok(!fs.existsSync(path.join(home, '.claude', 'gsd-core', 'USER-PROFILE.md')), `${argv.join(' ')} wrote the default profile`);
      }
    });

    test('a FIFO planted at the workflow path is replaced via temp+rename, never written through; a typed --output is written in place', { skip: process.platform === 'win32' }, () => {
      const { runHook, assertSeamExit } = require('./helpers/process-seam.cjs');
      for (const [flag, expectFifo] of [['--profile-path', false], ['--output', true]]) {
        const fifo = path.join(tmpDir, `profile${flag}.fifo`);
        assertSeamExit(assert, runHook(fifo, [], { interpreter: 'mkfifo' }), 0, 'mkfifo');
        // A held read/write descriptor keeps a write-through from blocking the test on open.
        const held = fs.openSync(fifo, 'r+');
        try {
          const result = writeProfile(flag, fifo);
          assert.ok(result.success, `${flag}: ${result.error}`);
          assert.strictEqual(fs.lstatSync(fifo).isFIFO(), expectFifo, `${flag}: FIFO kept in place = ${expectFifo}`);
          if (!expectFifo) assert.ok(fs.readFileSync(fifo, 'utf8').includes('terse-direct'), `${flag}: the profile replaced the FIFO`);
        } finally {
          fs.closeSync(held);
        }
      }
    });
  });
});

// ─── generate-claude-md command ───────────────────────────────────────────────

describe('generate-claude-md command', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempGitProject();
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'PROJECT.md'),
      '# My Project\n\nA test project.\n\n## Tech Stack\n\n- Node.js\n- TypeScript\n'
    );
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('generates CLAUDE.md with --auto flag', () => {
    const outputPath = path.join(tmpDir, 'CLAUDE.md');
    const result = runGsdTools(['generate-claude-md', '--output', outputPath, '--auto', '--raw'], tmpDir);
    assert.ok(result.success, `Failed: ${result.error}`);

    if (fs.existsSync(outputPath)) {
      const content = fs.readFileSync(outputPath, 'utf-8');
      assert.ok(content.length > 0, 'should have content');
    }
  });

  test('does not overwrite existing marker-less CLAUDE.md without --force (#1098)', () => {
    const outputPath = path.join(tmpDir, 'CLAUDE.md');
    const original = '# Custom CLAUDE.md\n\nUser content.\n';
    fs.writeFileSync(outputPath, original);

    // No GSD markers in the file → the #1098 guard must leave it untouched.
    const result = runGsdTools(['generate-claude-md', '--output', outputPath, '--auto'], tmpDir);
    assert.ok(result.success, `command should exit 0 even when skipping: ${result.error}`);
    assert.strictEqual(JSON.parse(result.output).action, 'skipped');

    const content = fs.readFileSync(outputPath, 'utf-8');
    assert.strictEqual(content, original, 'hand-crafted file must be byte-identical (not overwritten)');
  });

  test('overwrites existing marker-less CLAUDE.md with --force (#1098)', () => {
    const outputPath = path.join(tmpDir, 'CLAUDE.md');
    fs.writeFileSync(outputPath, '# Custom CLAUDE.md\n\nUser content.\n');

    const result = runGsdTools(['generate-claude-md', '--output', outputPath, '--force'], tmpDir);
    assert.ok(result.success, `Failed: ${result.error}`);
    assert.strictEqual(JSON.parse(result.output).action, 'updated');

    const content = fs.readFileSync(outputPath, 'utf-8');
    assert.ok(content.includes('User content.'), '--force preserves existing content while adding sections');
    assert.ok(content.includes('## GSD Workflow Enforcement'), '--force injects GSD sections');
  });

  test('skills fallback mentions the normalized project roots', () => {
    const result = runGsdTools('generate-claude-md', tmpDir);
    assert.ok(result.success, `Failed: ${result.error}`);

    // #1098: default Claude output is now .claude/CLAUDE.md
    const content = fs.readFileSync(path.join(tmpDir, '.claude', 'CLAUDE.md'), 'utf-8');
    assert.ok(content.includes('.claude/skills/'));
    assert.ok(content.includes('.agents/skills/'));
    assert.ok(content.includes('.cursor/skills/'));
    assert.ok(content.includes('.github/skills/'));
    assert.ok(content.includes('.codex/skills/'));
    assert.ok(!content.includes('gsd-core/skills'));
  });

  test('codex runtime aliases default output to AGENTS.md', () => {
    const result = runGsdTools(
      ['generate-claude-md', '--auto', '--raw'],
      tmpDir,
      { GSD_RUNTIME: 'codex-cli' }
    );
    assert.ok(result.success, `Failed: ${result.error}`);
    assert.ok(fs.existsSync(path.join(tmpDir, 'AGENTS.md')), 'AGENTS.md should be generated for codex aliases');
  });
});

// ─── generate-dev-preferences ─────────────────────────────────────────────────

describe('generate-dev-preferences command', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('errors when --analysis is missing', () => {
    const result = runGsdTools('generate-dev-preferences --raw', tmpDir);
    assert.ok(!result.success, 'should fail without --analysis');
    assert.ok(result.error.includes('--analysis'), 'should mention --analysis');
  });

  test('generates preferences from analysis file', () => {
    const analysis = {
      profile_version: '1.0',
      dimensions: {
        communication_style: { rating: 'terse-direct', confidence: 'HIGH' },
        decision_speed: { rating: 'fast-intuitive', confidence: 'MEDIUM' },
      },
    };
    const analysisPath = path.join(tmpDir, 'analysis.json');
    fs.writeFileSync(analysisPath, JSON.stringify(analysis));

    const result = runGsdTools(
      ['generate-dev-preferences', '--analysis', analysisPath, '--raw'],
      tmpDir,
      isolatedEnv({ home })
    );
    assert.ok(result.success, `Failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.ok(out.command_path || out.command_name, 'should return command output');
  });

  test('uses runtime-aware skills dir for codex by default', () => {
    const analysis = {
      profile_version: '1.0',
      dimensions: {
        communication_style: { rating: 'terse-direct', confidence: 'HIGH' },
      },
    };
    const analysisPath = path.join(tmpDir, 'analysis.json');
    const codexHome = path.join(tmpDir, 'codex-home');
    fs.writeFileSync(analysisPath, JSON.stringify(analysis));

    const result = runGsdTools(
      ['generate-dev-preferences', '--analysis', analysisPath, '--raw'],
      tmpDir,
      // #2088 (ADR-1239 upgrade 3): Codex skills resolve to $HOME/.agents/skills
      // (HOME-relative), so sandbox HOME to keep the dev-preferences write inside
      // the temp dir rather than the developer's real ~/.agents/skills.
      isolatedEnv({ home: codexHome, override: { CODEX_HOME: codexHome, GSD_RUNTIME: 'codex' } })
    );
    assert.ok(result.success, `Failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.command_path, path.join(codexHome, '.agents', 'skills', 'gsd-dev-preferences', 'SKILL.md'));
    assert.ok(fs.existsSync(out.command_path), 'runtime-aware output should be written');
  });

  // #7472: the file is the user's text once rewritten, so a capability marker left beside
  // it by an older install goes; the marker anywhere else says what it said before.
  function generateBesideMarker(skillDirName, placeMarker, fileName = 'SKILL.md') {
    const analysisPath = path.join(tmpDir, 'analysis.json');
    fs.writeFileSync(analysisPath, JSON.stringify({ dimensions: { communication_style: { rating: 'terse-direct' } } }));
    const skillDir = path.join(tmpDir, 'skills', skillDirName);
    const marker = path.join(skillDir, '.gsd-capability-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    placeMarker(marker);
    const result = runGsdTools(
      ['generate-dev-preferences', '--analysis', analysisPath, '--output', path.join(skillDir, fileName), '--raw'],
      tmpDir,
      isolatedEnv({ home })
    );
    assert.ok(result.success, `Failed: ${result.error}`);
    return marker;
  }

  test('keeps the marker when the file written there is not SKILL.md', () => {
    const marker = generateBesideMarker('gsd-dev-preferences', (file) => fs.writeFileSync(file, 'plan-cap\n'), 'notes.md');
    assert.equal(fs.readFileSync(marker, 'utf8'), 'plan-cap\n');
  });

  // A directory in the marker's place is one thing rmSync refuses; the file is already written.
  test('a marker that cannot be removed is named on stderr and the command still succeeds', () => {
    const analysisPath = path.join(tmpDir, 'analysis.json');
    fs.writeFileSync(analysisPath, JSON.stringify({ dimensions: { communication_style: { rating: 'terse-direct' } } }));
    const outputPath = path.join(tmpDir, 'skills', 'gsd-dev-preferences', 'SKILL.md');
    const marker = path.join(path.dirname(outputPath), '.gsd-capability-skill');
    fs.mkdirSync(marker, { recursive: true });

    const result = runGsdToolsCaptured(
      ['generate-dev-preferences', '--analysis', analysisPath, '--output', outputPath, '--raw'],
      tmpDir,
      isolatedEnv({ home })
    );

    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).command_path, outputPath);
    assert.equal(fs.existsSync(outputPath), true);
    assert.equal(result.stderr.split('\n').filter((line) => line.includes(marker)).length, 1, result.stderr);
  });

  test('removes the capability marker from the dev-preferences directory it rewrites', () => {
    const marker = generateBesideMarker('gsd-dev-preferences', (file) => fs.writeFileSync(file, 'plan-cap\n'));
    assert.equal(fs.existsSync(marker), false);
  });

  test('removes a linked marker as a link and leaves its target', { skip: process.platform === 'win32' && 'needs file symlinks' }, () => {
    const target = path.join(tmpDir, 'target');
    fs.writeFileSync(target, 'mine\n');
    const marker = generateBesideMarker('gsd-dev-preferences', (file) => fs.symlinkSync(target, file));
    assert.throws(() => fs.lstatSync(marker), { code: 'ENOENT' });
    assert.equal(fs.readFileSync(target, 'utf8'), 'mine\n');
  });

  test('leaves the marker of another directory named by --output', () => {
    const marker = generateBesideMarker('gsd-plan-cap-skill', (file) => fs.writeFileSync(file, 'plan-cap\n'));
    assert.equal(fs.readFileSync(marker, 'utf8'), 'plan-cap\n');
  });

  test('canonicalizes codex runtime aliases for skills output path', () => {
    const analysis = {
      profile_version: '1.0',
      dimensions: {
        communication_style: { rating: 'terse-direct', confidence: 'HIGH' },
      },
    };
    const analysisPath = path.join(tmpDir, 'analysis.json');
    const codexHome = path.join(tmpDir, 'codex-home');
    fs.writeFileSync(analysisPath, JSON.stringify(analysis));

    const result = runGsdTools(
      ['generate-dev-preferences', '--analysis', analysisPath, '--raw'],
      tmpDir,
      // #2088: codex-app alias canonicalizes to codex → $HOME/.agents/skills.
      isolatedEnv({ home: codexHome, override: { CODEX_HOME: codexHome, GSD_RUNTIME: 'codex-app' } })
    );
    assert.ok(result.success, `Failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.command_path, path.join(codexHome, '.agents', 'skills', 'gsd-dev-preferences', 'SKILL.md'));
  });

  test('uses runtime-aware skills dir for cline by default (#782)', () => {
    // Cline >= v3.48.0 is skills-capable: ~/.cline/skills/<name>/SKILL.md
    const analysis = {
      profile_version: '1.0',
      dimensions: {
        communication_style: { rating: 'terse-direct', confidence: 'HIGH' },
      },
    };
    const analysisPath = path.join(tmpDir, 'analysis.json');
    const clineHome = path.join(tmpDir, 'cline-home');
    fs.writeFileSync(analysisPath, JSON.stringify(analysis));

    const result = runGsdTools(
      ['generate-dev-preferences', '--analysis', analysisPath, '--raw'],
      tmpDir,
      { CLINE_CONFIG_DIR: clineHome, GSD_RUNTIME: 'cline' }
    );
    assert.ok(result.success, `cline skills output should succeed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.command_path, path.join(clineHome, 'skills', 'gsd-dev-preferences', 'SKILL.md'));
  });
});


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/enh-2415-claude-md-link-mode.test.cjs — consolidation epic #1969 (B3 #1972)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:enh-2415-claude-md-link-mode (consolidation epic #1969 B3 #1972)", () => {
'use strict';

// allow-test-rule: source-text-is-the-product (see #2415)
// Reads .md/.json/.yml product files whose deployed text IS what the
// runtime loads — testing text content tests the deployed contract.

/**
 * Tests for claude_md_assembly "link" mode (#2415).
 * Verifies that generate-claude-md writes @-references instead of inlined
 * content when claude_md_assembly.mode is "link".
 */

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const helpers = require('./helpers.cjs');

const { cmdGenerateClaudeMd } = require('../gsd-core/bin/lib/profile-output.cjs');

const _dirsToClean = [];
after(() => { for (const d of _dirsToClean) helpers.cleanup(d); });

function makeTempProject(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-2415-'));
  _dirsToClean.push(dir);
  fs.mkdirSync(path.join(dir, '.planning', 'codebase'), { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf-8');
  }
  return dir;
}

test('link mode writes @-reference for architecture section', () => {
  const dir = makeTempProject({
    '.planning/codebase/ARCHITECTURE.md': '# Architecture\n\n- layered\n',
    '.planning/config.json': JSON.stringify({ claude_md_assembly: { mode: 'link' } }),
  });

  cmdGenerateClaudeMd(resolveProjectContext(dir), { output: path.join(dir, 'CLAUDE.md') }, false);

  const content = fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf-8');
  assert.ok(content.includes('@.planning/codebase/ARCHITECTURE.md'), 'should contain @-reference');
  assert.ok(!content.includes('- layered'), 'should not inline architecture content');
});

test('link mode writes @-reference for project section', () => {
  const dir = makeTempProject({
    '.planning/PROJECT.md': '# My Project\n\n## What This Is\n\nA great app.\n',
    '.planning/config.json': JSON.stringify({ claude_md_assembly: { mode: 'link' } }),
  });

  cmdGenerateClaudeMd(resolveProjectContext(dir), { output: path.join(dir, 'CLAUDE.md') }, false);

  const content = fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf-8');
  assert.ok(content.includes('@.planning/PROJECT.md'), 'should contain @-reference for project');
  assert.ok(!content.includes('A great app.'), 'should not inline project content');
});

test('embed mode (default) inlines content as before', () => {
  const dir = makeTempProject({
    '.planning/codebase/ARCHITECTURE.md': '# Architecture\n\n- monolith\n',
  });

  cmdGenerateClaudeMd(resolveProjectContext(dir), { output: path.join(dir, 'CLAUDE.md') }, false);

  const content = fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf-8');
  assert.ok(content.includes('- monolith'), 'embed mode should inline content');
  assert.ok(!content.includes('@.planning/codebase/ARCHITECTURE.md'), 'embed mode should not write @-reference');
});

test('per-block override: link only architecture, embed others', () => {
  const dir = makeTempProject({
    '.planning/PROJECT.md': '# Proj\n\n## What This Is\n\nApp.\n',
    '.planning/codebase/ARCHITECTURE.md': '# Arch\n\n- layers\n',
    '.planning/config.json': JSON.stringify({ claude_md_assembly: { mode: 'embed', blocks: { architecture: 'link' } } }),
  });

  cmdGenerateClaudeMd(resolveProjectContext(dir), { output: path.join(dir, 'CLAUDE.md') }, false);

  const content = fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf-8');
  assert.ok(content.includes('@.planning/codebase/ARCHITECTURE.md'), 'architecture should use link');
  assert.ok(!content.includes('@.planning/PROJECT.md'), 'project should use embed');
  assert.ok(content.includes('App.'), 'project content should be inlined');
});

test('link mode falls back to embed for workflow section (no linkable source)', () => {
  const dir = makeTempProject({
    '.planning/config.json': JSON.stringify({ claude_md_assembly: { mode: 'link' } }),
  });

  cmdGenerateClaudeMd(resolveProjectContext(dir), { output: path.join(dir, 'CLAUDE.md') }, false);

  const content = fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf-8');
  // workflow section should still be inlined (it has no linkPath)
  assert.ok(!content.includes('@GSD defaults'), 'workflow should not write @GSD defaults');
  assert.ok(content.includes('GSD Workflow Enforcement'), 'workflow content should be embedded inline');
});

test('link mode falls back to embed when source file is missing (hasFallback)', () => {
  const dir = makeTempProject({
    '.planning/config.json': JSON.stringify({ claude_md_assembly: { mode: 'link' } }),
  });
  // No .planning/codebase/ARCHITECTURE.md — generator will use fallback

  cmdGenerateClaudeMd(resolveProjectContext(dir), { output: path.join(dir, 'CLAUDE.md') }, false);

  const content = fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf-8');
  assert.ok(!content.includes('@.planning/codebase/ARCHITECTURE.md'), 'fallback section should not write @-reference');
});

// Found while implementing #5105: a project skill's name/description are read from the block
// the one fence owner finds. The old regex closed on a `--- x` line (and missed a BOM block),
// so the skills table lost the description.
for (const [label, skillMd] of [
  ['a `--- x` line inside the block', '---\nname: my-skill\n--- x\ndescription: Does the thing\n---\n\nBody\n'],
  ['a BOM before the block', '\uFEFF---\nname: my-skill\ndescription: Does the thing\n---\n\nBody\n'],
  ['a block closed by the lenient `----`', '---\nname: my-skill\ndescription: Does the thing\n----\n\nBody\n'],
]) {
  test(`project skill with ${label}: the skills table carries its description`, () => {
    const dir = makeTempProject({ '.claude/skills/my-skill/SKILL.md': skillMd });
    cmdGenerateClaudeMd(resolveProjectContext(dir), { output: path.join(dir, 'CLAUDE.md') }, false);
    const content = fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf-8');
    assert.match(content, /^\| my-skill \| Does the thing \| `\.claude\/skills\/my-skill\/SKILL\.md` \|$/m);
  });
}

// #7039: a plain description (its value starts on the key line, unquoted) is shown as before,
// wrapped lines included (a ` #` in it stays text). Any other description is the YAML-parsed value, read as the skills
// manifest and the project-skills health rule read it: no block-scalar indicator (`>`, `|`, `>-`,
// `|-`, `|+`), no quotes, YAML comments dropped, the text after a blank line kept, and a key YAML
// reads as null is no description. Every line break folds into one space so the skill stays one
// table row. A block YAML refuses and a non-string description keep the line reader's value.
const SKILL_PATH_CELL = '`.claude/skills/my-skill/SKILL.md`';
for (const [label, descriptionYaml, expectedCell] of [
  ['a folded (`>`) description', 'description: >\n  Explain the demo skill\n  on two lines.\n', 'Explain the demo skill on two lines.'],
  ['a literal (`|`) description', 'description: |\n  First line.\n  Second line.\n', 'First line. Second line.'],
  ['a two-paragraph literal (`|`) description', 'description: |\n  Para one.\n\n  Para two.\n', 'Para one. Para two.'],
  ['a two-paragraph folded (`>`) description', 'description: >\n  Para one\n  continued.\n\n  Para two.\n', 'Para one continued. Para two.'],
  ['a strip-chomped folded (`>-`) description', 'description: >-\n  Folded\n  and stripped.\n', 'Folded and stripped.'],
  ['a strip-chomped literal (`|-`) description', 'description: |-\n  Literal\n  and stripped.\n', 'Literal and stripped.'],
  ['a keep-chomped literal (`|+`) description', 'description: |+\n  Literal\n  and kept.\n\n\n', 'Literal and kept.'],
  ['a double-quoted description', 'description: "Quoted: one line."\n', 'Quoted: one line.'],
  ['a single-quoted description', "description: 'It''s quoted.'\n", "It's quoted."],
  ['a plain one-line description', 'description: Does the thing\n', 'Does the thing'],
  ['a plain description continued on indented lines', 'description: First line.\n  Second line.\n', 'First line. Second line.'],
  ['a `|` inside a quoted description', 'description: "Reads a | b"\n', 'Reads a \\| b'],
  ['table-row text inside a literal description', 'description: |\n  a | b\n  | c | d |\n', 'a \\| b \\| c \\| d \\|'],
  ['runs of spaces inside a plain description', 'description: Two  spaces\tand a tab.\n', 'Two  spaces\tand a tab.'],
  ['a carriage-return escape inside a double-quoted description', 'description: "Line one.\\r  Line two."\n', 'Line one. Line two.'],
  ['a next-line (NEL) escape inside a double-quoted description', 'description: "Line one.\\NLine two."\n', 'Line one. Line two.'],
  ['a line-separator escape inside a double-quoted description', 'description: "Line one.\\LLine two."\n', 'Line one. Line two.'],
  ['a paragraph-separator escape inside a double-quoted description', 'description: "Line one.\\P\\NLine two."\n', 'Line one. Line two.'],
  ['an escape control character inside a double-quoted description', 'description: "a\\eb\\vc\\0d\\x7Fe\\x80f\\x9Bg"\n', 'a b c d e f g'],
  ['a ` #` inside a plain one-line description (shown as written)', 'description: Workaround for issue #123 in the parser\n', 'Workaround for issue #123 in the parser'],
  ['a ` #` inside a plain one-line description followed by a column-0 comment line', 'description: Run #1 tests\n# a comment\n', 'Run #1 tests'],
  ['a comment-only description (YAML null, no description)', 'description: # note\n', ''],
  ['an empty description (YAML null, no description)', 'description:\n', ''],
  ['an indented comment line after a plain description (as before)', 'description: First line.\n  # a YAML comment\n', 'First line. # a YAML comment'],
  ['a no-break space after a leading `-` of a plain description (as before)', 'description: -\u00A0Run #1 tests\n', '-\u00A0Run #1 tests'],
  ['a no-break space before a quote-led plain description (as before)', 'description: \u00A0"q" #1 x\n', '"q" #1 x'],
  ['a ` #` on a wrapped line of a plain description (as before)', 'description: Long wrapped\n  text about issue #42 here\n', 'Long wrapped text about issue #42 here'],
  ['a `#` inside a plain description word', 'description: Build C# projects\n', 'Build C# projects'],
  ['frontmatter that does not parse as YAML, plain description (line-reader fallback)', 'description: fine\nbad: [unclosed\n', 'fine'],
  ['a flow-sequence description (line-reader fallback, non-string)', 'description: [a, b]\n', '[a, b]'],
  ['a folded description in frontmatter that does not parse as YAML (line-reader fallback)', 'description: >\n  Folded.\nbad: [unclosed\n', '> Folded.'],
  ['a next-line block-sequence description (line-reader fallback, non-string)', 'description:\n  - a\n  - b\n', '- a - b'],
  ['a ` #` comment after a plain next-line description', 'description:\n  Workaround for issue #123 in the parser\n', 'Workaround for issue'],
  ['a comment-only header before a plain next-line value', 'description: # summary\n  Run tests\n', 'Run tests'],
  ['a comment-only header before a folded next-line value', 'description: # summary\n  >\n    Folded\n    text.\n', 'Folded text.'],
  ['a comment-only header and a comment line before a folded next-line value', 'description: # summary\n  # explanation\n  >\n    Folded text.\n', 'Folded text.'],
  ['a double-quoted next-line value', 'description:\n  "Quoted on the next line."\n', 'Quoted on the next line.'],
  ['a blank line before a double-quoted next-line value', 'description:\n\n  "Quoted text."\n', 'Quoted text.'],
  ['a `#` right after the colon (line-reader fallback)', 'description:#x\n', '#x'],
  ['a duplicate description key (last one wins)', 'description: one\ndescription: two\n', 'two'],
  ['a plain description key followed by a folded (`>`) one', 'description: one\ndescription: >\n  Folded\n  two.\n', 'Folded two.'],
  ['an empty description line with a plain value on the next line', 'description:\n  Plain on\n  the next lines.\n', 'Plain on the next lines.'],
  // ReDoS smoke (ADR-3212 §5): behavioral, not timing — a fold that backtracks over a long run
  // of spaces fails the run by timeout rather than by assertion.
  ['100,000 spaces inside a plain description', `description: a${' '.repeat(100000)}b\n`, `a${' '.repeat(100000)}b`],
  ['100,000 spaces around a line break inside a double-quoted description', `description: "a${' '.repeat(100000)}\\n${' '.repeat(100000)}b"\n`, 'a b'],
]) {
  test(`#7039: project skill with ${label}: the skills table cell holds the parsed text on one row`, () => {
    const skillMd = `---\nname: my-skill\n${descriptionYaml}---\n\nBody\n`;
    const dir = makeTempProject({ '.claude/skills/my-skill/SKILL.md': skillMd });
    cmdGenerateClaudeMd(resolveProjectContext(dir), { output: path.join(dir, 'CLAUDE.md') }, false);
    const content = fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf-8');
    const rows = splitLines(content).filter((line) => line.startsWith('| my-skill |'));
    assert.deepStrictEqual(rows, [`| my-skill | ${expectedCell} | ${SKILL_PATH_CELL} |`]);
  });
}

test('#7039: project skill with a CRLF folded description: the skills table cell holds the parsed text on one row', () => {
  const skillMd = '---\r\nname: my-skill\r\ndescription: >\r\n  Windows\r\n  line endings.\r\n\r\n  Second paragraph.\r\n---\r\n\r\nBody\r\n';
  const dir = makeTempProject({ '.claude/skills/my-skill/SKILL.md': skillMd });
  cmdGenerateClaudeMd(resolveProjectContext(dir), { output: path.join(dir, 'CLAUDE.md') }, false);
  const content = fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf-8');
  const rows = splitLines(content).filter((line) => line.startsWith('| my-skill |'));
  assert.deepStrictEqual(rows, [`| my-skill | Windows line endings. Second paragraph. | ${SKILL_PATH_CELL} |`]);
});

// #7039 property: whatever the description text, its skills-table cell is one table cell on one
// row: no line terminator (LF, CR, NEL, LS, PS), no C0/C1 control but tab, no DEL, every `|`
// escaped, no surrounding whitespace, and every other character of the text kept in order.
const isControl = (code) => (code <= 0x1f && code !== 0x09) || (code >= 0x7f && code <= 0x9f);
test('#7039 property: a skills-table cell has no line terminator, no control character and no unescaped pipe', () => {
  // The characters the cell rewrites, weighted over any code point so runs such as `\\|` occur.
  const unit = fc.oneof(
    {
      weight: 4,
      arbitrary: fc.constantFrom('\\', '|', '\n', '\r', '\u0085', '\u2028', '\u2029', '\t', ' ', '\u0000', '\u001b', '\u007f', '\u009b', 'a', '#'),
    },
    { weight: 1, arbitrary: fc.string({ unit: 'binary', minLength: 1, maxLength: 1 }) },
  );
  fc.assert(
    fc.property(fc.string({ unit, maxLength: 60, size: 'max' }), (text) => {
      const cell = skillsTableCell(text);
      for (const ch of cell) {
        const code = ch.codePointAt(0);
        assert.ok(!isControl(code) && code !== 0x2028 && code !== 0x2029, `U+${code.toString(16)} in ${JSON.stringify(cell)}`);
      }
      assert.ok(!cell.replace(/\\[\\|]/g, '').includes('|'), `unescaped pipe in ${JSON.stringify(cell)}`);
      assert.equal(cell, cell.trim());
      // Nothing but whitespace and control characters is lost: unescaped, the cell keeps every other
      // character of the text, in order.
      const visible = (value) => [...value].filter((ch) => !/\s/.test(ch) && !isControl(ch.codePointAt(0))).join('');
      assert.equal(visible(cell.replace(/\\([\\|])/g, '$1')), visible(text));
    }),
  );
});

// #7039 property: a one-line text with no line terminator, control character, backslash or pipe
// is its own cell, trimmed: runs of spaces and tabs inside it are kept.
test('#7039 property: a skills-table cell keeps the inner whitespace of a one-line text', () => {
  const unit = fc.oneof(
    { weight: 2, arbitrary: fc.constantFrom(' ', '  ', '\t', 'a', '#', 'é') },
    { weight: 1, arbitrary: fc.string({ unit: 'grapheme-ascii', minLength: 1, maxLength: 1 }).filter((ch) => ch !== '\\' && ch !== '|') },
  );
  fc.assert(
    fc.property(fc.string({ unit, maxLength: 60, size: 'max' }), (text) => {
      assert.equal(skillsTableCell(text), text.trim());
    }),
  );
});

// #7039: a skill without usable frontmatter keeps today's row — its directory name and an empty
// description cell.
for (const [label, skillMd] of [
  ['no frontmatter', '# My skill\n\nBody\n'],
  ['unterminated frontmatter', '---\nname: other-name\ndescription: >\n  Never closed.\n\nBody\n'],
]) {
  test(`#7039: project skill with ${label}: listed under its directory name with an empty description`, () => {
    const dir = makeTempProject({ '.claude/skills/my-skill/SKILL.md': skillMd });
    cmdGenerateClaudeMd(resolveProjectContext(dir), { output: path.join(dir, 'CLAUDE.md') }, false);
    const content = fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf-8');
    const rows = splitLines(content).filter((line) => line.startsWith('| my-skill |'));
    assert.deepStrictEqual(rows, [`| my-skill |  | ${SKILL_PATH_CELL} |`]);
  });
}
  });
}
