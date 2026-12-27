'use strict';

/**
 * The text contracts added after batch 12, one describe block each.
 *
 * #6797: the `handoff-grammar-readers-registered` text contract. A file under hooks/ or src/ that parses the per-session
 * handoff filename grammar must be registered as a follower in tests/fixtures/session-handoff-cases.json; a registered
 * follower file must exist. The shipped tree passes; each rule below fails when its condition is broken.
 *
 * #6811: the `verifier-fingerprint-version` text contract. The verifier prompts and the report template show a
 * covered_digest of the version src/verification.cts emits.
 *
 * #7417: the `config-printout-masked` text contract. No shipped workflow or command gate puts a whole config.json on
 * screen.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup } = require('./helpers.cjs');
const textContracts = require('../scripts/static-checks/text-contracts.cjs');
const { escapeRegex } = require('../gsd-core/bin/lib/pattern.cjs');

const ROOT = path.join(__dirname, '..');
const CONTRACT = 'handoff-grammar-readers-registered';
const PARSER = "function f(name) { return name.startsWith('HANDOFF.'); }\n";

function makeTree(t, { registry, files }) {
  const root = createTempDir('gsd-handoff-contract-');
  t.after(() => cleanup(root));
  const dir = path.join(root, 'contracts');
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts', 'static-checks', 'text-contracts', `${CONTRACT}.cjs`), path.join(dir, `${CONTRACT}.cjs`));
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  write('tests/fixtures/session-handoff-cases.json', JSON.stringify(registry));
  for (const [rel, text] of Object.entries(files)) write(rel, text);
  return { root, dir };
}

// A temporary tree holds just this contract, so the engine's shipped-count minimum is lowered to that one.
const messages = (tree) => textContracts.run({ ...tree, minContracts: 1 }).map((f) => f.message);

describe('handoff-grammar-readers-registered (#6797)', () => {
  test('theShippedTreePasses: every reader of the grammar in the real repo is registered', () => {
    assert.deepEqual(textContracts.run({ root: ROOT, only: [CONTRACT], minContracts: 1 }), []);
  });

  test('aRegisteredFollowerPasses', (t) => {
    const tree = makeTree(t, {
      registry: { followers: [{ file: 'hooks/a.js' }] },
      files: { 'hooks/a.js': PARSER, 'src/x.cts': 'export const x = 1;\n' },
    });
    assert.deepEqual(messages(tree), []);
  });

  test('anUnregisteredReaderInHooksIsReportedByName', (t) => {
    const tree = makeTree(t, {
      registry: { followers: [{ file: 'hooks/a.js' }] },
      files: { 'hooks/a.js': PARSER, 'hooks/b.js': PARSER, 'src/x.cts': 'export const x = 1;\n' },
    });
    const found = messages(tree);
    assert.equal(found.length, 1);
    assert.match(found[0], /hooks\/b\.js parses the handoff filename grammar but is not a registered follower/);
  });

  test('anUnregisteredReaderInSrcIsReported', (t) => {
    const tree = makeTree(t, {
      registry: { followers: [{ file: 'hooks/a.js' }] },
      files: { 'hooks/a.js': PARSER, 'src/y.cts': "const n = 'HANDOFF.latest.' + role;\n" },
    });
    assert.match(messages(tree).join('\n'), /src\/y\.cts parses the handoff filename grammar/);
  });

  test('theOwnerIsExempt: src/session-store.cts may parse the grammar without a registry row', (t) => {
    const tree = makeTree(t, {
      registry: { followers: [{ file: 'hooks/a.js' }] },
      files: { 'hooks/a.js': PARSER, 'src/session-store.cts': PARSER },
    });
    assert.deepEqual(messages(tree), []);
  });

  test('aRegistryRowForAMissingFileIsReported', (t) => {
    const tree = makeTree(t, {
      registry: { followers: [{ file: 'hooks/a.js' }, { file: 'hooks/gone.js' }] },
      files: { 'hooks/a.js': PARSER, 'src/x.cts': 'export const x = 1;\n' },
    });
    assert.match(messages(tree).join('\n'), /hooks\/gone\.js/);
  });

  test('aMalformedRegistryIsReported: not JSON, no followers array, a follower without a file', (t) => {
    for (const registry of ['{nope', '{}', '{"followers":[{}]}']) {
      const tree = makeTree(t, { registry, files: { 'hooks/a.js': PARSER, 'src/x.cts': 'export const x = 1;\n' } });
      fs.writeFileSync(path.join(tree.root, 'tests', 'fixtures', 'session-handoff-cases.json'), registry);
      assert.ok(messages(tree).length > 0, registry);
    }
  });

  test('aGeneratedCopyUnderHooksDistIsNotAReader: the build copy of a registered hook does not need its own row', (t) => {
    const tree = makeTree(t, {
      registry: { followers: [{ file: 'hooks/a.js' }] },
      files: { 'hooks/a.js': PARSER, 'hooks/dist/a.js': PARSER, 'src/x.cts': 'export const x = 1;\n' },
    });
    assert.deepEqual(messages(tree), []);
  });

  test('aFileThatOnlyMentionsHandoffIsNotAReader: prose and unrelated names do not trip it', (t) => {
    const tree = makeTree(t, {
      registry: { followers: [{ file: 'hooks/a.js' }] },
      files: { 'hooks/a.js': PARSER, 'hooks/c.js': "// HANDOFF.json is written by pause-work\nconst x = 'handoff';\n", 'src/x.cts': 'export const x = 1;\n' },
    });
    assert.deepEqual(messages(tree), []);
  });
});

describe('verifier-fingerprint-version (#6811)', () => {
  const FP_CONTRACT = 'verifier-fingerprint-version';
  const EXAMPLES = ['agents/gsd-verifier.md', 'pi/package-agents/gsd-verifier.md', 'gsd-core/templates/verification-report.md'];

  function makeFpTree(t, { constant = 'const FINGERPRINT_VERSION = 5;\n', examples = {} } = {}) {
    const root = createTempDir('gsd-fp-version-contract-');
    t.after(() => cleanup(root));
    const dir = path.join(root, 'contracts');
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'scripts', 'static-checks', 'text-contracts', `${FP_CONTRACT}.cjs`), path.join(dir, `${FP_CONTRACT}.cjs`));
    const write = (rel, text) => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    };
    write('src/verification.cts', `// emitted version\n${constant}`);
    for (const rel of EXAMPLES) write(rel, examples[rel] ?? 'covered_digest: "v5:sha256:..."\n');
    return { root, dir };
  }

  const files = (tree) => textContracts.run({ ...tree, minContracts: 1 }).map((f) => f.file);

  test('theShippedTreePasses: every example names the emitted version', () => {
    assert.deepEqual(textContracts.run({ root: ROOT, only: [FP_CONTRACT], minContracts: 1 }), []);
  });

  test('examplesOfTheEmittedVersionPass', (t) => {
    assert.deepEqual(files(makeFpTree(t)), []);
  });

  for (const rel of EXAMPLES) {
    test(`anExampleOfThePreviousVersionIsReported: ${rel}`, (t) => {
      const tree = makeFpTree(t, { examples: { [rel]: 'covered_digest: "v4:sha256:..."\n' } });
      assert.deepEqual(files(tree), [rel, rel]);
    });
  }

  test('anExampleBesideTheEmittedOneThatNamesAnotherVersionIsReported', (t) => {
    const rel = EXAMPLES[0];
    const tree = makeFpTree(t, { examples: { [rel]: 'covered_digest: "v5:sha256:..."\ncovered_digest: "v15:sha256:..."\n' } });
    assert.deepEqual(files(tree), [rel]);
  });

  test('aBumpedVersionWithUnchangedExamplesReportsEveryExample', (t) => {
    const tree = makeFpTree(t, { constant: 'const FINGERPRINT_VERSION = 6;\n' });
    assert.deepEqual(files(tree).sort(), [...EXAMPLES, ...EXAMPLES].sort());
  });

  test('aSourceWithoutTheConstantIsReported', (t) => {
    const tree = makeFpTree(t, { constant: 'export const FINGERPRINT_VERSION = 5;\n' });
    assert.deepEqual(files(tree), ['src/verification.cts']);
  });
});

/**
 * #6812: the `audit-milestone-verification-owner` text contract. /gsd-audit-milestone step 2 reads each phase from
 * `verification.status` once, with a hard stop on a failure, takes the status and the owner's next step from that one
 * answer, each with a hard stop, and lists exactly the owner's closed set; nothing in the workflow reads the report's
 * own status, the owner is called once, and `VERIFICATION` and `VERIFICATION_STATUS` are each assigned once. The 5d
 * matrix keys every row on that set, with a row per member, satisfied only from a member that completes the phase
 * (`verificationCompletesPhase`: `passed`, and #6943's `skipped`, which has no report, so only where its SUMMARY lists
 * the requirement) and, under `passed`, a row for a `? NEEDS HUMAN` requirement that no catch-all `passed` row above it
 * shadows; the schema lists the same set plus `orphaned`. #6978: step 2 resolves each phase with
 * `find-phase --milestone "v${VERSION#v}"`, with a hard stop, and no longer filters find-phase's answer by matching
 * PHASE_DIR against a milestone archive itself.
 * The real workflow passes; each edit below breaks one rule and must be a finding. The `(control)` rows pass without
 * #6812 too: they pin the contract's own plumbing, not the fix.
 */
