// allow-test-rule: source-text-is-the-product
// Reads .md/.json/.yml product files whose deployed text IS what the
// runtime loads — testing text content tests the deployed contract.

/**
 * CLAUDE.md generation and new-project workflow tests
 */

const { test, describe, beforeEach, afterEach } = require('node:test');

// #5017: pinned GSD_HOME (next to HOME) is put back after each test so it never leaks into the next one.
const __ORIG_GSD_HOME = process.env.GSD_HOME;
require('node:test').afterEach(() => {
  if (__ORIG_GSD_HOME === undefined) delete process.env.GSD_HOME;
  else process.env.GSD_HOME = __ORIG_GSD_HOME;
});
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runGsdTools, createTempDir, createTempProject, cleanup } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');

// A home folder of its own, never the project: `gsd_run` keeps the files of a home below a temp
// folder out of the temp exception (#7875).
let home;
beforeEach(() => { home = createTempDir('gsd-home-'); });
afterEach(() => { cleanup(home); });

describe('generate-claude-md', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('creates CLAUDE.md with workflow enforcement section', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'PROJECT.md'),
      '# Test Project\n\n## What This Is\n\nA small test project.\n'
    );

    const result = runGsdTools('generate-claude-md', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.action, 'created');
    assert.strictEqual(output.sections_total, 6);
    assert.ok(output.sections_generated.includes('workflow'));

    const claudePath = path.join(tmpDir, '.claude', 'CLAUDE.md');
    const content = fs.readFileSync(claudePath, 'utf-8');
    assert.ok(content.includes('## GSD Workflow Enforcement'));
    // #3584: generated CLAUDE.md must emit the runtime-routable hyphen-form
    // (Claude/Cursor/OpenCode/Kilo etc.); the legacy colon form is no longer
    // dispatched by current skill installs.
    // #5036: /gsd-fast is listed ahead of /gsd-quick as the lightest entry
    // point — a trivial task inline, no subagents, no PLAN.md.
    assert.ok(content.includes('/gsd-fast'));
    assert.ok(content.includes('/gsd-quick'));
    assert.ok(content.includes('/gsd-debug'));
    assert.ok(content.includes('/gsd-execute-phase'));
    assert.ok(!content.includes('/gsd:fast'));
    assert.ok(!content.includes('/gsd:quick'));
    assert.ok(!content.includes('/gsd:execute-phase'));
    assert.ok(
      content.indexOf('/gsd-fast') < content.indexOf('/gsd-quick'),
      '/gsd-fast must precede /gsd-quick in the entry-point list'
    );
    assert.ok(content.includes('Do not make direct repo edits outside a GSD workflow'));
  });

  test('adds workflow enforcement section when force-updating an existing marker-less CLAUDE.md', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'PROJECT.md'),
      '# Test Project\n\n## What This Is\n\nA small test project.\n'
    );
    // #1098: a hand-crafted file (no GSD markers) is only overwritten with --force.
    fs.mkdirSync(path.join(tmpDir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.claude', 'CLAUDE.md'), '## Local Notes\n\nKeep this intro.\n');

    const result = runGsdTools('generate-claude-md --force', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.action, 'updated');

    const content = fs.readFileSync(path.join(tmpDir, '.claude', 'CLAUDE.md'), 'utf-8');
    assert.ok(content.includes('## Local Notes'));
    assert.ok(content.includes('## GSD Workflow Enforcement'));
  });

  test('#1098: does NOT clobber an existing marker-less CLAUDE.md without --force', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'PROJECT.md'),
      '# Test Project\n\n## What This Is\n\nA small test project.\n'
    );
    const handCrafted = '## My Hand-Crafted Instructions\n\nDo exactly what I say.\n';
    fs.mkdirSync(path.join(tmpDir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.claude', 'CLAUDE.md'), handCrafted);

    const result = runGsdTools('generate-claude-md', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.action, 'skipped', 'must skip a hand-crafted file without --force');

    const content = fs.readFileSync(path.join(tmpDir, '.claude', 'CLAUDE.md'), 'utf-8');
    assert.strictEqual(content, handCrafted, 'hand-crafted file must be left byte-identical');
    assert.ok(!content.includes('## GSD Workflow Enforcement'), 'GSD sections must NOT be injected');
  });

  test('#1098: updates an existing GSD-managed CLAUDE.md (has markers) without --force', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'PROJECT.md'),
      '# Test Project\n\n## What This Is\n\nA small test project.\n'
    );
    // First generation creates a GSD-managed file (with markers).
    const first = runGsdTools('generate-claude-md', tmpDir);
    assert.ok(first.success, `Command failed: ${first.error}`);
    assert.strictEqual(JSON.parse(first.output).action, 'created');

    // Re-running updates it in place — markers present, so no --force needed.
    const second = runGsdTools('generate-claude-md', tmpDir);
    assert.ok(second.success, `Command failed: ${second.error}`);
    assert.strictEqual(JSON.parse(second.output).action, 'updated');
  });

  test('#1098: defaults the Claude-runtime output to .claude/CLAUDE.md (not repo root)', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'PROJECT.md'),
      '# Test Project\n\n## What This Is\n\nA small test project.\n'
    );
    const result = runGsdTools('generate-claude-md', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    assert.ok(
      output.claude_md_path.replace(/\\/g, '/').endsWith('/.claude/CLAUDE.md'),
      `default output must be .claude/CLAUDE.md; got ${output.claude_md_path}`
    );
    assert.ok(!fs.existsSync(path.join(tmpDir, 'CLAUDE.md')), 'must NOT create a repo-root CLAUDE.md');
    assert.ok(fs.existsSync(path.join(tmpDir, '.claude', 'CLAUDE.md')), 'must create .claude/CLAUDE.md');
  });

  test('copies fenced blocks of PROJECT.md unchanged (#7119)', () => {
    const blocks = [
      '```bash\n# build the service\n./gradlew build\n# run the tests\n./gradlew test\n```',
      '```yaml\nnode:\n  - 22\n  - 24\nos: linux\n```',
    ];
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'PROJECT.md'),
      `# Demo Project\n\n## What This Is\n\nA demo service.\n\n## Constraints\n\nBuild and test with:\n\n${blocks[0]}\n\nCI matrix:\n\n${blocks[1]}\n`
    );
    const claudePath = path.join(tmpDir, '.claude', 'CLAUDE.md');
    for (const run of ['first write', 'rewrite over the prior document']) {
      const result = runGsdTools('generate-claude-md', tmpDir);
      assert.ok(result.success, `Command failed: ${result.error}`);
      const content = fs.readFileSync(claudePath, 'utf-8');
      for (const block of blocks) assert.ok(content.includes(block), `${run}: block changed in\n${content}`);
    }
  });
});

describe('new-project workflow includes CLAUDE.md generation', () => {
  const workflowPath = path.join(__dirname, '..', 'gsd-core', 'workflows', 'new-project.md');
  const commandsPath = path.join(__dirname, '..', 'docs', 'COMMANDS.md');

  test('new-project workflow generates instruction file before final commit', () => {
    const content = fs.readFileSync(workflowPath, 'utf-8');
    assert.ok(content.includes('generate-claude-md'));
    // Codex fix: workflow now uses $INSTRUCTION_FILE (AGENTS.md for Codex, CLAUDE.md otherwise)
    assert.ok(
      content.includes('--files "{roadmap_path}" "{state_path}" "{requirements_path}" "$INSTRUCTION_FILE"'),
      'final roadmap commit should stage ROADMAP, STATE, REQUIREMENTS, and instruction file'
    );
  });

  test('new-project artifacts reference instruction file variable', () => {
    const workflowContent = fs.readFileSync(workflowPath, 'utf-8');
    const commandsContent = fs.readFileSync(commandsPath, 'utf-8');

    // Codex fix: hardcoded CLAUDE.md replaced with $INSTRUCTION_FILE variable
    assert.ok(workflowContent.includes('| Project guide  | `$INSTRUCTION_FILE`'));
    assert.ok(workflowContent.includes('- `$INSTRUCTION_FILE`'));
    assert.ok(commandsContent.includes('`CLAUDE.md`'));
  });
});

