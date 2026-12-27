// #6054: one rewrite maps the authoring token `/gsd:<cmd>` to the form a runtime registers.
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { runNode, requireExited } = require('./helpers/process-seam.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const fc = require('./helpers/fast-check-setup.cjs');

const { rewriteCommandForms } = require('../gsd-core/bin/lib/runtime-artifact-conversion.cjs');
const { formatGsdSlash, formatCommandsInText } = require('../gsd-core/bin/lib/runtime-slash.cjs');
const { readGsdCommandNames } = require('../gsd-core/bin/lib/command-roster.cjs');
const { resolveAdvertisedNewProject } = require('../gsd-core/bin/lib/runtime-artifact-layout.cjs');
const { runtimes } = require('../gsd-core/bin/lib/capability-registry.cjs');

const NAMES = readGsdCommandNames();

// One runtime per command style, plus an id GSD does not know.
const FORMS = [
  ['claude', '/gsd-'],
  ['codex', '$gsd-'],
  ['pi', '/skill:gsd-'],
  ['kimi', '/skill:gsd-'],
  ['kimi-code', '/gsd-'],
  ['qwen', '/gsd-'],
  ['hermes', '/gsd-'],
  ['future-runtime-xyz', '/gsd-'],
];

// Design C: these name no command and keep the colon on every runtime.
const MARKS = [
  '<!-- gsd:section id="a" when="b" -->',
  '<!-- /gsd:section -->',
  '[gsd:dispatch phase="1" plan="02"]',
  'gsd:write-continue',
  '<!-- gsd:protected -->',
  '<!-- gsd:protected:start -->',
  'gsd:guard=supplied-root-pin',
  '<!-- gsd:plan-revision-conflicts:begin -->',
  '<!-- gsd:loop-host -->',
  'gsd:ui-interaction-capture',
  'gsd:live-dom-families',
];

describe('#6054 rewriteCommandForms', () => {
  // An empty alternation would read a bare `gsd:` as a command.
  test('an empty command list is refused', (t) => {
    for (const rewrite of [rewriteCommandForms, formatCommandsInText]) {
      assert.throws(() => rewrite('a gsd: mark', 'claude', []), /command list is empty/);
    }
    const roster = require('../gsd-core/bin/lib/runtime-artifact-conversion.cjs');
    const { resolveRuntimeArtifactLayout } = require('../gsd-core/bin/lib/runtime-artifact-layout.cjs');
    const saved = roster.readGsdCommandNames;
    const dir = createTempDir('gsd-6054-empty-list-');
    t.after(() => {
      roster.readGsdCommandNames = saved;
      cleanup(dir);
    });
    roster.readGsdCommandNames = () => [];
    // A local scope stages from the package, so the directory needs no installed corpus.
    const skills = resolveRuntimeArtifactLayout('codex', dir, 'local').kinds.find((kind) => kind.kind === 'skills');
    assert.throws(() => skills.stage({ name: 'full', skills: '*', agents: new Set() }), /command list is empty/);
  });

  for (const [runtime, prefix] of FORMS) {
    test(`${runtime}: slash form maps to ${prefix} and keeps the tail`, () => {
      for (const tail of ['', ' 3 --x', '.', ')', '`', '"', '\x1b[0m', '\r\nnext', ': done']) {
        assert.equal(
          rewriteCommandForms(`run /gsd:plan-phase${tail}`, runtime, NAMES),
          `run ${prefix}plan-phase${tail}`,
        );
      }
    });

    test(`${runtime}: a name without a slash maps to gsd-<cmd>`, () => {
      assert.equal(
        rewriteCommandForms('name: gsd:plan-phase\r\nSkill(skill="gsd:quick")', runtime, NAMES),
        'name: gsd-plan-phase\r\nSkill(skill="gsd-quick")',
      );
    });

    test(`${runtime}: what is no known command is untouched`, () => {
      const same = [
        '/gsd:plan-phase-extra', '/gsd:unknown', 'gsd:unknown', 'mygsd:plan-phase', 'gsd-tools',
        'gsd-core', 'skills/gsd-plan-phase/SKILL.md', '/gsd:<command>', '{ gsd: value }',
      ].join('\n');
      assert.equal(rewriteCommandForms(same, runtime, NAMES), same);
    });

    test(`${runtime}: marks keep the colon`, () => {
      for (const mark of MARKS) assert.equal(rewriteCommandForms(mark, runtime, NAMES), mark);
    });
  }

  test('the longest name wins', () => {
    assert.equal(
      rewriteCommandForms('/gsd:quick-batch /gsd:quick /gsd:plan-phase', 'codex', ['quick', 'plan', 'quick-batch', 'plan-phase']),
      '$gsd-quick-batch $gsd-quick $gsd-plan-phase',
    );
  });

  test('property: rewriting twice equals rewriting once', () => {
    const piece = fc.oneof(
      fc.constantFrom(...NAMES).map((n) => `/gsd:${n}`),
      fc.constantFrom(...NAMES).map((n) => `gsd:${n}`),
      fc.constantFrom(...MARKS, ' ', '\n', '`', 'x', '/', '-'),
    );
    fc.assert(fc.property(fc.array(piece, { maxLength: 12 }), fc.constantFrom(...FORMS), (pieces, [runtime]) => {
      const once = rewriteCommandForms(pieces.join(''), runtime, NAMES);
      assert.equal(rewriteCommandForms(once, runtime, NAMES), once);
    }));
  });
});

describe('#6054 the command list of an installed tree', () => {
  test('--check refuses a module that differs from the rendered text by one line', (t) => {
    const root = createTempDir('gsd-6054-list-check-');
    t.after(() => cleanup(root));
    for (const rel of ['scripts', 'commands/gsd', 'gsd-core/bin/lib']) fs.mkdirSync(path.join(root, rel), { recursive: true });
    const script = path.join(root, 'scripts', 'gen-command-names.cjs');
    fs.copyFileSync(path.join(__dirname, '..', 'scripts', 'gen-command-names.cjs'), script);
    fs.writeFileSync(path.join(root, 'commands', 'gsd', 'help.md'), 'x\n');
    const out = path.join(root, 'gsd-core', 'bin', 'lib', 'command-names.generated.cjs');
    const run = (mode) => requireExited(runNode([script, mode], {}), 'gen-command-names').exitCode;

    assert.equal(run('--check'), 1, 'no module');
    assert.equal(run('--write'), 0);
    const written = fs.readFileSync(out, 'utf8');
    fs.writeFileSync(out, splitLines(written).join('\r\n'));
    assert.equal(run('--check'), 0, 'a CRLF checkout is current');
    fs.writeFileSync(out, `${written}process.exit(0);\n`);
    assert.equal(run('--check'), 1, 'one line of code added');
  });

  test('a tree without a command file still names every command', (t) => {
    const root = createTempDir('gsd-6054-roster-');
    t.after(() => cleanup(root));
    for (const rel of [
      'gsd-core/bin/lib/command-roster.cjs',
      'gsd-core/bin/lib/command-names.generated.cjs',
      'scripts/fix-slash-commands.cjs',
    ]) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.copyFileSync(path.join(__dirname, '..', rel), path.join(root, rel));
    }
    const installed = require(path.join(root, 'gsd-core', 'bin', 'lib', 'command-roster.cjs'));
    assert.deepEqual(installed.readGsdCommandNames(), NAMES);
  });
});