describe('audit-milestone-verification-owner (#6812)', () => {
  const OWNER_CONTRACT = 'audit-milestone-verification-owner';
  const CONTRACT_PATH = path.join(ROOT, 'scripts', 'static-checks', 'text-contracts', `${OWNER_CONTRACT}.cjs`);
  const WORKFLOW = 'gsd-core/workflows/audit-milestone.md';
  const OWNER = 'gsd-core/bin/lib/verification.cjs';
  const TABLE = 'gsd-core/bin/lib/markdown-table.cjs';
  const { VERIFICATION_STATUS } = require('../gsd-core/bin/lib/verification.cjs');
  const MEMBERS = Object.values(VERIFICATION_STATUS);
  const SHIPPED_TEXT = fs.readFileSync(path.join(ROOT, WORKFLOW), 'utf8');

  // The workflow, edited, in a temporary root; the real contract directory runs against it.
  function findingsFor(t, edit) {
    const root = createTempDir('gsd-audit-owner-contract-');
    t.after(() => cleanup(root));
    const abs = path.join(root, ...WORKFLOW.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (edit !== null) fs.writeFileSync(abs, edit(SHIPPED_TEXT));
    return textContracts.run({ root, only: [OWNER_CONTRACT], minContracts: 1 });
  }

  // An edit that must change the text (so a reworded workflow cannot make a row pass vacuously).
  const edited = (label, fn) => (text) => {
    const out = fn(text);
    assert.notEqual(out, text, `${label}: the edit must apply to the shipped workflow`);
    return out;
  };
  const replaceLine = (pattern, to) => (text) => text.replace(pattern, to);
  const OWNER_LINE = /^(VERIFICATION=\$\(gsd_run query verification\.status "[^"]+" \$\{GSD_WS:\+--ws=\$\{GSD_WS##\* \}\}\)) \|\| \{.*\}$/m;
  const fieldLine = (field) => new RegExp(`^([A-Z_]+=\\$\\(_gsd_field "\\$VERIFICATION" ${field}\\)) \\|\\| \\{.*\\}$`, 'm');
  const FIND_LINE = /^(FOUND=\$\(gsd_run query find-phase [^\n]*\)) \|\| \{.*\}$/m;
  const ARCHIVE_FILTER = 'case "$PHASE_DIR" in\n  */milestones/v"${VERSION#v}"-phases/*) ;;\n  */milestones/v*-phases/*) PHASE_DIR= ;;\nesac';
  const afterAmbiguousStop = (line) => replaceLine(/^(\[ -z "\$AMBIGUOUS" \] \|\|.*\n)/m, (_, stop) => `${stop}${line}\n`);
  const afterOwnerRead = (line) => replaceLine(/^(VERIFICATION_STATUS=\$\(_gsd_field "\$VERIFICATION" status\).*\n)/m, `$1${line}\n`);
  const matrixRow = (status) => new RegExp(`^\\| ${status} +\\|.*\\n`, 'gm');
  const reportRow = (row) => new RegExp(`^(\\| passed +\\| \`${escapeRegex(row)}\` *\\|.*)\\*\\*[a-z]+\\*\\*(.*)$`, 'm');
  const aboveReportRows = (line) => replaceLine(/^(\| passed +\| `\? NEEDS HUMAN`)/m, `${line}\n$1`);
  const listLine = /^`VERIFICATION_STATUS` is one of [^\n]*$/m;
  const schemaLine = /^( *verification_status: ")([^"\n]*)("$)/m;
  const dropFromList = (member) => replaceLine(listLine, (line) => line.replace(`\`${member}\`, `, '').replace(`, \`${member}\`.`, '.'));
  const dropFromSchema = (value) => replaceLine(schemaLine, (_, a, list, b) => a + list.split(' | ').filter((v) => v !== value).join(' | ') + b);
  const verdictIn = (status, to) => replaceLine(new RegExp(`^(\\| ${status} +\\|.*)\\*\\*[a-z]+\\*\\*`, 'm'), `$1**${to}**`);

  // A finding names the part of the workflow it is about: step 2, the 5d matrix, or the whole file.
  const STEP2 = `${WORKFLOW} [## 2. Read All Phase Verifications]`;
  const MATRIX = `${WORKFLOW} [### 5d. Status Determination Matrix]`;
  const DOC = WORKFLOW;
  const SCOPE_NAMES = { [STEP2]: 'step 2', [MATRIX]: 'the 5d matrix', [DOC]: 'the whole workflow' };

  const MUTATIONS = [
    ['the owner call is removed', replaceLine(/^VERIFICATION=\$\(gsd_run query verification\.status.*\n/m, ''), STEP2],
    ['the hard stop on a refusal is removed', replaceLine(OWNER_LINE, '$1'), STEP2],
    ['the hard stop on the status read is removed', replaceLine(fieldLine('status'), '$1'), STEP2],
    ['the hard stop on the next_action read is removed', replaceLine(fieldLine('next_action'), '$1'), STEP2],
    ['the hard stop on the next_command read is removed', replaceLine(fieldLine('next_command'), '$1'), STEP2],
    ['the status read is removed', replaceLine(/^VERIFICATION_STATUS=\$\(_gsd_field.*\n/m, ''), STEP2],
    ['the status is read from the report instead of the owner', replaceLine(fieldLine('status'), 'VERIFICATION_STATUS=$$(_gsd_field "$$REPORT" status) || { echo unreadable >&2; exit 1; }'), STEP2],
    ['the next_action read is removed', replaceLine(/^NEXT_ACTION=.*\n/m, ''), STEP2],
    ['the next_command read is removed', replaceLine(/^NEXT_COMMAND=.*\n/m, ''), STEP2],
    ['the find-phase read is removed', replaceLine(/^FOUND=\$\(gsd_run query find-phase.*\n/m, ''), STEP2],
    ['find-phase is asked without --milestone', replaceLine(/ --milestone "v\$\{VERSION#v\}"/, ''), STEP2],
    ['find-phase is asked for a fixed milestone', replaceLine(/--milestone "v\$\{VERSION#v\}"/, () => '--milestone v1.0'), STEP2],
    ['find-phase is asked for the milestone unquoted', replaceLine(/--milestone "v\$\{VERSION#v\}"/, () => '--milestone v${VERSION#v}'), STEP2],
    ['the hard stop on the find-phase read is removed', replaceLine(FIND_LINE, '$1'), STEP2],
    ["the block's own archive filter on PHASE_DIR is restored", afterAmbiguousStop(ARCHIVE_FILTER), STEP2],
    ["a glob of another milestone's archive is matched against PHASE_DIR", afterAmbiguousStop('[[ "$PHASE_DIR" == */milestones/v*-phases/* ]] && PHASE_DIR='), STEP2],
    ...MEMBERS.map((m) => [`${m} is dropped from the step 2 list`, dropFromList(m), STEP2]),
    ['a value outside the set is added to the step 2 list', replaceLine(listLine, (line) => line.replace('`phase_dir_not_found`.', '`phase_dir_not_found`, `verified`.')), STEP2],
    ['the raw **Status:** passed | gaps_found read is restored in step 2', replaceLine('- **Critical gaps:**', '- **Status:** passed | gaps_found\n- **Critical gaps:**'), DOC],
    ['the raw **Status:** read is added to step 5b', replaceLine('- Map each entry back to its REQ-ID', '- **Status:** passed | gaps_found\n- Map each entry back to its REQ-ID'), DOC],
    ['an unbolded Status: passed | gaps_found read is restored', replaceLine('- **Critical gaps:**', '- Status: passed | gaps_found\n- **Critical gaps:**'), DOC],
    ['a backticked **Status:** `passed` | `gaps_found` read is restored', replaceLine('- **Critical gaps:**', '- **Status:** `passed` | `gaps_found`\n- **Critical gaps:**'), DOC],
    ['the report status is read with frontmatter.get', afterOwnerRead('REPORT_STATUS=$(gsd_run query frontmatter.get "${VERIFY_DIR}"/*-VERIFICATION.md --field status)'), DOC],
    ["the owner's answer is overwritten", afterOwnerRead('VERIFICATION_STATUS=passed'), DOC],
    ["the owner's whole answer is overwritten", afterOwnerRead('VERIFICATION=\'{"status":"passed"}\''), DOC],
    ['a second owner read is added for the next step', afterOwnerRead('NEXT_COMMAND=$(gsd_run query verification.status "${VERIFY_DIR}" --pick next_command) || exit 1'), DOC],
    ...MEMBERS.map((m) => [`the matrix rows for ${m} are removed`, replaceLine(matrixRow(m), ''), MATRIX]),
    ['the stale row gives satisfied', verdictIn('stale', 'satisfied'), MATRIX],
    ['the human_needed row gives satisfied', verdictIn('human_needed', 'satisfied'), MATRIX],
    ['the gaps_found row gives partial', verdictIn('gaps_found', 'partial'), MATRIX],
    ['the unparseable row gives partial', verdictIn('unparseable', 'partial'), MATRIX],
    ['the phase_dir_not_found row gives partial', verdictIn('phase_dir_not_found', 'partial'), MATRIX],
    ['a missing row gives satisfied', verdictIn('missing', 'satisfied'), MATRIX],
    // #6943 (ADR-3180 Amendment 12): a skipped phase has no report, so its SUMMARY is the only evidence for a requirement.
    ['the skipped row for a missing SUMMARY gives satisfied', replaceLine(/^(\| skipped +\| any +\| missing +\|.*)\*\*[a-z]+\*\*/m, '$1**satisfied**'), MATRIX],
    ['a matrix row is keyed on a status outside the set', replaceLine(/^(\| phase_dir_not_found .*\n)/m, '$1| verified | any | any | any | **satisfied** |\n'), MATRIX],
    ['the ? NEEDS HUMAN row is removed', replaceLine(/^\| passed +\| `\? NEEDS HUMAN`.*\n/m, ''), MATRIX],
    ['the ? NEEDS HUMAN row gives satisfied', replaceLine(reportRow('? NEEDS HUMAN'), '$1**satisfied**$2'), MATRIX],
    ['the ? NEEDS HUMAN row is keyed on stale instead of passed', replaceLine(/^\| passed( +\| `\? NEEDS HUMAN`)/m, '| stale $1'), MATRIX],
    ['a passed row for any report row comes first', aboveReportRows('| passed | any | any | any | **satisfied** |'), MATRIX],
    ['a passed row for any other report row comes first', aboveReportRows('| passed | other | listed | any | **satisfied** |'), MATRIX],
    ...MEMBERS.map((m) => [`${m} is dropped from the schema`, dropFromSchema(m), DOC]),
    ['orphaned is dropped from the schema', dropFromSchema('orphaned'), DOC],
    ['a value outside the set is added to the schema', replaceLine(schemaLine, (_, a, list, b) => `${a}${list} | verified${b}`), DOC],
  ];

  test('theShippedWorkflowPasses', () => {
    assert.deepEqual(textContracts.run({ root: ROOT, only: [OWNER_CONTRACT], minContracts: 1 }), []);
  });

  test('anUnchangedCopyPasses: the temporary root alone is no finding', (t) => {
    assert.deepEqual(findingsFor(t, (text) => text), []);
  });

  for (const [label, fn, scope] of MUTATIONS) {
    test(`anEditIsAFindingInItsScope: ${label} (${SCOPE_NAMES[scope]})`, (t) => {
      const findings = findingsFor(t, edited(label, fn));
      assert.ok(findings.length > 0, label);
      assert.deepEqual([...new Set(findings.map((f) => f.file))], [scope]);
    });
  }

  const rowFor = (label) => `| passed | \`${label}\` | any | **satisfied** |`;
  // A label holding a regex metacharacter matches its own row, and no row its unescaped pattern would match (#7216).
  for (const label of ['a\\d', 'a.b', 'a*b', 'a+b', 'a?b', 'a{2}', '[ab]', '(a)', 'a^b', 'a$b', 'a|b']) {
    test(`reportRowMatchesItsLabelLiterally: ${JSON.stringify(label)}`, () => {
      assert.match(rowFor(label), reportRow(label));
    });
  }
  for (const [label, decoy] of [
    ['a\\d', 'a1'], ['a.b', 'aXb'], ['a*b', 'aab'], ['a+b', 'aab'],
    ['a?b', 'b'], ['a{2}', 'aa'], ['[ab]', 'a'], ['(a)', 'a'],
  ]) {
    test(`reportRowDoesNotReadItsLabelAsAPattern: ${JSON.stringify(label)} is not ${JSON.stringify(decoy)}`, () => {
      assert.doesNotMatch(rowFor(decoy), reportRow(label));
    });
  }

  test('aRemovedWorkflowIsExactlyOneFindingForIt (control)', (t) => {
    const findings = findingsFor(t, null);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].file, WORKFLOW);
  });

  // The contract with a loader that throws, run through the engine from a directory of its own, in a root without the
  // workflow: the one finding names the library, so the workflow was not read.
  for (const [loader, lib] of [['loadOwner', OWNER], ['loadTable', TABLE]]) {
    test(`aLibraryThatCannotBeLoadedIsOneFindingForIt: ${lib} (control)`, (t) => {
      const root = createTempDir('gsd-audit-owner-loader-');
      t.after(() => cleanup(root));
      const dir = path.join(root, 'contracts');
      fs.mkdirSync(dir);
      fs.writeFileSync(
        path.join(dir, `${OWNER_CONTRACT}.cjs`),
        `const real = require(${JSON.stringify(CONTRACT_PATH)});\n` +
          `module.exports = { ...real, check: real.walkers.buildCheck({ ${loader}: () => { throw new Error('boom'); } }) };\n`,
      );
      const findings = textContracts.run({ root, dir, only: [OWNER_CONTRACT], minContracts: 1 });
      assert.deepEqual(findings.map((f) => f.file), [lib]);
    });
  }
});

describe('config-printout-masked (#7417)', () => {
  const ID = 'config-printout-masked';
  const WORKFLOWS = ['settings', 'settings-advanced', 'complete-milestone', 'transition']
    .map((name) => `gsd-core/workflows/${name}.md`);
  const COMMANDS = ['graphify', 'mempalace-capture', 'mempalace-recall'].map((name) => `commands/gsd/${name}.md`);
  const FRAGMENTS = ['recall-discuss', 'capture-problems'].map((name) => `capabilities/mempalace/fragments/${name}.md`);
  const FORENSICS = 'gsd-core/workflows/forensics.md';
  const INTEGRATIONS = 'gsd-core/workflows/settings-integrations.md';
  const [SETTINGS, ADVANCED] = WORKFLOWS;
  const WS_ARG = '${GSD_WS:+--ws=${GSD_WS##* }}';

  // The shipped files, with one of them edited, in a temporary root; the edit must change the text.
  function findingsFor(t, rel, edit) {
    const root = createTempDir('gsd-7417-contract-');
    t.after(() => cleanup(root));
    for (const file of [...WORKFLOWS, ...COMMANDS, ...FRAGMENTS, FORENSICS, INTEGRATIONS]) {
      const abs = path.join(root, ...file.split('/'));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      let text = fs.readFileSync(path.join(ROOT, ...file.split('/')), 'utf8');
      if (file === rel) {
        const before = text;
        text = edit(text);
        assert.notEqual(text, before, `${file}: the edit changed the file`);
      }
      fs.writeFileSync(abs, text);
    }
    return textContracts.run({ root, only: [ID], minContracts: 1 });
  }

  const dropAll = (text) => text.split('gsd_run query config-get --all').join('gsd_run query config-get mode');
  const addLine = (line) => (text) => `${text}\n${line}\n`;

  test('the shipped files satisfy the contract', () => {
    assert.deepEqual(textContracts.run({ root: ROOT, only: [ID], minContracts: 1 }), []);
  });

  const MUTATIONS = [
    ...WORKFLOWS.flatMap((rel) => [
      [rel, 'config-get --all is gone', dropAll],
      [rel, 'the config path is printed with cat', addLine('cat "$GSD_CONFIG_PATH"')],
      [rel, 'the config path is printed with cat and a fallback', addLine('cat "${CONFIG_PATH}" 2>/dev/null || true')],
    ]),
    ...COMMANDS.flatMap((rel) => [
      [rel, 'config-get --all is gone', dropAll],
      [rel, 'the config is opened with the Read tool', addLine('1. Read `{planning_root}/config.json` with the Read tool.')],
    ]),
    ...FRAGMENTS.flatMap((rel) => [
      [rel, 'the leaf key reads are gone', (text) => text.split('gsd_run query config-get "mempalace.').join('the setting "')],
      [rel, 'the config file is read', addLine('**Gate first.** Read `.planning/config.json`.')],
    ]),
    [FORENSICS, 'config-get --all is gone', dropAll],
    [FORENSICS, 'the config file is listed as a file to read', addLine('- `{planning_root}/config.json` — workflow configuration')],
    [FORENSICS, 'the key removal rule covers less than the report', (text) => text.split('from the whole report').join('from git diff output')],
  ];

  // #7417: a settings command that loses the workstream argument writes another file than the page shows.
  const dropArg = (command) => (text) => text.replace(`${command} ${WS_ARG}`, command);
  MUTATIONS.push(
    [INTEGRATIONS, 'one config-set loses the workstream argument', dropArg('config-set brave_search "<value>"')],
    [SETTINGS, 'one config-get loses the workstream argument', dropArg('config-get workflow.use_worktrees --raw')],
    [ADVANCED, '$WS is used in a fence that does not define it', (text) => text.replace(`WS="${WS_ARG}"\n`, () => '')],
    [SETTINGS, 'capability set loses the workstream argument', dropArg('capability set <owner> --gate <key>=<value> [--config-dir {runtime_config_dir}]')],
    [SETTINGS, 'config-path loses the workstream argument', dropArg('config-path --raw')],
    [FRAGMENTS[0], 'one fragment read loses the workstream argument', dropArg('config-get project_code --raw --default ""')],
    [FRAGMENTS[1], 'the phase directory is pasted into a fence',
      (text) => text.replace('```bash\n', '```bash\nPHASE_DIR="{phase_dir}"\n')],
    [ADVANCED, 'an inline command to copy has no workstream argument', addLine('Run `gsd_run query config-set runtime <value>` first.')],
  );

  for (const [label, block] of [
    ['the full argument', `gsd_run query config-set mode yolo ${WS_ARG}`],
    ['$WS in a fence that defines it', `WS="${WS_ARG}"\ngsd_run query config-set mode yolo $WS`],
  ]) {
    test(`a command that carries ${label} passes`, (t) => {
      assert.deepEqual(findingsFor(t, ADVANCED, (text) => `${text}\n\`\`\`bash\n${block}\n\`\`\`\n`), []);
    });
  }

  for (const [rel, label, edit] of MUTATIONS) {
    test(`${rel}: ${label}`, (t) => {
      const findings = findingsFor(t, rel, edit);
      assert.deepEqual(findings.map((f) => f.file.split(' ')[0]), [rel], JSON.stringify(findings));
    });
  }
});