describe('generate-claude-md skills section', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'PROJECT.md'),
      '# Test Project\n\n## What This Is\n\nA test project.\n'
    );
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('includes skills fallback when no skills directories exist', () => {
    const result = runGsdTools('generate-claude-md', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.ok(output.sections_fallback.includes('skills'));

    const content = fs.readFileSync(path.join(tmpDir, '.claude', 'CLAUDE.md'), 'utf-8');
    assert.ok(content.includes('<!-- GSD:skills-start'));
    assert.ok(content.includes('<!-- GSD:skills-end -->'));
    assert.ok(content.includes('No project skills found. Add skills to any of'));
  });

  test('discovers skills from .claude/skills/ directory', () => {
    const skillDir = path.join(tmpDir, '.claude', 'skills', 'api-payments');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: api-payments\ndescription: Payment gateway integration.\n---\n\n# API Payments\n'
    );

    const result = runGsdTools('generate-claude-md', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.ok(output.sections_generated.includes('skills'));
    assert.ok(!output.sections_fallback.includes('skills'));

    const content = fs.readFileSync(path.join(tmpDir, '.claude', 'CLAUDE.md'), 'utf-8');
    assert.ok(content.includes('api-payments'));
    assert.ok(content.includes('Payment gateway integration'));
    assert.ok(content.includes('## Project Skills'));
  });

  test('discovers skills from .agents/skills/ directory', () => {
    const skillDir = path.join(tmpDir, '.agents', 'skills', 'data-sync');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: data-sync\ndescription: ERP synchronization flows.\n---\n\n# Data Sync\n'
    );

    const result = runGsdTools('generate-claude-md', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const content = fs.readFileSync(path.join(tmpDir, '.claude', 'CLAUDE.md'), 'utf-8');
    assert.ok(content.includes('data-sync'));
    assert.ok(content.includes('ERP synchronization flows'));
  });

  test('discovers skills from .codex/skills/ directory and ignores deprecated import-only roots', () => {
    const codexSkillDir = path.join(tmpDir, '.codex', 'skills', 'automation');
    fs.mkdirSync(codexSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexSkillDir, 'SKILL.md'),
      '---\nname: automation\ndescription: Project Codex skill.\n---\n\n# Automation\n'
    );

    const homeDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'gsd-claude-skills-home-'));
    fs.mkdirSync(path.join(homeDir, '.claude', 'gsd-core', 'skills', 'import-only'), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, '.claude', 'gsd-core', 'skills', 'import-only', 'SKILL.md'),
      '---\nname: import-only\ndescription: Deprecated import-only skill.\n---\n'
    );

    const originalHome = process.env.HOME;
    const originalUserProfile = process.env.USERPROFILE;
    process.env.HOME = homeDir;
    process.env.GSD_HOME = homeDir; // #5017: the defaults store root follows HOME
    process.env.USERPROFILE = homeDir;

    try {
      const result = runGsdTools('generate-claude-md', tmpDir);
      assert.ok(result.success, `Command failed: ${result.error}`);

      const content = fs.readFileSync(path.join(tmpDir, '.claude', 'CLAUDE.md'), 'utf-8');
      assert.ok(content.includes('automation'));
      assert.ok(content.includes('Project Codex skill'));
      assert.ok(!content.includes('import-only'));
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = originalUserProfile;
      cleanup(homeDir);
    }
  });

  test('skips gsd- prefixed skill directories', () => {
    const gsdSkillDir = path.join(tmpDir, '.claude', 'skills', 'gsd-plan-phase');
    const userSkillDir = path.join(tmpDir, '.claude', 'skills', 'my-feature');
    fs.mkdirSync(gsdSkillDir, { recursive: true });
    fs.mkdirSync(userSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(gsdSkillDir, 'SKILL.md'),
      '---\nname: gsd-plan-phase\ndescription: GSD internal skill.\n---\n'
    );
    fs.writeFileSync(
      path.join(userSkillDir, 'SKILL.md'),
      '---\nname: my-feature\ndescription: Custom project skill.\n---\n'
    );

    const result = runGsdTools('generate-claude-md', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const content = fs.readFileSync(path.join(tmpDir, '.claude', 'CLAUDE.md'), 'utf-8');
    assert.ok(!content.includes('gsd-plan-phase'));
    assert.ok(content.includes('my-feature'));
    assert.ok(content.includes('Custom project skill'));
  });

  test('handles multi-line description in frontmatter', () => {
    const skillDir = path.join(tmpDir, '.claude', 'skills', 'complex-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: complex-skill\ndescription: First line of description.\n  Continued on second line.\n  And a third line.\n---\n'
    );

    const result = runGsdTools('generate-claude-md', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const content = fs.readFileSync(path.join(tmpDir, '.claude', 'CLAUDE.md'), 'utf-8');
    assert.ok(content.includes('First line of description'));
    assert.ok(content.includes('Continued on second line'));
    assert.ok(content.includes('And a third line'));
  });

  test('deduplicates skills found in multiple directories', () => {
    // Same skill in both .claude/skills/ and .agents/skills/
    const dir1 = path.join(tmpDir, '.claude', 'skills', 'shared-skill');
    const dir2 = path.join(tmpDir, '.agents', 'skills', 'shared-skill');
    fs.mkdirSync(dir1, { recursive: true });
    fs.mkdirSync(dir2, { recursive: true });
    const skillContent = '---\nname: shared-skill\ndescription: Appears twice.\n---\n';
    fs.writeFileSync(path.join(dir1, 'SKILL.md'), skillContent);
    fs.writeFileSync(path.join(dir2, 'SKILL.md'), skillContent);

    const result = runGsdTools('generate-claude-md', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const content = fs.readFileSync(path.join(tmpDir, '.claude', 'CLAUDE.md'), 'utf-8');
    const matches = content.match(/shared-skill/g);
    // Should appear exactly twice: once in name column, once in path column (single row)
    assert.strictEqual(matches.length, 2);
  });

  test('updates existing skills section on regeneration', () => {
    // First generation — no skills
    runGsdTools('generate-claude-md', tmpDir);
    let content = fs.readFileSync(path.join(tmpDir, '.claude', 'CLAUDE.md'), 'utf-8');
    assert.ok(content.includes('No project skills found'));

    // Add a skill and regenerate
    const skillDir = path.join(tmpDir, '.claude', 'skills', 'new-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: new-skill\ndescription: Just added.\n---\n'
    );

    const result = runGsdTools('generate-claude-md', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    content = fs.readFileSync(path.join(tmpDir, '.claude', 'CLAUDE.md'), 'utf-8');
    assert.ok(!content.includes('No project skills found'));
    assert.ok(content.includes('new-skill'));
    assert.ok(content.includes('Just added'));
  });

  test('skills section appears between architecture and workflow', () => {
    const skillDir = path.join(tmpDir, '.claude', 'skills', 'ordering-test');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: ordering-test\ndescription: Verify section order.\n---\n'
    );

    const result = runGsdTools('generate-claude-md', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const content = fs.readFileSync(path.join(tmpDir, '.claude', 'CLAUDE.md'), 'utf-8');
    const archIdx = content.indexOf('## Architecture');
    const skillsIdx = content.indexOf('## Project Skills');
    const workflowIdx = content.indexOf('## GSD Workflow Enforcement');
    assert.ok(archIdx < skillsIdx, 'Skills section should come after Architecture');
    assert.ok(skillsIdx < workflowIdx, 'Skills section should come before Workflow Enforcement');
  });
});

describe('generate-claude-md --auto keeps only sections edited by hand (#7040)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  const ISSUE_STACK = '# Technology Stack\n\n## Languages\n\n- Kotlin 2.4\n\n## Build\n\n- Gradle 9.9\n';

  function writePlanning(dir, rel, text) {
    const file = path.join(dir, '.planning', rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }

  function generate(dir, flags = '') {
    const result = runGsdTools(`generate-claude-md${flags ? ' ' + flags : ''}`, dir, isolatedEnv({ home }));
    assert.ok(result.success, `Command failed: ${result.error}`);
    return JSON.parse(result.output);
  }

  // A source whose generated section the write persists unchanged: the same outcome on
  // next and with the fix, for the rows that pin behaviour #7040 keeps.
  const PLAIN_STACK = '# Technology Stack\n- Kotlin 2.4\n- Gradle 9.9\n';
  const CONVENTIONS = '# Conventions\n## Naming\n- camelCase for functions\n## Errors\n- typed errors only\n';
  const ARCHITECTURE = '# Architecture\n## Layers\n- api calls core\n```text\napi -> core\n```\n- core owns state\n';
  const PROJECT = '# Demo Project\n\n## What This Is\n\nA demo for the generator.\n';
  const SKILL = '---\nname: demo\ndescription: Demo skill.\n---\n\n# Demo\n';
  const FALLBACK_SENTENCES = {
    project: 'Project not yet initialized.',
    stack: 'Technology stack not yet documented.',
    conventions: 'Conventions not yet established.',
    architecture: 'Architecture not yet mapped.',
    skills: 'No project skills found.',
  };

  function writeSources(dir) {
    writePlanning(dir, 'PROJECT.md', PROJECT);
    writePlanning(dir, 'codebase/STACK.md', ISSUE_STACK);
    writePlanning(dir, 'codebase/CONVENTIONS.md', CONVENTIONS);
    writePlanning(dir, 'codebase/ARCHITECTURE.md', ARCHITECTURE);
    const skill = path.join(dir, '.claude', 'skills', 'demo', 'SKILL.md');
    fs.mkdirSync(path.dirname(skill), { recursive: true });
    fs.writeFileSync(skill, SKILL);
  }

  function useLinkMode(dir) {
    const configPath = path.join(dir, '.planning', 'config.json');
    const config = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf-8')) : {};
    config.claude_md_assembly = { mode: 'link' };
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  }

  const claudePath = (dir) => path.join(dir, '.claude', 'CLAUDE.md');
  const readClaude = (dir) => fs.readFileSync(claudePath(dir), 'utf-8');

  function sectionBody(content, name) {
    const start = content.indexOf(`<!-- GSD:${name}-start`);
    const end = content.indexOf(`<!-- GSD:${name}-end -->`);
    assert.ok(start !== -1 && end > start, `section ${name} has markers`);
    return content.substring(content.indexOf('-->', start) + 3, end);
  }

  function editSection(dir, name, edit) {
    const content = readClaude(dir);
    const body = sectionBody(content, name);
    const at = content.indexOf(body, content.indexOf(`<!-- GSD:${name}-start`));
    fs.writeFileSync(claudePath(dir), content.substring(0, at) + edit(body) + content.substring(at + body.length));
  }

  // The file a run without --auto writes from a copy of the same project: the reference
  // for "regenerated", so no row pins link-mode import paths (#7037) or summary text (#7038).
  function plainRunOfCopy(dir) {
    const copy = createTempDir('gsd-7040-copy-');
    try {
      fs.cpSync(dir, copy, { recursive: true });
      const result = generate(copy);
      return { result, content: readClaude(copy) };
    } finally {
      cleanup(copy);
    }
  }

  test('#7040: an unedited file with the issue\'s STACK.md skips no section under --auto', () => {
    writePlanning(tmpDir, 'codebase/STACK.md', ISSUE_STACK);
    generate(tmpDir);
    const auto = generate(tmpDir, '--auto');
    assert.deepStrictEqual(auto.sections_skipped, []);
    assert.ok(!auto.message.includes('Skipped (manually edited)'), auto.message);
  });

  test('#7040: unedited sections whose headings, lists and fences the write re-spaces are not skipped', () => {
    writeSources(tmpDir);
    generate(tmpDir);
    const auto = generate(tmpDir, '--auto');
    assert.deepStrictEqual(auto.sections_skipped, []);
  });

  for (const mode of ['embed', 'link']) {
    test(`#7040: ${mode} mode regenerates every section that still holds its fallback text once the source exists`, () => {
      if (mode === 'link') useLinkMode(tmpDir);
      const first = generate(tmpDir);
      assert.deepStrictEqual([...first.sections_fallback].sort(), Object.keys(FALLBACK_SENTENCES).sort());
      writeSources(tmpDir);
      const expected = plainRunOfCopy(tmpDir);
      const auto = generate(tmpDir, '--auto');
      assert.deepStrictEqual(auto.sections_skipped, []);
      const content = readClaude(tmpDir);
      for (const sentence of Object.values(FALLBACK_SENTENCES)) {
        assert.ok(!content.includes(sentence), `fallback text left: ${sentence}`);
      }
      assert.strictEqual(content, expected.content);
    });
  }

  test('#7040: a generated file converted to CRLF line endings skips no section', () => {
    writeSources(tmpDir);
    generate(tmpDir);
    fs.writeFileSync(claudePath(tmpDir), readClaude(tmpDir).replace(/\n/g, '\r\n'));
    const auto = generate(tmpDir, '--auto');
    assert.deepStrictEqual(auto.sections_skipped, []);
  });

  test('#7040: a STACK.md with CRLF line endings skips no section', () => {
    writePlanning(tmpDir, 'codebase/STACK.md', ISSUE_STACK.replace(/\n/g, '\r\n'));
    generate(tmpDir);
    const auto = generate(tmpDir, '--auto');
    assert.deepStrictEqual(auto.sections_skipped, []);
  });

  test('#7040: a file above the 2 MiB prior bound skips only the section edited by hand', () => {
    writePlanning(tmpDir, 'codebase/STACK.md', ISSUE_STACK);
    generate(tmpDir);
    const padding = '# Notes\n\n' + 'Hand-written note line kept above the managed sections.\n'.repeat(40000) + '\n';
    assert.ok(Buffer.byteLength(padding) > 2 * 1024 * 1024);
    fs.writeFileSync(claudePath(tmpDir), padding + readClaude(tmpDir));
    assert.deepStrictEqual(generate(tmpDir, '--auto').sections_skipped, []);
    editSection(tmpDir, 'stack', (body) => body.replace('- Kotlin 2.4', '- Kotlin 2.4\n- hand edit 7040'));
    assert.deepStrictEqual(generate(tmpDir, '--auto').sections_skipped, ['stack']);
    assert.ok(readClaude(tmpDir).includes('- hand edit 7040'));
  });

  test('#7040: an unedited section that holds its persisted form leaves every other byte of the file alone, past 400 re-spaced lines', () => {
    // 410 headings, each followed by a bullet: the write puts a blank line at 820 junctions,
    // more than the 400 line edits within which it re-spaces only what a write changed.
    const bigStack = '# Technology Stack\n' + Array.from({ length: 410 }, (_, i) => `## Area ${i}\n- item ${i}`).join('\n') + '\n';
    writePlanning(tmpDir, 'codebase/STACK.md', bigStack);
    writePlanning(tmpDir, 'codebase/CONVENTIONS.md', CONVENTIONS);
    generate(tmpDir);
    // Text the write must leave alone: a blank line removed under a heading of another section
    // (a junction the scoped write keeps), and hand text above the managed sections whose
    // heading has no blank line after it.
    editSection(tmpDir, 'conventions', (body) => body.replace('## Naming\n\n- camelCase', '## Naming\n- camelCase'));
    const edited = '# Team notes\n- written by hand\n\n' + readClaude(tmpDir);
    fs.writeFileSync(claudePath(tmpDir), edited);
    assert.ok(edited.includes('## Naming\n- camelCase'), 'the hand edit applied');
    const auto = generate(tmpDir, '--auto');
    assert.ok(!auto.sections_skipped.includes('stack'), 'the unedited stack section was skipped');
    assert.strictEqual(readClaude(tmpDir), edited);
  });

  for (const [label, edit] of [
    ['a second empty line under a heading', (body) => body.replace('## Languages\n\n', '## Languages\n\n\n')],
    ['spaces before the first line', (body) => body.replace(/^\n/, '\n  ')],
  ]) {
    test(`#7040: ${label} of a section the write re-spaced does not count as a hand edit`, () => {
      writePlanning(tmpDir, 'codebase/STACK.md', ISSUE_STACK);
      generate(tmpDir);
      editSection(tmpDir, 'stack', edit);
      assert.deepStrictEqual(generate(tmpDir, '--auto').sections_skipped, []);
    });
  }

  test('#7040: an unedited section holding runs of empty lines leaves hand text outside the markers alone', () => {
    // 410 paragraphs three newlines apart: writing the section again would add back more than
    // 400 empty lines, past the scope in which the write re-spaces only what changed.
    const paragraphs = Array.from({ length: 410 }, (_, i) => `Paragraph ${i} of the project.`).join('\n\n\n');
    writePlanning(tmpDir, 'PROJECT.md', `# Demo Project\n\n## What This Is\n\n${paragraphs}\n`);
    generate(tmpDir);
    const edited = '# Team notes\n- written by hand\n\n' + readClaude(tmpDir);
    fs.writeFileSync(claudePath(tmpDir), edited);
    assert.deepStrictEqual(generate(tmpDir, '--auto').sections_skipped, []);
    assert.strictEqual(readClaude(tmpDir), edited);
  });

  test('#7040: an unedited section whose source moved gets the marker of the new source', () => {
    writePlanning(tmpDir, 'research/STACK.md', ISSUE_STACK);
    generate(tmpDir);
    assert.ok(readClaude(tmpDir).includes('<!-- GSD:stack-start source:research/STACK.md -->'));
    fs.mkdirSync(path.join(tmpDir, '.planning', 'codebase'), { recursive: true });
    fs.renameSync(path.join(tmpDir, '.planning', 'research', 'STACK.md'), path.join(tmpDir, '.planning', 'codebase', 'STACK.md'));
    assert.deepStrictEqual(generate(tmpDir, '--auto').sections_skipped, []);
    assert.strictEqual(readClaude(tmpDir), plainRunOfCopy(tmpDir).content);
  });

  test('#7040: above the 2 MiB prior bound, a section whose spacing an earlier write left is not a hand edit', () => {
    // The second plain run re-spaces only the lines it changed, so the project section keeps
    // spacing that the whole-document pass of a file over 2 MiB would not give it.
    writePlanning(tmpDir, 'PROJECT.md', '# Demo Project\n\n## What This Is\n\nLine B\n### A\n### A\nLine B\n');
    generate(tmpDir);
    writePlanning(tmpDir, 'PROJECT.md', '# Demo Project\n\n## What This Is\n\nLine B\n\n\n\n### B\nLine A\n### B\n');
    generate(tmpDir);
    const padding = '# Notes\n\n' + 'Hand-written note line kept above the managed sections.\n'.repeat(40000) + '\n';
    fs.writeFileSync(claudePath(tmpDir), padding + readClaude(tmpDir));
    assert.deepStrictEqual(generate(tmpDir, '--auto').sections_skipped, []);
  });

  test('#7040: a hand-added bullet in the embedded stack section skips exactly that section and keeps it', () => {
    writePlanning(tmpDir, 'codebase/STACK.md', PLAIN_STACK);
    generate(tmpDir);
    editSection(tmpDir, 'stack', (body) => body.replace('- Gradle 9.9', '- Gradle 9.9\n- hand edit 7040'));
    const auto = generate(tmpDir, '--auto');
    assert.deepStrictEqual(auto.sections_skipped, ['stack']);
    assert.ok(auto.message.includes('Skipped (manually edited): stack.'), auto.message);
    assert.ok(readClaude(tmpDir).includes('- hand edit 7040'));
  });

  test('#7040: in link mode an unedited file skips nothing and a hand edit skips exactly its section, as before', () => {
    useLinkMode(tmpDir);
    writeSources(tmpDir);
    generate(tmpDir);
    assert.deepStrictEqual(generate(tmpDir, '--auto').sections_skipped, []);
    editSection(tmpDir, 'conventions', (body) => `${body.trimEnd()}\n- hand edit 7040\n`);
    assert.deepStrictEqual(generate(tmpDir, '--auto').sections_skipped, ['conventions']);
    assert.ok(readClaude(tmpDir).includes('- hand edit 7040'));
  });

  test('#7040: a sentence added to a fallback text still counts as a hand edit after the source appears', () => {
    generate(tmpDir);
    editSection(tmpDir, 'stack', (body) => body.replace(FALLBACK_SENTENCES.stack, `${FALLBACK_SENTENCES.stack} We use Kotlin.`));
    writePlanning(tmpDir, 'codebase/STACK.md', ISSUE_STACK);
    const auto = generate(tmpDir, '--auto');
    assert.deepStrictEqual(auto.sections_skipped, ['stack']);
    assert.ok(readClaude(tmpDir).includes('We use Kotlin.'));
  });

  for (const auto of [false, true]) {
    test(`#7040: --force on a file without GSD markers keeps the user text${auto ? ' with --auto' : ''}`, () => {
      writePlanning(tmpDir, 'codebase/STACK.md', PLAIN_STACK);
      fs.mkdirSync(path.dirname(claudePath(tmpDir)), { recursive: true });
      fs.writeFileSync(claudePath(tmpDir), '## Local Notes\n\nKeep this intro.\n');
      const result = generate(tmpDir, auto ? '--force --auto' : '--force');
      assert.strictEqual(result.action, 'updated');
      assert.deepStrictEqual(result.sections_skipped, []);
      const content = readClaude(tmpDir);
      assert.ok(content.startsWith('## Local Notes\n\nKeep this intro.\n'));
      assert.ok(content.includes('<!-- GSD:stack-start'));
      assert.strictEqual(content.includes('<!-- GSD:profile-start'), !auto);
    });

    test(`#7040: a file without GSD markers stays untouched without --force${auto ? ' with --auto' : ''}`, () => {
      fs.mkdirSync(path.dirname(claudePath(tmpDir)), { recursive: true });
      fs.writeFileSync(claudePath(tmpDir), '## Local Notes\r\n\r\nKeep this intro.  \r\n');
      const result = generate(tmpDir, auto ? '--auto' : '');
      assert.strictEqual(result.action, 'skipped');
      assert.strictEqual(readClaude(tmpDir), '## Local Notes\r\n\r\nKeep this intro.  \r\n');
    });
  }

  test('#7040: --auto keeps a filled Developer Profile section and adds none where there is none', () => {
    writePlanning(tmpDir, 'codebase/STACK.md', PLAIN_STACK);
    generate(tmpDir);
    const filled = readClaude(tmpDir).replace(/(<!-- GSD:profile-start -->\n)[\s\S]*?(<!-- GSD:profile-end -->)/,
      '$1## Developer Profile\n\nPrefers short answers.\n$2');
    fs.writeFileSync(claudePath(tmpDir), filled);
    const profile = (content) => content.substring(content.indexOf('<!-- GSD:profile-start'));
    assert.strictEqual(generate(tmpDir, '--auto').profile_status, 'exists');
    assert.strictEqual(profile(readClaude(tmpDir)), profile(filled));
    generate(tmpDir);
    assert.strictEqual(profile(readClaude(tmpDir)), profile(filled));

    fs.writeFileSync(claudePath(tmpDir), filled.substring(0, filled.indexOf('<!-- GSD:profile-start')));
    assert.strictEqual(generate(tmpDir, '--auto').profile_status, 'already_present');
    assert.ok(!readClaude(tmpDir).includes('<!-- GSD:profile-start'));
    assert.strictEqual(generate(tmpDir).profile_status, 'placeholder_added');
    assert.ok(readClaude(tmpDir).includes('<!-- GSD:profile-start'));
  });

  test('#7040: a run without --auto regenerates a section edited by hand', () => {
    writePlanning(tmpDir, 'codebase/STACK.md', PLAIN_STACK);
    generate(tmpDir);
    editSection(tmpDir, 'stack', (body) => body.replace('- Gradle 9.9', '- Gradle 9.9\n- hand edit 7040'));
    const result = generate(tmpDir);
    assert.deepStrictEqual(result.sections_skipped, []);
    assert.ok(!readClaude(tmpDir).includes('- hand edit 7040'));
  });

  for (const [label, body] of [['an empty', ''], ['a whitespace-only', '\n  \n\t\n'], ['a comment-only', '\n<!-- note -->\n']]) {
    test(`#7040: ${label} section body counts as a hand edit`, () => {
      writePlanning(tmpDir, 'codebase/STACK.md', PLAIN_STACK);
      generate(tmpDir);
      editSection(tmpDir, 'stack', () => body);
      assert.deepStrictEqual(generate(tmpDir, '--auto').sections_skipped, ['stack']);
    });
  }

  test('#7040: a missing end marker appends a fresh section, as before', () => {
    writePlanning(tmpDir, 'codebase/STACK.md', PLAIN_STACK);
    generate(tmpDir);
    fs.writeFileSync(claudePath(tmpDir), readClaude(tmpDir).replace('<!-- GSD:stack-end -->', ''));
    const auto = generate(tmpDir, '--auto');
    assert.deepStrictEqual(auto.sections_skipped, []);
    const content = readClaude(tmpDir);
    assert.ok(content.lastIndexOf('<!-- GSD:stack-start') > content.indexOf('<!-- GSD:workflow-end -->'));
  });

  test('#7040: an end marker before its start marker still counts as a hand edit', () => {
    writePlanning(tmpDir, 'codebase/STACK.md', PLAIN_STACK);
    generate(tmpDir);
    const content = readClaude(tmpDir);
    const start = content.indexOf('<!-- GSD:stack-start');
    const startLine = content.substring(start, content.indexOf('\n', start) + 1);
    fs.writeFileSync(claudePath(tmpDir), content.replace(startLine, '').replace('<!-- GSD:stack-end -->', `${startLine}<!-- GSD:stack-end -->`).replace('<!-- GSD:conventions-start', '<!-- GSD:stack-end -->\n<!-- GSD:conventions-start'));
    const auto = generate(tmpDir, '--auto');
    assert.deepStrictEqual(auto.sections_skipped, ['stack']);
  });

  test('#7040: extra blank lines inside a section do not count as a hand edit', () => {
    writePlanning(tmpDir, 'codebase/STACK.md', PLAIN_STACK);
    generate(tmpDir);
    editSection(tmpDir, 'stack', (body) => `\n\n\n${body}\n\n\n`);
    assert.deepStrictEqual(generate(tmpDir, '--auto').sections_skipped, []);
  });

  test('#7040: with --output to a file that is not Markdown, only a hand edit is skipped', () => {
    writeSources(tmpDir);
    const out = path.join(tmpDir, 'out', 'instructions.txt');
    fs.mkdirSync(path.dirname(out), { recursive: true });
    generate(tmpDir, `--output ${out}`);
    assert.deepStrictEqual(generate(tmpDir, `--output ${out} --auto`).sections_skipped, []);
    const content = fs.readFileSync(out, 'utf-8');
    fs.writeFileSync(out, content.replace('- Gradle 9.9', '- Gradle 9.9\n- hand edit 7040'));
    assert.deepStrictEqual(generate(tmpDir, `--output ${out} --auto`).sections_skipped, ['stack']);
  });

  test('#7040: a source holding the end-marker text keeps the file stable under --auto, as before', () => {
    writePlanning(tmpDir, 'codebase/STACK.md', '# Stack\n- a <!-- GSD:stack-end --> b\n- c\n');
    generate(tmpDir);
    const sizes = [];
    for (let run = 0; run < 3; run++) {
      assert.deepStrictEqual(generate(tmpDir, '--auto').sections_skipped, ['stack']);
      sizes.push(readClaude(tmpDir).length);
    }
    assert.deepStrictEqual(sizes, [sizes[0], sizes[0], sizes[0]]);
  });

  for (const [label, from, to] of [
    ['the blank line between a list and the paragraph after it', 'planned phase work\n\nDo not', 'planned phase work\nDo not'],
    ['the blank line after a section heading', '## GSD Workflow Enforcement\n\nBefore', '## GSD Workflow Enforcement\nBefore'],
  ]) {
    test(`#7040: removing ${label} by hand counts as a hand edit and is kept, as before`, () => {
      writePlanning(tmpDir, 'codebase/STACK.md', PLAIN_STACK);
      generate(tmpDir);
      assert.ok(readClaude(tmpDir).includes(from));
      editSection(tmpDir, 'workflow', (body) => body.replace(from, to));
      assert.deepStrictEqual(generate(tmpDir, '--auto').sections_skipped, ['workflow']);
      assert.ok(readClaude(tmpDir).includes(to));
    });
  }

  test('#7040: trailing spaces added to a line count as a hand edit', () => {
    writePlanning(tmpDir, 'codebase/STACK.md', PLAIN_STACK);
    generate(tmpDir);
    editSection(tmpDir, 'stack', (body) => body.replace('- Kotlin 2.4', '- Kotlin 2.4  '));
    assert.deepStrictEqual(generate(tmpDir, '--auto').sections_skipped, ['stack']);
  });

  describe('#7219: project text goes outside the generated sections', () => {
    const NOTICE = 'The text between the `GSD:` start and end marker comments in this file is generated and gets replaced, so project text goes outside them.';
    const ROUTING = '- **Spike findings for demo** (implementation patterns) → `Skill("spike-findings-demo")`';
    const count = (content, part) => content.split(part).length - 1;

    // The workflow section body as written before #7219, spelled out here and not taken
    // from the generator (fixture provenance, #2371).
    const previousWorkflow = (prefix) => [
      '## GSD Workflow Enforcement',
      '',
      'Before using Edit, Write, or other file-changing tools, start work through a GSD command so planning artifacts and execution context stay in sync.',
      '',
      'Use these entry points:',
      `- \`${prefix}fast\` for a trivial task inline, with no subagents and no PLAN.md`,
      `- \`${prefix}quick\` for small fixes, doc updates, and ad-hoc tasks`,
      `- \`${prefix}debug\` for investigation and bug fixing`,
      `- \`${prefix}execute-phase\` for planned phase work`,
      '',
      'Do not make direct repo edits outside a GSD workflow unless the user explicitly asks to bypass it.',
    ].join('\n');

    // Put the previous version's workflow body into a generated file, byte for byte as that version wrote it.
    function writePreviousWorkflow(dir, prefix, flags = '') {
      generate(dir, flags);
      editSection(dir, 'workflow', () => `\n\n${previousWorkflow(prefix)}\n`);
      assert.strictEqual(count(readClaude(dir), NOTICE), 0);
    }

    test('generated file says where project text belongs', () => {
      generate(tmpDir);
      const content = readClaude(tmpDir);
      assert.strictEqual(count(content, NOTICE), 1);
      assert.ok(sectionBody(content, 'workflow').trimEnd().endsWith(NOTICE));
      assert.ok(!NOTICE.includes('<!-- GSD:'));
    });

    test('routing line outside the markers survives both modes', () => {
      writeSources(tmpDir);
      generate(tmpDir);
      fs.appendFileSync(claudePath(tmpDir), `\n${ROUTING}\n`);
      assert.deepStrictEqual(generate(tmpDir, '--auto').sections_skipped, []);
      assert.strictEqual(count(readClaude(tmpDir), ROUTING), 1);
      assert.deepStrictEqual(generate(tmpDir).sections_skipped, []);
      assert.strictEqual(count(readClaude(tmpDir), ROUTING), 1);
    });

    for (const [runtime, prefix] of [['claude', '/gsd-'], ['codex', '$gsd-']]) {
      test(`previous workflow text is not a hand edit (${runtime})`, () => {
        writePlanning(tmpDir, 'config.json', JSON.stringify({ runtime }));
        const out = `--output ${claudePath(tmpDir)}`;
        fs.mkdirSync(path.dirname(claudePath(tmpDir)), { recursive: true });
        writePreviousWorkflow(tmpDir, prefix, out);

        assert.deepStrictEqual(generate(tmpDir, `${out} --auto`).sections_skipped, []);
        const content = readClaude(tmpDir);
        assert.strictEqual(count(content, NOTICE), 1);
        assert.ok(content.includes(`${prefix}fast`));

        assert.deepStrictEqual(generate(tmpDir, `${out} --auto`).sections_skipped, []);
        assert.strictEqual(readClaude(tmpDir), content);
      });
    }

    test('a hand edit of the previous workflow text is still skipped and kept', () => {
      writePreviousWorkflow(tmpDir, '/gsd-');
      editSection(tmpDir, 'workflow', (body) => `${body.trimEnd()}\n- team rule 7219\n`);
      const edited = readClaude(tmpDir);
      assert.deepStrictEqual(generate(tmpDir, '--auto').sections_skipped, ['workflow']);
      assert.strictEqual(readClaude(tmpDir), edited);
    });
  });

  describe('#7040: properties over generated source documents', () => {
    const fc = require('./helpers/fast-check-setup.cjs');
    // Each case runs generate-claude-md two or three times on a fresh project, so these
    // properties run 50 cases instead of the shared 200; the seed stays pinned.
    const RUNS = { numRuns: 50 };
    // Source documents are built here, line by line, never from the generator or the write
    // under test (fixture provenance, #2371). Marker text (`<!--`, `-->`) inside a source
    // document is outside #7040 and is excluded.
    const text = fc.string({
      unit: fc.constantFrom('a', 'Z', '7', ' ', '\t', '#', '|', '*', '-', '`', 'é', '漢', '😀', '�', '\u0000'),
      maxLength: 12,
    }).filter((s) => !s.includes('<!--') && !s.includes('-->'));
    const line = fc.oneof(
      fc.tuple(fc.integer({ min: 1, max: 6 }), text).map(([level, t]) => `${'#'.repeat(level)} ${t}`),
      text.map((t) => `- ${t}`),
      text.map((t) => `* ${t}`),
      text.map((t) => `1. ${t}`),
      text.map((t) => `| ${t} |`),
      fc.constantFrom('```', '```text', '~~~'),
      text.map((t) => `  ${t}`),
      text,
      fc.constant(''),
    );
    const doc = fc.option(
      fc.array(fc.tuple(line, fc.boolean()), { maxLength: 12 })
        .map((lines) => lines.map(([l, crlf]) => l + (crlf ? '\r\n' : '\n')).join('')),
      { nil: null },
    );
    const project = fc.record({
      stack: doc,
      conventions: doc,
      architecture: doc,
      mode: fc.constantFrom('embed', 'link', 'mixed'),
    });

    function setUp(dir, p) {
      if (p.stack !== null) writePlanning(dir, 'codebase/STACK.md', p.stack);
      if (p.conventions !== null) writePlanning(dir, 'codebase/CONVENTIONS.md', p.conventions);
      if (p.architecture !== null) writePlanning(dir, 'codebase/ARCHITECTURE.md', p.architecture);
      const configPath = path.join(dir, '.planning', 'config.json');
      const config = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf-8')) : {};
      config.claude_md_assembly = { mode: p.mode === 'link' ? 'link' : 'embed' };
      if (p.mode === 'mixed') config.claude_md_assembly.blocks = { stack: 'link', architecture: 'link' };
      fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
    }

    test('#7040: a plain run and then --auto with nothing edited skip no section', () => {
      fc.assert(fc.property(project, (p) => {
        const dir = createTempProject();
        try {
          setUp(dir, p);
          generate(dir);
          assert.deepStrictEqual(generate(dir, '--auto').sections_skipped, []);
        } finally {
          cleanup(dir);
        }
      }), RUNS);
    });

    test('#7040: plain runs over changing sources and then --auto with nothing edited skip no section', () => {
      fc.assert(fc.property(project, project, (first, second) => {
        const dir = createTempProject();
        try {
          setUp(dir, first);
          generate(dir);
          for (const name of ['STACK.md', 'CONVENTIONS.md', 'ARCHITECTURE.md']) {
            const source = path.join(dir, '.planning', 'codebase', name);
            if (fs.existsSync(source)) fs.unlinkSync(source);
          }
          setUp(dir, second);
          generate(dir);
          assert.deepStrictEqual(generate(dir, '--auto').sections_skipped, []);
        } finally {
          cleanup(dir);
        }
      }), RUNS);
    });

    test('#7040: a line added by hand to one section is kept and skips exactly that section', () => {
      const sections = ['project', 'stack', 'conventions', 'architecture', 'skills', 'workflow'];
      fc.assert(fc.property(project, fc.constantFrom(...sections), fc.nat(), (p, name, at) => {
        const dir = createTempProject();
        try {
          setUp(dir, p);
          generate(dir);
          const marker = '- hand edit 7040 kept';
          editSection(dir, name, (body) => {
            const lines = body.split('\n');
            const index = 1 + (at % Math.max(1, lines.length - 1));
            lines.splice(index, 0, marker);
            return lines.join('\n');
          });
          assert.deepStrictEqual(generate(dir, '--auto').sections_skipped, [name]);
          assert.ok(readClaude(dir).includes(marker));
        } finally {
          cleanup(dir);
        }
      }), RUNS);
    });

    test('#7040: one character inserted, deleted or replaced by hand inside a section is kept byte for byte', () => {
      const sections = ['project', 'stack', 'conventions', 'architecture', 'skills', 'workflow'];
      // A visible character, never whitespace, inserted before a visible character or deleted or
      // replaced, between the first and the last visible character of the section: no trim or
      // blank-line rule can make the edit disappear.
      const edit = fc.record({
        kind: fc.constantFrom('insert', 'delete', 'replace'),
        at: fc.nat(),
        char: fc.constantFrom('x', 'Q', '9', 'é', '漢'),
      });
      fc.assert(fc.property(project, fc.constantFrom(...sections), edit, (p, name, e) => {
        const dir = createTempProject();
        try {
          setUp(dir, p);
          generate(dir);
          let original = null;
          let edited = null;
          editSection(dir, name, (body) => {
            original = body;
            const visible = [...body.matchAll(/\S/gu)].map((m) => m.index);
            const first = visible[0];
            const last = visible[visible.length - 1];
            // Insert at a code-point boundary, so no surrogate pair is split.
            const boundaries = visible.filter((index) => index > first && index <= last);
            const at = e.kind === 'insert'
              ? (boundaries.length === 0 ? last + String.fromCodePoint(body.codePointAt(last)).length : boundaries[e.at % boundaries.length])
              : visible[e.at % visible.length];
            const width = e.kind === 'insert' ? 0 : String.fromCodePoint(body.codePointAt(at)).length;
            edited = body.slice(0, at) + (e.kind === 'delete' ? '' : e.char) + body.slice(at + width);
            return edited;
          });
          fc.pre(edited !== original && !edited.includes('<!--') && !edited.includes('-->'));
          const auto = generate(dir, '--auto');
          assert.deepStrictEqual(auto.sections_skipped, [name]);
          assert.strictEqual(sectionBody(readClaude(dir), name), edited);
        } finally {
          cleanup(dir);
        }
      }), RUNS);
    });
  });
});


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-3163-codex-agents-md.test.cjs — consolidation epic #1969 (B2 #1971)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-3163-codex-agents-md (consolidation epic #1969 B2 #1971)", () => {
'use strict';

/**
 * Bug #3163: generate-claude-md should write to AGENTS.md on Codex runtime.
 *
 * When config.runtime === 'codex' (or GSD_RUNTIME=codex), the generate-claude-md
 * handler must resolve the output path to AGENTS.md, not CLAUDE.md.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

describe('bug #3163: generate-claude-md uses AGENTS.md for Codex runtime', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'PROJECT.md'),
      '# Test Project\n\nA Codex-hosted project.\n',
      'utf-8'
    );
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('writes to AGENTS.md when config.runtime is codex and no --output given', () => {
    const configPath = path.join(tmpDir, '.planning', 'config.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({ runtime: 'codex', claude_md_path: './CLAUDE.md' }),
      'utf-8'
    );

    const result = runGsdTools('generate-claude-md', tmpDir, isolatedEnv({ home }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const parsed = JSON.parse(result.output);
    const realTmpDir = fs.realpathSync(tmpDir);
    const expectedAgentsPath = path.join(realTmpDir, 'AGENTS.md');

    // The returned path must be AGENTS.md, not CLAUDE.md
    assert.strictEqual(parsed.claude_md_path, expectedAgentsPath,
      `Expected output path to be AGENTS.md but got: ${parsed.claude_md_path}`
    );
    // AGENTS.md must exist on disk
    assert.ok(fs.existsSync(expectedAgentsPath), 'AGENTS.md must exist after generation');
    // CLAUDE.md must NOT be created
    assert.ok(!fs.existsSync(path.join(realTmpDir, 'CLAUDE.md')), 'CLAUDE.md must not be created for Codex runtime');
  });

  test('writes to AGENTS.md when GSD_RUNTIME=codex env var is set (env takes precedence over config)', () => {
    const configPath = path.join(tmpDir, '.planning', 'config.json');
    // Config says runtime: claude but env overrides to codex
    fs.writeFileSync(
      configPath,
      JSON.stringify({ runtime: 'claude', claude_md_path: './CLAUDE.md' }),
      'utf-8'
    );

    const result = runGsdTools('generate-claude-md', tmpDir, isolatedEnv({ home, override:{ GSD_RUNTIME: 'codex' } }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const parsed = JSON.parse(result.output);
    const realTmpDir = fs.realpathSync(tmpDir);
    const expectedAgentsPath = path.join(realTmpDir, 'AGENTS.md');

    assert.strictEqual(parsed.claude_md_path, expectedAgentsPath,
      `Expected output path to be AGENTS.md but got: ${parsed.claude_md_path}`
    );
    assert.ok(fs.existsSync(expectedAgentsPath), 'AGENTS.md must exist after generation');
    assert.ok(!fs.existsSync(path.join(realTmpDir, 'CLAUDE.md')), 'CLAUDE.md must not be created when GSD_RUNTIME=codex');
  });

  test('--output flag overrides runtime detection when explicitly provided', () => {
    const configPath = path.join(tmpDir, '.planning', 'config.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({ runtime: 'codex', claude_md_path: './CLAUDE.md' }),
      'utf-8'
    );

    // When --output is explicitly provided, it must be honoured regardless of runtime
    const result = runGsdTools(
      ['generate-claude-md', '--output', 'EXPLICIT-OUTPUT.md'],
      tmpDir,
      isolatedEnv({ home })
    );
    assert.ok(result.success, `Command failed: ${result.error}`);

    const parsed = JSON.parse(result.output);
    const realTmpDir = fs.realpathSync(tmpDir);
    assert.strictEqual(
      parsed.claude_md_path,
      path.join(realTmpDir, 'EXPLICIT-OUTPUT.md'),
      `Expected explicit --output to be honoured, got: ${parsed.claude_md_path}`
    );
  });

  test('non-codex runtime still writes to CLAUDE.md', () => {
    const configPath = path.join(tmpDir, '.planning', 'config.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({ runtime: 'claude', claude_md_path: './CLAUDE.md' }),
      'utf-8'
    );

    const result = runGsdTools('generate-claude-md', tmpDir, isolatedEnv({ home }));
    assert.ok(result.success, `Command failed: ${result.error}`);

    const parsed = JSON.parse(result.output);
    const realTmpDir = fs.realpathSync(tmpDir);
    assert.strictEqual(
      parsed.claude_md_path,
      path.join(realTmpDir, 'CLAUDE.md'),
      `Expected CLAUDE.md for claude runtime, got: ${parsed.claude_md_path}`
    );
    assert.ok(fs.existsSync(path.join(realTmpDir, 'CLAUDE.md')), 'CLAUDE.md must exist for claude runtime');
    assert.ok(!fs.existsSync(path.join(realTmpDir, 'AGENTS.md')), 'AGENTS.md must not be created for claude runtime');
  });
});
  });
}

// ─── Bug #2565: generate-claude-profile runtime-aware target ─────────────
// #2565 is the same divergence class as #3163 above, but in the sibling
// handler cmdGenerateClaudeProfile (the /gsd-profile-user surface) instead
// of cmdGenerateClaudeMd. The #3163 fix did not propagate here, so
// generate-claude-profile kept writing .claude/CLAUDE.md on Codex installs.
// These tests pin the parity contract: both handlers MUST resolve the
// project instruction file through getProjectInstructionFile for non-claude
// runtimes, and the final test asserts the two never diverge again
// (the "generative fix divergence" guard from CLAUDE.md).
describe('bug #2565: generate-claude-profile uses AGENTS.md for Codex runtime', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'PROJECT.md'),
      '# Test Project\n\nA Codex-hosted project.\n',
      'utf-8'
    );
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  function writeAnalysis() {
    const analysisPath = path.join(tmpDir, '.planning', 'analysis.json');
    fs.writeFileSync(
      analysisPath,
      JSON.stringify({
        dimensions: { communication_style: { rating: 'terse-direct', confidence: 'HIGH' } },
        data_source: 'test',
      }),
      'utf-8'
    );
    return analysisPath;
  }

  function writeConfig(obj) {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'config.json'),
      JSON.stringify(obj),
      'utf-8'
    );
  }

  test('project scope writes AGENTS.md when config.runtime is codex (stale claude_md_path overridden)', () => {
    writeConfig({ runtime: 'codex', claude_md_path: './CLAUDE.md' });
    const analysisPath = writeAnalysis();

    const result = runGsdTools(
      ['generate-claude-profile', '--analysis', analysisPath],
      tmpDir,
      isolatedEnv({ home })
    );
    assert.ok(result.success, `Command failed: ${result.error}`);

    const parsed = JSON.parse(result.output);
    const realTmpDir = fs.realpathSync(tmpDir);
    const expectedAgentsPath = path.join(realTmpDir, 'AGENTS.md');

    assert.strictEqual(parsed.claude_md_path, expectedAgentsPath,
      `Expected output path to be AGENTS.md but got: ${parsed.claude_md_path}`);
    assert.ok(fs.existsSync(expectedAgentsPath), 'AGENTS.md must exist after generation');
    assert.ok(!fs.existsSync(path.join(realTmpDir, 'CLAUDE.md')),
      'CLAUDE.md must not be created for Codex runtime');
  });

  test('project scope: GSD_RUNTIME=codex env var overrides config.runtime=claude', () => {
    writeConfig({ runtime: 'claude', claude_md_path: './CLAUDE.md' });
    const analysisPath = writeAnalysis();

    const result = runGsdTools(
      ['generate-claude-profile', '--analysis', analysisPath],
      tmpDir,
      isolatedEnv({ home, override:{ GSD_RUNTIME: 'codex' } })
    );
    assert.ok(result.success, `Command failed: ${result.error}`);

    const parsed = JSON.parse(result.output);
    const realTmpDir = fs.realpathSync(tmpDir);
    assert.strictEqual(parsed.claude_md_path, path.join(realTmpDir, 'AGENTS.md'),
      `Expected AGENTS.md under GSD_RUNTIME=codex but got: ${parsed.claude_md_path}`);
    assert.ok(!fs.existsSync(path.join(realTmpDir, 'CLAUDE.md')),
      'CLAUDE.md must not be created when GSD_RUNTIME=codex');
  });

  test('project scope: --output flag overrides runtime detection when explicitly provided', () => {
    writeConfig({ runtime: 'codex', claude_md_path: './CLAUDE.md' });
    const analysisPath = writeAnalysis();

    const result = runGsdTools(
      ['generate-claude-profile', '--analysis', analysisPath, '--output', 'EXPLICIT-OUTPUT.md'],
      tmpDir,
      isolatedEnv({ home })
    );
    assert.ok(result.success, `Command failed: ${result.error}`);

    const parsed = JSON.parse(result.output);
    const realTmpDir = fs.realpathSync(tmpDir);
    assert.strictEqual(parsed.claude_md_path, path.join(realTmpDir, 'EXPLICIT-OUTPUT.md'),
      `Expected explicit --output honoured but got: ${parsed.claude_md_path}`);
  });

  test('project scope: claude runtime still writes .claude/CLAUDE.md', () => {
    writeConfig({ runtime: 'claude', claude_md_path: './.claude/CLAUDE.md' });
    const analysisPath = writeAnalysis();

    const result = runGsdTools(
      ['generate-claude-profile', '--analysis', analysisPath],
      tmpDir,
      isolatedEnv({ home })
    );
    assert.ok(result.success, `Command failed: ${result.error}`);

    const parsed = JSON.parse(result.output);
    const realTmpDir = fs.realpathSync(tmpDir);
    assert.strictEqual(parsed.claude_md_path, path.join(realTmpDir, '.claude', 'CLAUDE.md'),
      `Expected .claude/CLAUDE.md for claude runtime but got: ${parsed.claude_md_path}`);
    assert.ok(fs.existsSync(path.join(realTmpDir, '.claude', 'CLAUDE.md')),
      '.claude/CLAUDE.md must exist for claude runtime');
    assert.ok(!fs.existsSync(path.join(realTmpDir, 'AGENTS.md')),
      'AGENTS.md must not be created for claude runtime');
  });

  test('global scope: codex runtime writes to <CODEX_HOME>/AGENTS.md', () => {
    writeConfig({ runtime: 'codex' });
    const analysisPath = writeAnalysis();
    const codexHome = path.join(tmpDir, 'codex-config');

    const result = runGsdTools(
      ['generate-claude-profile', '--analysis', analysisPath, '--global'],
      tmpDir,
      isolatedEnv({ home, override:{ CODEX_HOME: codexHome } })
    );
    assert.ok(result.success, `Command failed: ${result.error}`);

    const parsed = JSON.parse(result.output);
    const expected = path.join(codexHome, 'AGENTS.md');
    assert.strictEqual(parsed.claude_md_path, expected,
      `Expected <CODEX_HOME>/AGENTS.md but got: ${parsed.claude_md_path}`);
    assert.ok(fs.existsSync(expected), '<CODEX_HOME>/AGENTS.md must exist after generation');
    assert.ok(!fs.existsSync(path.join(home, '.claude', 'CLAUDE.md')),
      '~/.claude/CLAUDE.md must not be created for Codex global profile');
  });

  test('global scope: claude runtime writes to ~/.claude/CLAUDE.md (preserved, no env drift)', () => {
    writeConfig({ runtime: 'claude' });
    const analysisPath = writeAnalysis();

    // #2659: set USERPROFILE alongside HOME so os.homedir() resolves to the sandbox home
    // on Windows too — Node's os.homedir() reads USERPROFILE on Windows and
    // HOME on POSIX, so HOME alone leaves the real user profile in place on
    // Windows and the path assertion fails cross-platform.
    const result = runGsdTools(
      ['generate-claude-profile', '--analysis', analysisPath, '--global'],
      tmpDir,
      isolatedEnv({ home })
    );
    assert.ok(result.success, `Command failed: ${result.error}`);

    const parsed = JSON.parse(result.output);
    assert.strictEqual(parsed.claude_md_path, path.join(home, '.claude', 'CLAUDE.md'),
      `Expected ~/.claude/CLAUDE.md for claude global but got: ${parsed.claude_md_path}`);
    assert.ok(fs.existsSync(path.join(home, '.claude', 'CLAUDE.md')),
      '~/.claude/CLAUDE.md must exist for claude global profile');
  });

  // Parity guard (CLAUDE.md "Generative Fix Divergence"): both
  // generate-claude-md and generate-claude-profile MUST resolve the SAME
  // project instruction path for the same runtime. Fails loudly if either
  // handler re-diverges (the original #3163 -> #2565 drift).
  test('parity: generate-claude-md and generate-claude-profile agree on project instruction path for codex', () => {
    writeConfig({ runtime: 'codex' });
    const analysisPath = writeAnalysis();

    const mdResult = runGsdTools('generate-claude-md', tmpDir, isolatedEnv({ home }));
    assert.ok(mdResult.success, `generate-claude-md failed: ${mdResult.error}`);
    const mdParsed = JSON.parse(mdResult.output);

    // generate-claude-md created AGENTS.md; remove it so generate-claude-profile
    // starts from the same empty-project state (independent parity read).
    try { fs.unlinkSync(mdParsed.claude_md_path); } catch { /* already gone */ }

    const profileResult = runGsdTools(
      ['generate-claude-profile', '--analysis', analysisPath],
      tmpDir,
      isolatedEnv({ home })
    );
    assert.ok(profileResult.success, `generate-claude-profile failed: ${profileResult.error}`);
    const profileParsed = JSON.parse(profileResult.output);

    assert.strictEqual(profileParsed.claude_md_path, mdParsed.claude_md_path,
      `Divergence: generate-claude-md targeted ${mdParsed.claude_md_path} but ` +
      `generate-claude-profile targeted ${profileParsed.claude_md_path}. ` +
      `Both handlers must share the runtime-aware instruction-file policy.`);
  });
});