describe('#6054 formatCommandsInText', () => {
  for (const runtime of ['codex', 'pi', 'claude']) {
    test(`${runtime}: a folder or a file named gsd-<x> is left as written`, () => {
      const text = 'cd /gsd-data && rm -rf out\ncat /gsd-unknown /gsd:unknown ~/.pi/gsd-quick.md';
      assert.equal(formatCommandsInText(text, runtime), text);
    });

    test(`${runtime}: every authored form of a known command takes the registered form`, () => {
      assert.equal(
        formatCommandsInText('run /gsd-quick or /gsd:plan-phase 3', runtime),
        `run ${formatGsdSlash('quick', runtime)} or ${formatGsdSlash('plan-phase', runtime)} 3`,
      );
    });
  }
});

describe('#6054 formatGsdSlash', () => {
  test('every input form gives the registered form, once or twice', () => {
    const inputs = ['plan-phase', '/gsd:plan-phase', '/gsd-plan-phase', '$gsd-plan-phase', '/skill:gsd-plan-phase', 'gsd:plan-phase', 'gsd-plan-phase'];
    for (const [runtime, prefix] of FORMS) {
      for (const input of inputs) {
        const out = formatGsdSlash(`${input} 3`, runtime);
        assert.equal(out, `${prefix}plan-phase 3`, `${runtime} ${input}`);
        assert.equal(formatGsdSlash(out, runtime), out);
      }
    }
  });
});

