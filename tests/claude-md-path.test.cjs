/**
 * Tests for configurable claude_md_path setting (#2010)
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runGsdTools, createTempProject, createTempDir, cleanup, homeSandboxEnv } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { TOOLS_PATH, EXEC_PATH } = require('./helpers/launcher-entry.cjs');
const { runInProcessSync } = require('../gsd-core/bin/lib/in-process-cli.cjs');
const fc = require('./helpers/fast-check-setup.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

// A home folder of its own, never the project: `gsd_run` keeps the files of a home below a temp
// folder out of the temp exception (#7875).
let home;
beforeEach(() => { home = createTempDir('gsd-home-'); });
afterEach(() => { cleanup(home); });

describe('claude_md_path config key', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('claude_md_path is in VALID_CONFIG_KEYS', () => {
    const { VALID_CONFIG_KEYS } = require('../gsd-core/bin/lib/config.cjs');
    assert.ok(VALID_CONFIG_KEYS.has('claude_md_path'));
  });

  test('config template includes claude_md_path', () => {
    const templatePath = path.join(__dirname, '..', 'gsd-core', 'templates', 'config.json');
    const template = JSON.parse(fs.readFileSync(templatePath, 'utf-8'));
    assert.strictEqual(template.claude_md_path, './.claude/CLAUDE.md');
  });

  test('config-get claude_md_path returns default value when not set', () => {
    // Create a config.json without claude_md_path
    const configPath = path.join(tmpDir, '.planning', 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({ mode: 'interactive' }), 'utf-8');

    const result = runGsdTools('config-get claude_md_path --default ./CLAUDE.md', tmpDir, isolatedEnv({ home }));
    assert.ok(result.success, `Expected success but got error: ${result.error}`);
    assert.strictEqual(JSON.parse(result.output), './CLAUDE.md');
  });

  test('config-set claude_md_path works', () => {
    const configPath = path.join(tmpDir, '.planning', 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({ mode: 'interactive' }), 'utf-8');

    const setResult = runGsdTools('config-set claude_md_path .claude/CLAUDE.md', tmpDir, isolatedEnv({ home }));
    assert.ok(setResult.success, `Expected success but got error: ${setResult.error}`);

    const getResult = runGsdTools('config-get claude_md_path', tmpDir, isolatedEnv({ home }));
    assert.ok(getResult.success, `Expected success but got error: ${getResult.error}`);
    assert.strictEqual(JSON.parse(getResult.output), '.claude/CLAUDE.md');
  });

  test('buildNewProjectConfig includes claude_md_path default', () => {
    // Use config-new-project which calls buildNewProjectConfig
    const result = runGsdTools('config-new-project', tmpDir, homeSandboxEnv(tmpDir));
    assert.ok(result.success, `Expected success but got error: ${result.error}`);

    const configPath = path.join(tmpDir, '.planning', 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    assert.strictEqual(config.claude_md_path, './.claude/CLAUDE.md');
  });
});

describe('cmdGenerateClaudeProfile reads claude_md_path from config', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('uses claude_md_path from config when no --output or --global', () => {
    // Set up config with custom claude_md_path
    const configPath = path.join(tmpDir, '.planning', 'config.json');
    const customPath = '.claude/CLAUDE.md';
    fs.writeFileSync(configPath, JSON.stringify({ claude_md_path: customPath }), 'utf-8');

    // Create the target directory
    fs.mkdirSync(path.join(tmpDir, '.claude'), { recursive: true });

    // Create a minimal analysis file
    const analysisPath = path.join(tmpDir, '.planning', 'analysis.json');
    const analysis = {
      dimensions: {
        communication_style: { rating: 'terse-direct', confidence: 'HIGH' },
      },
      data_source: 'test',
    };
    fs.writeFileSync(analysisPath, JSON.stringify(analysis), 'utf-8');

    const result = runGsdTools(
      ['generate-claude-profile', '--analysis', analysisPath],
      tmpDir,
      isolatedEnv({ home })
    );
    assert.ok(result.success, `Expected success but got error: ${result.error}`);

    const parsed = JSON.parse(result.output);
    const realTmpDir = fs.realpathSync(tmpDir);
    const expectedPath = path.join(realTmpDir, customPath);
    assert.strictEqual(parsed.claude_md_path, expectedPath);
    assert.ok(fs.existsSync(expectedPath), `Expected file at ${expectedPath}`);
  });

  test('--output flag overrides claude_md_path from config', () => {
    // Set up config with custom claude_md_path
    const configPath = path.join(tmpDir, '.planning', 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({ claude_md_path: '.claude/CLAUDE.md' }), 'utf-8');

    // Create analysis file
    const analysisPath = path.join(tmpDir, '.planning', 'analysis.json');
    const analysis = {
      dimensions: {
        communication_style: { rating: 'terse-direct', confidence: 'HIGH' },
      },
      data_source: 'test',
    };
    fs.writeFileSync(analysisPath, JSON.stringify(analysis), 'utf-8');

    const outputFile = 'custom-output.md';
    const result = runGsdTools(
      ['generate-claude-profile', '--analysis', analysisPath, '--output', outputFile],
      tmpDir,
      isolatedEnv({ home })
    );
    assert.ok(result.success, `Expected success but got error: ${result.error}`);

    const parsed = JSON.parse(result.output);
    const realTmpDir = fs.realpathSync(tmpDir);
    assert.strictEqual(parsed.claude_md_path, path.join(realTmpDir, outputFile));
  });
});

describe('cmdGenerateClaudeMd reads claude_md_path from config', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
    // Create minimal project files so generate-claude-md has something to read
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'PROJECT.md'),
      ['# Test Project', '', 'A test project.'].join('\n'),
      'utf-8'
    );
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('uses claude_md_path from config when no --output', () => {
    // Set up config with custom claude_md_path
    const configPath = path.join(tmpDir, '.planning', 'config.json');
    const customPath = '.claude/CLAUDE.md';
    fs.writeFileSync(configPath, JSON.stringify({ claude_md_path: customPath }), 'utf-8');

    // Create the target directory
    fs.mkdirSync(path.join(tmpDir, '.claude'), { recursive: true });

    const result = runGsdTools('generate-claude-md', tmpDir, isolatedEnv({ home }));
    assert.ok(result.success, `Expected success but got error: ${result.error}`);

    const parsed = JSON.parse(result.output);
    const realTmpDir = fs.realpathSync(tmpDir);
    const expectedPath = path.join(realTmpDir, customPath);
    assert.strictEqual(parsed.claude_md_path, expectedPath);
    assert.ok(fs.existsSync(expectedPath), `Expected file at ${expectedPath}`);
  });

  test('--output flag overrides claude_md_path from config', () => {
    // Set up config with custom claude_md_path
    const configPath = path.join(tmpDir, '.planning', 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({ claude_md_path: '.claude/CLAUDE.md' }), 'utf-8');

    const outputFile = 'my-custom.md';
    const result = runGsdTools(['generate-claude-md', '--output', outputFile], tmpDir, isolatedEnv({ home }));
    assert.ok(result.success, `Expected success but got error: ${result.error}`);

    const parsed = JSON.parse(result.output);
    const realTmpDir = fs.realpathSync(tmpDir);
    assert.strictEqual(parsed.claude_md_path, path.join(realTmpDir, outputFile));
  });

  test('defaults to .claude/CLAUDE.md when config has no claude_md_path (#1098)', () => {
    // Set up config without claude_md_path
    const configPath = path.join(tmpDir, '.planning', 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({ mode: 'interactive' }), 'utf-8');

    const result = runGsdTools('generate-claude-md', tmpDir, isolatedEnv({ home }));
    assert.ok(result.success, `Expected success but got error: ${result.error}`);

    const parsed = JSON.parse(result.output);
    const realTmpDir = fs.realpathSync(tmpDir);
    assert.strictEqual(parsed.claude_md_path, path.join(realTmpDir, '.claude', 'CLAUDE.md'));
  });
});

describe('#7037: link-mode imports resolve from the instruction file', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'PROJECT.md'),
      '# Demo Project\n\n## What This Is\n\nA demo project for the link-mode import path.\n',
      'utf-8'
    );
    fs.mkdirSync(path.join(tmpDir, '.planning', 'codebase'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'codebase', 'STACK.md'),
      '# Technology Stack\n\n## Languages\n\n- Kotlin 2.4\n',
      'utf-8'
    );
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  function writeConfig(config) {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), JSON.stringify(config), 'utf-8');
  }

  function generate(args) {
    const result = runGsdTools(['generate-claude-md', ...args], tmpDir, isolatedEnv({ home }));
    assert.ok(result.success, `Expected success but got error: ${result.error}`);
    return JSON.parse(result.output);
  }

  // `gsd_run` refuses a target with `..`, so such an output goes through `gsd_exec` (#7875).
  function generateWithExec(args) {
    const result = runInProcessSync(() => require(TOOLS_PATH).main(Date.now(), 'gsd_exec'), {
      argv: ['generate-claude-md', ...args],
      cwd: tmpDir,
      env: { ...process.env, ...isolatedEnv({ home }) },
      scriptPath: EXEC_PATH,
    });
    assert.strictEqual(result.exitCode, 0, result.stderr);
    return JSON.parse(result.stdout);
  }

  function importLines(file) {
    return splitLines(fs.readFileSync(file, 'utf-8')).filter((line) => line.startsWith('@'));
  }

  // Claude Code resolves an `@` import from the real directory of the file that holds it.
  function assertImportsResolve(file) {
    for (const line of importLines(file)) {
      const target = path.resolve(fs.realpathSync.native(path.dirname(file)), line.slice(1).replace(/\\ /g, ' '));
      assert.ok(fs.existsSync(target), `${line} in ${file} does not resolve to an existing file`);
    }
  }

  function sectionOf(content, name) {
    const start = content.indexOf(`<!-- GSD:${name}-start`);
    const end = content.indexOf(`<!-- GSD:${name}-end -->`);
    assert.ok(start !== -1 && end > start, `no ${name} section`);
    return content.slice(start, end);
  }

  function sectionImports(file, name) {
    return splitLines(sectionOf(fs.readFileSync(file, 'utf-8'), name)).filter((line) => line.startsWith('@'));
  }

  // A `.claude/CLAUDE.md` as the generator wrote it in link mode before #7037 was fixed:
  // a fresh run with its two link imports put back to the project-root-relative form,
  // so every other section is today's generator text.
  function writeRootRelativeLinkFile(output) {
    generate(['--output', output]);
    const content = fs.readFileSync(output, 'utf-8');
    const rootRelative = content.replace(/^@\.\.\/\.planning\//gm, '@.planning/');
    assert.deepStrictEqual(importLines(output), ['@../.planning/PROJECT.md', '@../.planning/codebase/STACK.md']);
    fs.writeFileSync(output, rootRelative, 'utf-8');
    assert.deepStrictEqual(importLines(output), ['@.planning/PROJECT.md', '@.planning/codebase/STACK.md']);
  }

  test('#7037: the default .claude/CLAUDE.md imports ../.planning and --auto then changes nothing', () => {
    writeConfig({ claude_md_assembly: { mode: 'link' } });
    const parsed = generate([]);
    const output = parsed.claude_md_path;
    assert.deepStrictEqual(importLines(output), ['@../.planning/PROJECT.md', '@../.planning/codebase/STACK.md']);
    assertImportsResolve(output);

    const before = fs.readFileSync(output);
    const auto = generate(['--auto']);
    assert.deepStrictEqual(auto.sections_skipped, []);
    assert.ok(fs.readFileSync(output).equals(before), '--auto changed the file it had just generated');
  });

  test('#7037: --auto regenerates link sections holding the project-root-relative import earlier versions wrote', () => {
    writeConfig({ claude_md_assembly: { mode: 'link' } });
    const output = path.join(fs.realpathSync(tmpDir), '.claude', 'CLAUDE.md');

    writeRootRelativeLinkFile(output);
    const auto = generate(['--auto']);
    assert.ok(!auto.sections_skipped.includes('project'), 'the project section was skipped as hand-edited');
    assert.ok(!auto.sections_skipped.includes('stack'), 'the stack section was skipped as hand-edited');
    assert.deepStrictEqual(importLines(output), ['@../.planning/PROJECT.md', '@../.planning/codebase/STACK.md']);
    assertImportsResolve(output);
    const regenerated = fs.readFileSync(output);

    writeRootRelativeLinkFile(output);
    generate([]);
    assert.ok(regenerated.equals(fs.readFileSync(output)), '--auto wrote other bytes than a run without --auto');
  });

  test('#7037: --auto also regenerates the earlier import in a file with CRLF line endings', () => {
    writeConfig({ claude_md_assembly: { mode: 'link' } });
    const output = path.join(fs.realpathSync(tmpDir), '.claude', 'CLAUDE.md');

    writeRootRelativeLinkFile(output);
    fs.writeFileSync(output, splitLines(fs.readFileSync(output, 'utf-8')).join('\r\n'), 'utf-8');
    const auto = generate(['--auto']);
    assert.ok(!auto.sections_skipped.includes('project'), 'the project section was skipped as hand-edited');
    assert.ok(!auto.sections_skipped.includes('stack'), 'the stack section was skipped as hand-edited');
    assert.deepStrictEqual(importLines(output), ['@../.planning/PROJECT.md', '@../.planning/codebase/STACK.md']);
  });

  test('#7037: a nested claude_md_path imports ../../.planning', () => {
    writeConfig({ claude_md_path: 'team/agents/CLAUDE.md', claude_md_assembly: { mode: 'link' } });
    const output = generate([]).claude_md_path;
    assert.strictEqual(output, path.join(fs.realpathSync(tmpDir), 'team', 'agents', 'CLAUDE.md'));
    assert.deepStrictEqual(importLines(output), ['@../../.planning/PROJECT.md', '@../../.planning/codebase/STACK.md']);
    assertImportsResolve(output);
  });

  test('#7037: an absolute claude_md_path inside the project imports from its own directory', () => {
    const configured = path.join(fs.realpathSync(tmpDir), '.claude', 'CLAUDE.md');
    writeConfig({ claude_md_path: configured, claude_md_assembly: { mode: 'link' } });
    const output = generate([]).claude_md_path;
    assert.strictEqual(output, configured);
    assert.deepStrictEqual(importLines(output), ['@../.planning/PROJECT.md', '@../.planning/codebase/STACK.md']);
    assertImportsResolve(output);
  });

  test('#7037: an --output through a symlinked spelling of the project imports from its own directory', () => {
    writeConfig({ claude_md_assembly: { mode: 'link' } });
    const linkParent = createTempProject();
    try {
      const linkedRoot = path.join(linkParent, 'linked');
      fs.symlinkSync(fs.realpathSync(tmpDir), linkedRoot, 'junction');
      const output = path.join(linkedRoot, '.claude', 'CLAUDE.md');
      generate(['--output', output]);
      assert.deepStrictEqual(importLines(output), ['@../.planning/PROJECT.md', '@../.planning/codebase/STACK.md']);
      assertImportsResolve(output);
    } finally {
      cleanup(linkParent);
    }
  });

  test('#7037: a symlinked .claude directory imports from its real directory', () => {
    writeConfig({ claude_md_assembly: { mode: 'link' } });
    const target = path.join(fs.realpathSync(tmpDir), 'config', 'claude');
    fs.mkdirSync(target, { recursive: true });
    fs.symlinkSync(target, path.join(tmpDir, '.claude'), 'junction');
    const output = generate([]).claude_md_path;
    assert.deepStrictEqual(importLines(output), [
      '@../../.planning/PROJECT.md',
      '@../../.planning/codebase/STACK.md',
    ]);
    assertImportsResolve(output);
  });

  test('#7037: a .claude link to a directory outside the project imports back into the project', () => {
    writeConfig({ claude_md_assembly: { mode: 'link' } });
    const outside = createTempProject();
    try {
      fs.symlinkSync(fs.realpathSync(outside), path.join(tmpDir, '.claude'), 'junction');
      const output = generate([]).claude_md_path;
      const fromTarget = (doc) =>
        '@' +
        path
          .relative(fs.realpathSync.native(outside), path.join(fs.realpathSync.native(tmpDir), '.planning', doc))
          .split(path.sep)
          .join('/');
      assert.deepStrictEqual(importLines(output), [fromTarget('PROJECT.md'), fromTarget(path.join('codebase', 'STACK.md'))]);
      assertImportsResolve(output);
    } finally {
      cleanup(outside);
    }
  });

  test('#7037: an absolute output with .. after a symlinked directory imports from where the file lands', () => {
    writeConfig({ claude_md_assembly: { mode: 'link' } });
    const real = fs.realpathSync.native(tmpDir);
    fs.mkdirSync(path.join(tmpDir, 'other', 'a', 'leaf'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'deep'));
    fs.symlinkSync(path.join(real, 'other', 'a', 'leaf'), path.join(tmpDir, 'deep', 'link'), 'junction');
    const spelled = [real, 'deep', 'link', '..', 'CLAUDE.md'].join(path.sep);
    const output = generateWithExec(['--output', spelled]).claude_md_path;
    // Windows resolves `..` in a path before it follows the link, so there the file lands beside the link.
    const windows = process.platform === 'win32';
    const up = windows ? '../' : '../../';
    assert.strictEqual(fs.realpathSync.native(output), path.join(real, ...(windows ? ['deep'] : ['other', 'a']), 'CLAUDE.md'));
    assert.deepStrictEqual(importLines(output), [`@${up}.planning/PROJECT.md`, `@${up}.planning/codebase/STACK.md`]);
    assertImportsResolve(output);
  });

  test('#7037: an output through a link from outside the project imports from where the file lands', () => {
    writeConfig({ claude_md_assembly: { mode: 'link' } });
    const linkParent = createTempProject();
    try {
      fs.mkdirSync(path.join(tmpDir, 'sub'));
      const link = path.join(linkParent, 'into');
      fs.symlinkSync(path.join(fs.realpathSync.native(tmpDir), 'sub'), link, 'junction');
      const output = path.join(link, 'CLAUDE.md');
      generate(['--output', output]);
      assert.deepStrictEqual(importLines(output), ['@../.planning/PROJECT.md', '@../.planning/codebase/STACK.md']);
      assertImportsResolve(output);
    } finally {
      cleanup(linkParent);
    }
  });

  // Windows resolves `..` in a path before it follows the link, so there the file lands outside the project.
  test('#7037: an output that leaves the project as written but lands inside imports from there', { skip: process.platform === 'win32' }, () => {
    writeConfig({ claude_md_assembly: { mode: 'link' } });
    const real = fs.realpathSync.native(tmpDir);
    fs.mkdirSync(path.join(tmpDir, 'a', 'b', 'c'), { recursive: true });
    fs.symlinkSync(path.join(real, 'a', 'b', 'c'), path.join(tmpDir, 'link'));
    // The second path also crosses a directory that does not exist yet.
    for (const [name, ...start] of [['x', 'link'], ['y', 'new', '..', 'link']]) {
      generateWithExec(['--output', [real, ...start, '..', '..', name, 'CLAUDE.md'].join(path.sep)]);
      const landed = path.join(tmpDir, 'a', name, 'CLAUDE.md');
      assert.deepStrictEqual(importLines(landed), ['@../../.planning/PROJECT.md', '@../../.planning/codebase/STACK.md']);
      assertImportsResolve(landed);
    }
  });

  test('#7037: an import that climbs through a directory with a space escapes the space', () => {
    const parent = createTempProject();
    try {
      const project = path.join(fs.realpathSync.native(parent), 'my project');
      fs.mkdirSync(path.join(project, '.planning', 'codebase'), { recursive: true });
      for (const doc of ['PROJECT.md', path.join('codebase', 'STACK.md')]) {
        fs.copyFileSync(path.join(tmpDir, '.planning', doc), path.join(project, '.planning', doc));
      }
      fs.writeFileSync(
        path.join(project, '.planning', 'config.json'),
        JSON.stringify({ claude_md_assembly: { mode: 'link' } }),
        'utf-8'
      );
      const outside = path.join(fs.realpathSync.native(parent), 'shared');
      fs.mkdirSync(outside);
      fs.symlinkSync(outside, path.join(project, '.claude'), 'junction');
      const result = runGsdTools(['generate-claude-md'], project, isolatedEnv({ home }));
      assert.ok(result.success, `Expected success but got error: ${result.error}`);
      const output = JSON.parse(result.output).claude_md_path;
      assert.deepStrictEqual(importLines(output), [
        '@../my\\ project/.planning/PROJECT.md',
        '@../my\\ project/.planning/codebase/STACK.md',
      ]);
      assertImportsResolve(output);
    } finally {
      cleanup(parent);
    }
  });

  test('#7037: a per-block link imports the stack document it was generated from', () => {
    writeConfig({ claude_md_assembly: { mode: 'embed', blocks: { stack: 'link' } } });
    const output = generate([]).claude_md_path;
    assert.deepStrictEqual(importLines(output), ['@../.planning/codebase/STACK.md']);
    assertImportsResolve(output);

    cleanup(path.join(tmpDir, '.planning', 'codebase'));
    fs.mkdirSync(path.join(tmpDir, '.planning', 'research'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'research', 'STACK.md'),
      '# Technology Stack\n\n## Languages\n\n- Kotlin 2.4\n',
      'utf-8'
    );
    cleanup(output);
    generate([]);
    assert.deepStrictEqual(importLines(output), ['@../.planning/research/STACK.md']);
    assertImportsResolve(output);
  });

  test('#7037: the copilot instruction file imports from .github', () => {
    writeConfig({ runtime: 'copilot', claude_md_assembly: { mode: 'link' } });
    const output = generate([]).claude_md_path;
    assert.strictEqual(output, path.join(fs.realpathSync(tmpDir), '.github', 'copilot-instructions.md'));
    assert.deepStrictEqual(importLines(output), ['@../.planning/PROJECT.md', '@../.planning/codebase/STACK.md']);
    assertImportsResolve(output);
  });

  test('#7037: every link import resolves from wherever in the project the file is written', () => {
    const documents = {
      project: ['.planning/PROJECT.md', '# Demo\n\n## What This Is\n\nA demo.\n'],
      stack: ['.planning/codebase/STACK.md', '# Technology Stack\n\n- Kotlin\n'],
      conventions: ['.planning/codebase/CONVENTIONS.md', '# Conventions\n\n- Small functions\n'],
      architecture: ['.planning/codebase/ARCHITECTURE.md', '# Architecture\n\n- Layers\n'],
    };
    const name = fc
      .string({ unit: fc.constantFrom('a', 'z', '0', '7', '-', '_', ' ', 'é'), minLength: 1, maxLength: 6 })
      .filter((s) => s.trim() === s);
    const segment = fc.tuple(fc.boolean(), name).map(([dotted, s]) => (dotted ? `.${s}` : s));
    const location = fc.record({
      dirs: fc.oneof(
        fc.array(segment, { maxLength: 3 }),
        fc.array(segment, { maxLength: 2 }).map((dirs) => ['.planning', ...dirs])
      ),
      file: name.map((s) => `${s}.md`),
      viaOutput: fc.boolean(),
      absolute: fc.boolean(),
      perBlock: fc.boolean(),
      present: fc.record({ project: fc.boolean(), stack: fc.boolean(), conventions: fc.boolean(), architecture: fc.boolean() }),
    });

    fc.assert(
      fc.property(location, (loc) => {
        const dir = createTempProject();
        try {
          const root = fs.realpathSync(dir);
          const output = path.join(root, ...loc.dirs, loc.file);
          // A case-insensitive file system would write the output over a source document.
          fc.pre(Object.values(documents).every(([doc]) => path.join(root, doc).toLowerCase() !== output.toLowerCase()));
          for (const [section, [doc, content]] of Object.entries(documents)) {
            if (!loc.present[section]) continue;
            fs.mkdirSync(path.dirname(path.join(root, doc)), { recursive: true });
            fs.writeFileSync(path.join(root, doc), content, 'utf-8');
          }
          const target = loc.absolute ? output : [...loc.dirs, loc.file].join('/');
          const config = {
            claude_md_assembly: loc.perBlock
              ? { mode: 'embed', blocks: { project: 'link', stack: 'link', conventions: 'link', architecture: 'link' } }
              : { mode: 'link' },
          };
          if (!loc.viaOutput) config.claude_md_path = target;
          fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify(config), 'utf-8');
          const run = (extra) => {
            const args = ['generate-claude-md', ...(loc.viaOutput ? ['--output', target] : []), ...extra];
            const result = runGsdTools(args, dir, isolatedEnv({ home }));
            assert.ok(result.success, `Expected success but got error: ${result.error}`);
            return JSON.parse(result.output);
          };

          assert.strictEqual(run([]).claude_md_path, output);
          for (const [section, [doc]] of Object.entries(documents)) {
            const imports = sectionImports(output, section);
            if (!loc.present[section]) {
              assert.deepStrictEqual(imports, [], `${section} has no source document but imports one`);
              continue;
            }
            assert.strictEqual(imports.length, 1, `${section} has ${imports.length} import lines`);
            const [line] = imports;
            assert.ok(!line.includes('\\'), `${line} holds a backslash`);
            assert.strictEqual(path.resolve(path.dirname(output), line.slice(1)), path.join(root, doc), `${line} misses ${doc}`);
            if (loc.dirs.length === 0) assert.strictEqual(line, `@${doc}`);
          }

          const before = fs.readFileSync(output);
          assert.deepStrictEqual(run(['--auto']).sections_skipped, []);
          assert.ok(fs.readFileSync(output).equals(before), '--auto changed the file it had just generated');
        } finally {
          cleanup(dir);
        }
      }),
      { numRuns: 50 }
    );
  });

  test('#7037: a CLAUDE.md at the project root keeps @.planning imports', () => {
    writeConfig({ claude_md_path: './CLAUDE.md', claude_md_assembly: { mode: 'link' } });
    const output = generate([]).claude_md_path;
    assert.deepStrictEqual(importLines(output), ['@.planning/PROJECT.md', '@.planning/codebase/STACK.md']);
  });

  test('#7037: a root CLAUDE.md that is a symlink keeps @.planning imports', { skip: process.platform === 'win32' }, () => {
    writeConfig({ claude_md_path: './CLAUDE.md', claude_md_assembly: { mode: 'link' } });
    fs.mkdirSync(path.join(tmpDir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.claude', 'CLAUDE.md'), '', 'utf-8');
    fs.symlinkSync(path.join('.claude', 'CLAUDE.md'), path.join(tmpDir, 'CLAUDE.md'));
    const output = generate(['--force']).claude_md_path;
    assert.deepStrictEqual(importLines(output), ['@.planning/PROJECT.md', '@.planning/codebase/STACK.md']);
    assertImportsResolve(output);
  });

  test('#7037: an output outside the project keeps @.planning imports', () => {
    writeConfig({ claude_md_assembly: { mode: 'link' } });
    const elsewhere = createTempProject();
    const sibling = path.join(path.dirname(fs.realpathSync(tmpDir)), `${path.basename(tmpDir)}-sibling`);
    try {
      const outside = path.join(fs.realpathSync(elsewhere), 'CLAUDE.md');
      generate(['--output', outside]);
      assert.deepStrictEqual(importLines(outside), ['@.planning/PROJECT.md', '@.planning/codebase/STACK.md']);

      writeConfig({ claude_md_path: `../${path.basename(sibling)}/CLAUDE.md`, claude_md_assembly: { mode: 'link' } });
      const output = generate([]).claude_md_path;
      assert.strictEqual(output, path.join(sibling, 'CLAUDE.md'));
      assert.deepStrictEqual(importLines(output), ['@.planning/PROJECT.md', '@.planning/codebase/STACK.md']);

      // An absolute path that leaves the project through `..` is written as given.
      const spelled = [fs.realpathSync.native(tmpDir), '..', path.basename(sibling), 'AGENTS.md'].join(path.sep);
      generateWithExec(['--output', spelled]);
      assert.deepStrictEqual(importLines(path.join(sibling, 'AGENTS.md')), ['@.planning/PROJECT.md', '@.planning/codebase/STACK.md']);
    } finally {
      cleanup(elsewhere);
      cleanup(sibling);
    }
  });

  test('#7037: embed mode writes no import, at the default and at a nested path', () => {
    for (const config of [{}, { claude_md_path: 'team/agents/CLAUDE.md' }]) {
      writeConfig(config);
      const output = generate([]).claude_md_path;
      const content = fs.readFileSync(output, 'utf-8');
      assert.deepStrictEqual(importLines(output), []);
      assert.ok(content.includes('A demo project for the link-mode import path.'), 'the project text is not embedded');
      assert.ok(content.includes('- Kotlin 2.4'), 'the stack text is not embedded');
    }
  });

  test('#7037: --auto skips a link section with a hand-added line or another import', () => {
    writeConfig({ claude_md_assembly: { mode: 'link' } });
    const output = generate([]).claude_md_path;
    const [stackImport] = sectionImports(output, 'stack');
    const generated = fs.readFileSync(output, 'utf-8');

    fs.writeFileSync(output, generated.replace(stackImport, `${stackImport}\nKeep the stack notes short.`), 'utf-8');
    assert.deepStrictEqual(generate(['--auto']).sections_skipped, ['stack']);
    assert.ok(fs.readFileSync(output, 'utf-8').includes(`${stackImport}\nKeep the stack notes short.`));

    const [projectImport] = sectionImports(output, 'project');
    fs.writeFileSync(output, generated.replace(projectImport, '@docs/other.md'), 'utf-8');
    assert.deepStrictEqual(generate(['--auto']).sections_skipped, ['project']);
    assert.deepStrictEqual(sectionImports(output, 'project'), ['@docs/other.md']);
  });

  test('#7037: link mode embeds the fallback of a section without its source document', () => {
    writeConfig({ claude_md_assembly: { mode: 'link' } });
    cleanup(path.join(tmpDir, '.planning', 'codebase'));
    const parsed = generate([]);
    assert.ok(parsed.sections_fallback.includes('stack'));
    assert.deepStrictEqual(sectionImports(parsed.claude_md_path, 'stack'), []);
  });
});
