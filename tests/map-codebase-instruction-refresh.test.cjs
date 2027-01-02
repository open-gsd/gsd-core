// allow-test-rule: source-text-is-the-product #7107
// The workflow's shell fences are what the runtime runs, so these tests run them; goes if the step leaves markdown.

/**
 * #7107: after map-codebase, the instruction file's fallback sections are filled from the map.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runGsdTools, createTempGitProject, cleanup } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { gsdRunPrelude } = require('./helpers/gsd-run-prelude.cjs');
const { runHook, requireExited } = require('./helpers/process-seam.cjs');
const { execGit } = require('../gsd-core/bin/lib/shell-command-projection.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const WORKFLOW = path.join(__dirname, '..', 'gsd-core', 'workflows', 'map-codebase.md');
const DOCS = ['STACK', 'CONVENTIONS', 'ARCHITECTURE'];
const FALLBACKS = [
  'Technology stack not yet documented.',
  'Conventions not yet established.',
  'Architecture not yet mapped.',
];
// The texts written before #7107.
const OLD_TEXTS = {
  'Technology stack not yet documented.':
    'Technology stack not yet documented. Will populate after codebase mapping or first phase.',
  'Conventions not yet established.':
    'Conventions not yet established. Will populate as patterns emerge during development.',
};

/** The bash fences of one step of the workflow. */
function stepFences(name) {
  const fences = [];
  let inStep = false;
  let fence = null;
  for (const line of splitLines(fs.readFileSync(WORKFLOW, 'utf8'))) {
    if (line.startsWith(`<step name="${name}"`)) inStep = true;
    else if (inStep && line.startsWith('</step>')) break;
    else if (inStep && line === '```bash') fence = [];
    else if (fence && line === '```') {
      fences.push(fence.join('\n'));
      fence = null;
    } else if (fence) fence.push(line);
  }
  return fences;
}

/** The refresh step's fences: the check, then the refresh. */
const refreshFences = () => stepFences('refresh_instruction_file');