describe('#6054 the advertised new-project command agrees with formatGsdSlash', () => {
  for (const runtime of Object.keys(runtimes)) {
    for (const scope of ['global', 'local']) {
      test(`${runtime} ${scope}`, () => {
        const advertised = resolveAdvertisedNewProject(runtime, scope);
        if (advertised.kind !== 'command') return;
        const expected = runtime === 'cursor'
          ? 'gsd-new-project (mention the skill name)'
          : formatGsdSlash('new-project', runtime);
        assert.equal(advertised.command, expected);
      });
    }
  }

  test('a descriptor names its reapply command in the registered form', () => {
    for (const [runtime, entry] of Object.entries(runtimes)) {
      const command = entry.runtime.hostBehaviors?.reapplyCommand;
      if (!command || command.includes('mention the skill name')) continue;
      assert.equal(command, `${formatGsdSlash('update', runtime)} --reapply`, runtime);
    }
  });
});

// A converter that maps `/gsd-…` without boundaries takes a file path for a command
// (`"$RUN_DIR"/gsd-review-*.md`).
describe('#6054 a path is never turned into a command', () => {
  const install = require('../bin/install.js');
  const conversion = require('../gsd-core/bin/lib/runtime-artifact-conversion.cjs');
  const PATHS = [
    'for f in "$RUN_DIR"/gsd-review-*.md; do',
    'for f in "$RUN_DIR"/gsd-review-*.err; do',
    'cat "$X"/gsd-review-a.md ${X}/gsd-review "$X"/gsd-review',
    'node bin/gsd-tools.cjs /gsd-tools ls /gsd-review*.md',
  ].join('\n');
  const converters = [
    ['codex', '$gsd-', (body) => conversion.convertSlashCommandsToCodexSkillMentions(body)],
    ['codex installer', '$gsd-', (body) => install.convertSlashCommandsToCodexSkillMentions(body)],
    ['pi', '/skill:gsd-', (body) => conversion.convertClaudeCommandToPiSkill(body, 'gsd-help')],
    ['kimi', '/skill:gsd-', (body) => install.convertClaudeCommandToKimiSkill(body, 'gsd-help')],
  ];

  for (const [name, prefix, convert] of converters) {
    test(`${name}: paths stay byte for byte, a command converts beside them`, () => {
      const out = convert(`${PATHS}\n(/gsd:review) "/gsd:review" (/gsd-review) "/gsd-review"`);
      assert.ok(out.includes(PATHS), out);
      assert.ok(out.includes(`(${prefix}review) "${prefix}review" (${prefix}review) "${prefix}review"`), out);
    });
  }

  test('a name behind a placeholder, a glob, a bracket, a percent or a backslash is a path', () => {
    for (const path of ['<run-dir>/gsd-review', '<dir>/gsd-review', 'skills/*/gsd-review', 'src/**/gsd-review',
      'a*/gsd-review', '[id]/gsd-review', '%APPDATA%/gsd-review', 'dir\\/gsd-review']) {
      assert.equal(formatCommandsInText(path, 'codex', NAMES), path);
      assert.equal(formatCommandsInText(path, 'pi', NAMES), path);
    }
  });

  test('a name behind a tag is a command', () => {
    for (const before of ['<b>', '</b>', '<code>', '</objective>', '<b>"']) {
      assert.equal(formatCommandsInText(`${before}/gsd-review`, 'codex', NAMES), `${before}$gsd-review`);
    }
  });

  // A star may be a glob, so behind one only `**<name>**` is a mention.
  test('directly behind a `*` only a name between exactly two stars converts', () => {
    for (const text of ['rm -rf */gsd-review', 'rm -rf */gsd-review build*', 'rm */gsd-review */gsd-progress',
      '*/gsd-review*', '**/gsd-review', '**/gsd-review *', '**/gsd-review 3**', '**/gsd-review*', '*/gsd-review**',
      '***/gsd-review**', '***/gsd-review***', 'skills/**/gsd-review**', '**"/gsd-review"**', 'ls "*"/gsd-review',
      'ls ?/gsd-review', '"<run-dir>"/gsd-review', "'<run-dir>'/gsd-review"]) {
      assert.equal(formatCommandsInText(text, 'codex', NAMES), text);
      assert.equal(formatCommandsInText(text, 'pi', NAMES), text);
    }
    for (const [open, close] of [['**', '**'], ['(**', '**)'], ['*see ', ' and more*'], ['* ', '']]) {
      assert.equal(formatCommandsInText(`${open}/gsd-review${close}`, 'codex', NAMES), `${open}$gsd-review${close}`);
      assert.equal(formatCommandsInText(`${open}/gsd-review${close}`, 'pi', NAMES), `${open}/skill:gsd-review${close}`);
    }
    assert.equal(formatCommandsInText('**$gsd-review** **$gsd-review 3**', 'pi', NAMES), '**/skill:gsd-review** **$gsd-review 3**');
    // What follows the closing stars tells a glob from the end of a mention.
    for (const [runtime, form] of [['codex', '$gsd-review'], ['pi', '/skill:gsd-review']]) {
      for (const after of ['/node_modules', '.md']) {
        assert.equal(formatCommandsInText(`**/gsd-review**${after}`, runtime, NAMES), `**/gsd-review**${after}`);
      }
      for (const after of ['.', ',']) {
        assert.equal(formatCommandsInText(`**/gsd-review**${after}`, runtime, NAMES), `**${form}**${after}`);
      }
    }
    // A `*.` ends a sentence unless a file extension follows.
    assert.equal(formatCommandsInText('*see /gsd-review*.', 'codex', NAMES), '*see $gsd-review*.');
    for (const text of ['*/gsd-review*.', '/gsd-review*.md']) assert.equal(formatCommandsInText(text, 'codex', NAMES), text);
    // A file name behind a star may open with a brace, a glob or a variable.
    for (const after of ['.{md,err}', '.*', '.$EXT', '.?', '.[ch]']) {
      for (const text of [`/gsd-review*${after}`, `**/gsd-review**${after}`]) {
        for (const runtime of ['codex', 'pi']) assert.equal(formatCommandsInText(text, runtime, NAMES), text, text);
      }
    }
  });

  // No clock: the run ends when the work is linear in the text and does not when it grows with its square.
  test('a long run of stars before many names is converted', () => {
    const text = `${'*'.repeat(100000)}${'/gsd-review '.repeat(5000)}`;
    assert.equal(formatCommandsInText(text, 'codex', NAMES), `${'*'.repeat(100000)}/gsd-review ${'$gsd-review '.repeat(4999)}`);
  });

  // Capability prose still holds `/gsd-<cmd>`, so its one mapping has the path boundaries.
  test('formatCommandsInText leaves a path and converts a mention', () => {
    const paths = '"$X"/gsd-review ${X}/gsd-review "$(pwd)"/gsd-review $(pwd)/gsd-review ls /gsd-review*.md';
    assert.equal(formatCommandsInText(paths, 'codex', NAMES), paths);
    assert.equal(
      formatCommandsInText('(/gsd-review) "/gsd-review" **/gsd-review** run /gsd-review.', 'codex', NAMES),
      '($gsd-review) "$gsd-review" **$gsd-review** run $gsd-review.',
    );
  });
});