describe('#6053: map-codebase stamps only documents in its own folder', () => {
  const ALL = ['STACK', 'INTEGRATIONS', 'ARCHITECTURE', 'STRUCTURE', 'CONVENTIONS', 'TESTING', 'CONCERNS'];
  const OWN = '.planning/workstreams/a/codebase';
  const SHARED = '.planning/codebase';
  let dir;

  beforeEach(() => {
    dir = createTempGitProject('gsd stamp '); // the path holds spaces
    write(SHARED, ['STRUCTURE', 'ARCHITECTURE']);
  });

  afterEach(() => cleanup(dir));

  function write(folder, docs) {
    fs.mkdirSync(path.join(dir, folder), { recursive: true });
    for (const doc of docs) fs.writeFileSync(path.join(dir, folder, `${doc}.md`), `# ${doc}\n`);
  }

  const stamped = (folder, doc) => fs.readFileSync(path.join(dir, folder, `${doc}.md`), 'utf8').includes('last_mapped_commit');

  /** The step's shell block, with the folder init would report filled in. */
  function stamp(folder, ws, selection = '') {
    const [block] = stepFences('stamp_codebase_map');
    const codebaseDir = path.join(dir, folder).replace(/'/g, `'\\''`);
    return requireExited(
      runHook('-c', [`GSD_WS='${ws}'\nUPDATED_DOCS='${selection}'\n${gsdRunPrelude()}${block.replace('{codebase_dir}', () => codebaseDir)}`], {
        interpreter: 'bash',
        cwd: dir,
        env: isolatedEnv({ home: dir }),
      }),
      'stamp fence',
    );
  }

  test('nothing written: stops, and the project map is not stamped', () => {
    write(OWN, []);
    const r = stamp(OWN, '--ws a');
    assert.equal(r.exitCode, 1, r.stdout);
    assert.match(r.stderr, /nothing stamped/);
    assert.equal(stamped(SHARED, 'STRUCTURE'), false);
  });

  for (const [label, docs] of [['only ARCHITECTURE.md written', ['ARCHITECTURE']], ['all seven written', ALL]]) {
    test(`${label}: stamps the workstream's documents and leaves the project's`, () => {
      write(OWN, docs);
      const r = stamp(OWN, '--ws a');
      assert.equal(r.exitCode, 0, r.stderr);
      const out = JSON.parse(r.stdout);
      assert.equal(out.codebase_dir, OWN);
      assert.deepEqual(out.stamped.sort(), docs.map((doc) => `${doc}.md`).sort());
      for (const doc of ['STRUCTURE', 'ARCHITECTURE']) assert.equal(stamped(SHARED, doc), false, doc);
    });
  }

  test('an Update run: stamps only the selected documents and names one that is missing', () => {
    write(OWN, ['STACK', 'STRUCTURE', 'TESTING']);
    const r = stamp(OWN, '--ws a', 'STACK.md,TESTING.md,CONCERNS.md');
    assert.equal(r.exitCode, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).stamped.sort(), ['STACK.md', 'TESTING.md']);
    assert.match(r.stderr, /Not stamped, not found: CONCERNS\.md/);
    assert.equal(stamped(OWN, 'STRUCTURE'), false);
  });

  test('without a workstream: stamps every document that is there', () => {
    const r = stamp(SHARED, '');
    assert.equal(r.exitCode, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.codebase_dir, SHARED);
    assert.deepEqual(out.stamped.sort(), ['ARCHITECTURE.md', 'STRUCTURE.md']);
  });
});

describe('#7107: map-codebase fills the instruction file', () => {
  let dir;
  let file;

  beforeEach(() => {
    dir = createTempGitProject('gsd refresh '); // the path holds spaces
    file = path.join(dir, '.claude', 'CLAUDE.md');
    write('.planning/PROJECT.md', '# Demo\n\n## What This Is\n\nA small demo.\n');
  });

  afterEach(() => cleanup(dir));

  function write(rel, content) {
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }

  const read = () => fs.readFileSync(file, 'utf8');
  const head = () => execGit(['rev-parse', 'HEAD'], { cwd: dir }).stdout.trim();

  function generate() {
    const result = runGsdTools('generate-claude-md --output .claude/CLAUDE.md', dir);
    assert.ok(result.success, result.error);
  }

  function commitAll() {
    execGit(['add', '-A'], { cwd: dir });
    execGit(['commit', '-m', 'seed'], { cwd: dir });
  }

  function writeMap(docs = DOCS) {
    for (const doc of docs) write(`.planning/codebase/${doc}.md`, `# ${doc}\n\n- mapped-${doc}\n`);
  }

  function bash(script) {
    const r = requireExited(
      runHook('-c', [`set -e\n${gsdRunPrelude()}${script}`], {
        interpreter: 'bash',
        cwd: dir,
        env: isolatedEnv({ home: dir, override: { GSD_WS: '' } }),
      }),
      'refresh fence',
    );
    assert.equal(r.exitCode, 0, r.stderr);
    return r.stdout;
  }

  /** Run the step as the workflow does, answering yes when it would ask. Returns the stale list. */
  function refresh() {
    const [check, apply] = refreshFences();
    if (!check) return '';
    const out = bash(check.replace('<runtime>', 'claude'));
    const stale = /^STALE_SECTIONS=(.*)$/m.exec(out)[1];
    if (stale) bash(apply.replace('<instruction file>', '.claude/CLAUDE.md'));
    return stale;
  }

  function assertFilled(docs) {
    const content = read();
    DOCS.forEach((doc, i) => {
      const filled = docs.includes(doc);
      assert.equal(content.includes(`mapped-${doc}`), filled, `${doc} content`);
      assert.equal(content.includes(FALLBACKS[i]), !filled, `${doc} fallback`);
    });
  }

  for (const [label, rewrite] of [
    ['the current fallback texts', (text) => text],
    [
      'the fallback texts of an earlier version',
      (text) => Object.entries(OLD_TEXTS).reduce(
        (out, [now, old]) => out.replace(out.includes(old) ? old : now, old),
        text,
      ),
    ],
  ]) {
    test(`fills the three sections of a file holding ${label}`, () => {
      generate();
      fs.writeFileSync(file, rewrite(read()));
      commitAll();
      writeMap();
      const before = head();

      assert.equal(refresh(), 'stack conventions architecture');
      assertFilled(DOCS);
      assert.notEqual(head(), before, 'the refreshed file is committed');
      assert.equal(refresh(), '', 'nothing left to ask about');
    });
  }

  test('asks about and fills the sections of a CRLF file', () => {
    generate();
    fs.writeFileSync(file, read().replace(/\n/g, '\r\n'));
    commitAll();
    writeMap();

    assert.equal(refresh(), 'stack conventions architecture');
    assertFilled(DOCS);
    assert.equal(refresh(), '');
  });

  test('keeps a section with a hand-added line and fills the others', () => {
    generate();
    fs.writeFileSync(file, read().replace(FALLBACKS[1], `${FALLBACKS[1]}\n\nUse tabs.`));
    commitAll();
    writeMap();

    assert.equal(refresh(), 'stack architecture');

    const content = read();
    assert.ok(content.includes('Use tabs.'));
    assert.ok(!content.includes('mapped-CONVENTIONS'));
    assert.ok(content.includes('mapped-STACK') && content.includes('mapped-ARCHITECTURE'));
    assert.equal(refresh(), '', 'a second map does not ask about the kept edit');
  });

  test('does not ask about a user note that quotes a placeholder', () => {
    writeMap();
    generate();
    fs.appendFileSync(file, `\nNote: "${FALLBACKS[0]}" is what GSD prints.\n`);
    assert.equal(refresh(), '');
  });

  test('does not ask about a placeholder in a file that holds other markers only', () => {
    write('.claude/CLAUDE.md', `${FALLBACKS[1]}\n\n<!-- GSD:profile-start -->\nx\n<!-- GSD:profile-end -->\n`);
    writeMap();
    assert.equal(refresh(), '');
  });

  test('does not ask for an empty map document', () => {
    generate();
    writeMap(['CONVENTIONS', 'ARCHITECTURE']);
    write('.planning/codebase/STACK.md', '');
    assert.equal(refresh(), 'conventions architecture');
  });

  test('creates no instruction file', () => {
    writeMap();
    assert.equal(refresh(), '');
    assert.equal(fs.existsSync(file), false);
  });

  test('leaves a file without GSD markers untouched', () => {
    const handMade = `# Mine\n\n${FALLBACKS.join('\n')}\n`;
    write('.claude/CLAUDE.md', handMade);
    writeMap();
    assert.equal(refresh(), '');
    assert.equal(read(), handMade);
  });

  for (const mode of ['embed', 'link']) {
    test(`writes correct sections in ${mode} mode`, () => {
      write('.planning/config.json', JSON.stringify({ claude_md_assembly: { mode } }));
      generate();
      commitAll();
      writeMap();

      refresh();

      const content = read();
      for (const doc of DOCS) {
        assert.equal(content.includes(`@../.planning/codebase/${doc}.md`), mode === 'link', doc);
        assert.equal(content.includes(`mapped-${doc}`), mode === 'embed', doc);
      }
      for (const fallback of FALLBACKS) assert.ok(!content.includes(fallback), fallback);
    });
  }

  test('fills only the section whose map document exists', () => {
    generate();
    commitAll();
    writeMap(['STACK']);

    assert.equal(refresh(), 'stack');
    assertFilled(['STACK']);
  });

  test('reports the commit result and makes no commit when the refresh changes nothing', () => {
    writeMap();
    generate();
    commitAll();
    const before = head();
    const content = read();

    const [, apply] = refreshFences();
    const out = bash(apply.replace('<instruction file>', '.claude/CLAUDE.md'));

    assert.ok(out.includes('nothing_to_commit'), out);
    assert.equal(head(), before);
    assert.equal(read(), content);
  });

  test('a new file promises no automatic refresh', () => {
    generate();
    assert.ok(!read().includes('Will populate'));
  });
});
