'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setImmediate: yieldToReporter } = require('node:timers/promises');
const { cleanup, createTempDir, runGsdTools } = require('./helpers.cjs');
const { copyRuntimeFixture } = require('./helpers/install-shared.cjs');
const { runNode } = require('./helpers/process-seam.cjs');
const { throwIfFailed } = require('./helpers/git-fixture.cjs');
const { classifyRedEvidence, buildRedEvidenceRecord } = require('../gsd-core/bin/lib/tdd-red-evidence.cjs');

const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures/tdd-red-evidence', name), 'utf8');
const input = (output, overrides = {}) => ({
  command: 'npm run --silent test', exitCode: 1, output,
  targetTest: 'rejects empty email', targetFile: 'evidence.test.js', ...overrides,
});

test('#4692: a real nested Vitest TAP report proves the target failure without Node summary comments', () => {
  const result = classifyRedEvidence(input(fixture('vitest.tap')));
  assert.equal(result.verdict, 'RED_EVIDENCE_OK');
  assert.equal(result.evidence.tests, 2);
  assert.equal(result.evidence.pass, 1);
  assert.equal(result.evidence.fail, 1);
  assert.deepEqual(result.evidence.failing_tests, ['rejects empty email']);
});

// Real captures of the other three formats (provenance in the fixture README).
const realReports = {
  surefire: { command: 'mvn -B -q test', output: fixture('surefire-TEST-example.AppTest.xml'), tests: 3, pass: 1, fail: 1 },
  swift: { command: 'swift test --skip-build', output: fixture('swift-testing.txt'), tests: 4, pass: 1, fail: 2 },
  unittest: { command: 'python3 -m unittest discover -s tests -v', output: fixture('unittest.txt'), tests: 4, pass: 2, fail: 1 },
};
for (const [format, targetTest, verdict, reason] of [
  ['surefire', 'rejectsEmptyEmail', 'RED_EVIDENCE_OK', 'target_test_failed'],
  ['surefire', 'example.AppTest#rejectsEmptyEmail', 'RED_EVIDENCE_OK', 'target_test_failed'],
  ['surefire', 'acceptsValidEmail', 'INVALID_RED', 'no_target_test_failure'],
  ['surefire', 'normalizesCase', 'INVALID_RED', 'no_target_test_failure'],
  ['swift', 'addsNumbers()', 'RED_EVIDENCE_OK', 'target_test_failed'],
  ['swift', 'addsToItself', 'RED_EVIDENCE_OK', 'target_test_failed'],
  ['swift', 'Adds zero', 'INVALID_RED', 'no_target_test_failure'],
  ['swift', 'subtracts()', 'INVALID_RED', 'no_target_test_failure'],
  ['unittest', 'test_adds_two_numbers', 'RED_EVIDENCE_OK', 'target_test_failed'],
  ['unittest', 'test_adds_zero', 'INVALID_RED', 'no_target_test_failure'],
]) {
  test(`#4692: a real ${format} report classifies ${targetTest} as ${reason}`, () => {
    const { command, output, tests, pass, fail } = realReports[format];
    const result = classifyRedEvidence({ command, exitCode: 1, output, targetTest });
    assert.equal(result.verdict, verdict);
    assert.equal(result.reason, reason);
    assert.deepEqual(result.evidence.report_errors, []);
    assert.deepEqual([result.evidence.tests, result.evidence.pass, result.evidence.fail], [tests, pass, fail]);
  });
}

// #5819: node:test repeats error/stack in an assert.throws(fn, /re/) diagnostic
// block; strict YAML rejected the duplicates and a genuine RED was refused.
// Captures: node-throws-regexp.tap (root assert.throws), node-rejects-regexp.tap
// (root await assert.rejects), node-throws-regexp-nested.tap (describe/it, the
// block arrives indented). The captures normalize absolute source paths (README).
for (const capture of ['node-throws-regexp.tap', 'node-rejects-regexp.tap', 'node-throws-regexp-nested.tap']) {
  test(`#5819: a real node:test RegExp-assertion RED (${capture}) proves the target failure`, () => {
    const result = classifyRedEvidence(
      input(fixture(capture), { targetTest: 'rejects a malformed token', targetFile: undefined }));
    assert.equal(result.verdict, 'RED_EVIDENCE_OK');
    assert.equal(result.reason, 'target_test_failed');
    assert.equal(result.evidence.matched_test, 'rejects a malformed token');
    assert.deepEqual(result.evidence.report_errors, []);
    assert.deepEqual([result.evidence.tests, result.evidence.pass, result.evidence.fail], [1, 0, 1]);
  });
}

for (const [name, exitCode, reason] of [
  ['vitest-no-tests.tap', 1, 'zero_tests_discovered'],
  ['vitest-load-error.tap', 1, 'fixture_or_load_failure'],
  ['vitest-green.tap', 0, 'unexpected_green'],
]) {
  test(`#4692: real Vitest ${name} is ${reason}`, () => {
    const result = classifyRedEvidence(input(fixture(name), { exitCode }));
    assert.equal(result.verdict, 'INVALID_RED');
    assert.equal(result.reason, reason);
    assert.deepEqual(result.evidence.report_errors, []);
  });
}

test('#4692: a real unittest import failure is a load failure, never RED', () => {
  const result = classifyRedEvidence({
    command: 'python3 -m unittest discover -s tests -v', exitCode: 1,
    output: fixture('unittest-load-error.txt'), targetTest: 'test_adds_two_numbers',
  });
  assert.equal(result.reason, 'invalid_record');
  assert.deepEqual(result.evidence.report_errors, ['unittest module failed to load']);
});

test('#4692: an XML report truncated after the target failure cannot authorize GREEN', () => {
  const result = classifyRedEvidence(input(
    '<testsuite><testcase name="rejects empty email"><failure message="expected 2"/></testcase>',
  ));
  assert.equal(result.verdict, 'INVALID_RED');
});

test('#4692: a failed assertion inside a TODO suite is not usable RED evidence', () => {
  const report = 'TAP version 13\n# Subtest: future\n    not ok 1 - rejects empty email\n    1..1\nnot ok 1 - future # TODO later\n1..1\n';
  assert.equal(classifyRedEvidence(input(report)).verdict, 'INVALID_RED');
});

for (const [report, target] of [
  ['node.tap', 'rejects empty email'],
  ['vitest.tap', 'evidence.test.js > email validation > rejects empty email'],
  ['vitest-flat.tap', 'evidence.test.js > email validation > rejects empty email'],
]) {
  test(`#4692: ${report} accepts the target independent of the command spelling`, () => {
    const result = classifyRedEvidence(input(fixture(report), { targetTest: target, command: 'custom-wrapper tests' }));
    assert.equal(result.verdict, 'RED_EVIDENCE_OK');
    assert.equal(result.evidence.tests, 2);
    assert.equal(result.evidence.fail, 1);
    assert.equal(result.evidence.format, 'tap');
  });
}

const tap = (body) => `TAP version 13\n${body}\n`;
for (const [name, output] of [
  ['skipped target', tap('not ok 1 - rejects empty email # SKIP disabled\n1..1')],
  ['TODO target', tap('not ok 1 - rejects empty email # TODO later\n1..1')],
  ['bailout after failure', tap('not ok 1 - rejects empty email\nBail out! crashed\n1..1')],
  ['missing plan after failure', tap('not ok 1 - rejects empty email')],
  ['incomplete plan', tap('1..2\nnot ok 1 - rejects empty email')],
  ['too many test points', tap('1..1\nnot ok 1 - rejects empty email\nok 2 - surplus')],
  ['garbage after valid report', tap('not ok 1 - rejects empty email\n1..1\nSyntaxError: crashed')],
  ['strictness disabled by report', tap('pragma -strict\nnot ok 1 - rejects empty email\n1..1\nSyntaxError: crashed')],
  ['suite summary named as target', fixture('vitest.tap').replaceAll('email validation', 'rejects empty email').replace('not ok 1 - rejects empty email # time=4.67ms', 'not ok 1 - unrelated assertion # time=4.67ms')],
  ['truncated buffered suite', fixture('vitest.tap').slice(0, -4)],
  ['passing target with unrelated failure', tap('ok 1 - rejects empty email\nnot ok 2 - unrelated\n1..2')],
  ['unknown report format', 'FAIL rejects empty email: expected 2, received 1'],
  ['cancelled target', tap("not ok 1 - rejects empty email\n  ---\n  failureType: cancelledByParent\n  ...\n1..1")],
]) {
  test(`#4692: ${name} cannot authorize GREEN`, () => {
    assert.equal(classifyRedEvidence(input(output)).verdict,
      name === 'unknown report format' ? 'UNSUPPORTED_REPORT' : 'INVALID_RED');
  });
}

test('#4692: optional summary comments cannot override actual TAP test results', () => {
  const result = classifyRedEvidence(input(tap('not ok 1 - rejects empty email\n1..1\n# tests 0\n# fail 0')));
  assert.equal(result.verdict, 'RED_EVIDENCE_OK');
  assert.equal(result.evidence.tests, 1);
  assert.equal(result.evidence.fail, 1);
});

test('#4692: an ambiguous leaf name needs a qualified TAP identity', () => {
  const output = tap('# Subtest: first\n    not ok 1 - rejects empty email\n    1..1\nnot ok 1 - first\n# Subtest: second\n    ok 1 - rejects empty email\n    1..1\nok 2 - second\n1..2');
  assert.equal(classifyRedEvidence(input(output)).reason, 'no_target_test_failure');
  assert.equal(classifyRedEvidence(input(output, { targetTest: 'first > rejects empty email' })).verdict, 'RED_EVIDENCE_OK');
});

test('#4692: TAP assertion text containing XML tags does not select the XML adapter', () => {
  const targetTest = 'expected <testsuite><testcase> value';
  assert.equal(classifyRedEvidence(input(tap(`not ok 1 - ${targetTest}\n1..1`), { targetTest })).verdict, 'RED_EVIDENCE_OK');
});

const xmlCase = (cls, name, body = '') => `<testcase classname="${cls}" name="${name}">${body}</testcase>`;
const failure = '<failure message="expected 2">received 1</failure>';
const xml = (...cases) => `<testsuite tests="${cases.length}">${cases.join('')}</testsuite>`;

test('#4692: a JUnit class target can contain several methods and persists the matching failure', () => {
  const record = input(xml(
    xmlCase('other.Unrelated', 'first failure', failure),
    xmlCase('example.AppTest', 'passes'),
    xmlCase('example.AppTest', 'rejects empty email', failure),
  ), { targetTest: 'AppTest', command: 'mvn test' });
  const result = classifyRedEvidence(record);
  assert.equal(result.verdict, 'RED_EVIDENCE_OK');
  assert.equal(result.evidence.tests, 3);
  assert.equal(result.evidence.format, 'junit');
  assert.equal(buildRedEvidenceRecord(record, result).failing_test, 'example.AppTest#rejects empty email');
});

test('#4692: an ambiguous JUnit class name requires the fully qualified class', () => {
  const output = xml(xmlCase('one.AppTest', 'a', failure), xmlCase('two.AppTest', 'b'));
  assert.equal(classifyRedEvidence(input(output, { targetTest: 'AppTest' })).verdict, 'INVALID_RED');
  assert.equal(classifyRedEvidence(input(output, { targetTest: 'one.AppTest' })).verdict, 'RED_EVIDENCE_OK');
});

test('#4692: JUnit decodes attribute entities and supports single quotes and nested suites', () => {
  const output = "<?xml version='1.0'?><testsuites><testsuite tests='1'><testsuite tests='1'><testcase classname='AppTest' name='rejects &lt;empty&gt;'><failure/></testcase></testsuite></testsuite></testsuites>";
  const result = classifyRedEvidence(input(output, { targetTest: 'rejects <empty>' }));
  assert.equal(result.verdict, 'RED_EVIDENCE_OK');
  assert.deepEqual(result.evidence.failing_tests, ['AppTest#rejects <empty>']);
});

for (const [name, output] of [
  ['skipped target', xml(xmlCase('AppTest', 'rejects empty email', '<skipped/>'))],
  ['contradictory skipped failure', xml(xmlCase('AppTest', 'rejects empty email', '<skipped/>' + failure))],
  ['incomplete wrapper count', '<testsuites tests="2">' + xml(xmlCase('AppTest', 'rejects empty email', failure)) + '</testsuites>'],
  ['incomplete suite count', '<testsuite tests="2">' + xmlCase('AppTest', 'rejects empty email', failure) + '</testsuite>'],
  ['non-JUnit XML root', '<log><testsuite>' + xmlCase('AppTest', 'rejects empty email', failure) + '</testsuite></log>'],
  ['DTD declaration', '<!DOCTYPE testsuite [<!ENTITY x "value">]>' + xml(xmlCase('AppTest', 'rejects empty email', failure))],
  ['captured failure markup', xml(xmlCase('AppTest', 'rejects empty email', '<system-out><![CDATA[<failure/>]]></system-out>'))],
  ['failure in an XML comment', xml(xmlCase('AppTest', 'rejects empty email', '<!-- <failure/> -->'))],
]) {
  test(`#4692: JUnit ${name} cannot authorize GREEN`, () => {
    assert.equal(classifyRedEvidence(input(output)).verdict, 'INVALID_RED');
  });
}

test('#4692: report_errors names each problem once however often it repeats', () => {
  const garbage = Array.from({ length: 1000 }, (_, i) => `garbage line ${i}`).join('\n');
  const result = classifyRedEvidence(input(tap(`not ok 1 - rejects empty email\n1..1\n${garbage}`)));
  assert.equal(result.reason, 'invalid_record');
  assert.deepEqual(result.evidence.report_errors, ['Non-TAP data in report', 'Malformed TAP']);
});

// Each input trips exactly one adapter guard, so removing that guard changes
// report_errors (and, for most, lets the target failure through).
for (const [issue, output] of [
  ['TAP bailout', tap('1..1\nnot ok 1 - rejects empty email\nBail out! database down')],
  ['Malformed TAP', tap('not ok 1 - rejects empty email\nok 3 - other\n1..2')],
  ['Not a JUnit report', '<testrun><results/></testrun>'],
  ['Misplaced test suite', '<testsuite tests="1">' + xmlCase('AppTest', 'rejects empty email', failure + '<testsuite/>') + '</testsuite>'],
  ['Invalid JUnit test count', '<testsuite tests="1.0">' + xmlCase('AppTest', 'rejects empty email', failure) + '</testsuite>'],
  ['Misplaced test case', '<testsuites tests="1">' + xmlCase('AppTest', 'rejects empty email', failure) + '</testsuites>'],
  ['Unnamed test case', '<testsuite tests="2">' + xmlCase('AppTest', '', failure) + xmlCase('AppTest', 'rejects empty email', failure) + '</testsuite>'],
]) {
  test(`#4692: ${issue} is reported and blocks GREEN`, () => {
    const result = classifyRedEvidence(input(output));
    assert.equal(result.reason, 'invalid_record');
    assert.deepEqual(result.evidence.report_errors, [issue]);
  });
}

test('#4692: the CLI accepts Vitest TAP and returns the same blocking verdict with and without --raw', (t) => {
  const root = createTempDir('report-adapter-');
  t.after(() => cleanup(root));
  const record = path.join(root, 'record.json');
  for (const [output, expected] of [[fixture('vitest.tap'), true], [tap('not ok 1 - rejects empty email'), false]]) {
    fs.writeFileSync(record, JSON.stringify(input(output)));
    for (const flags of [[], ['--raw']]) {
      const result = runGsdTools(['check', 'tdd-red-evidence', record, ...flags], root);
      assert.ok(result.success, result.error);
      const payload = JSON.parse(result.output);
      assert.equal(payload.passed, expected);
      assert.equal(payload.block, !expected);
    }
  }
});

for (const runtime of ['claude', 'codex', 'antigravity']) {
  test(`#4692: ${runtime} installed runtime validates TAP and XML without node_modules`, (t) => {
    const { root, configDir } = copyRuntimeFixture({ runtime, scope: 'global' });
    t.after(async () => {
      cleanup(root);
      // The test runner uses --test-force-exit. Let its reporter drain between
      // synchronous installer/CLI subprocesses instead of losing trailing results.
      await yieldToReporter();
    });
    assert.equal(fs.existsSync(path.join(configDir, 'node_modules')), false);
    for (const name of ['tap-parser', 'saxes']) {
      assert.ok(fs.existsSync(path.join(configDir, `gsd-core/bin/lib/vendor/${name}.cjs.LICENSE.txt`)));
    }
    const record = path.join(root, 'record.json');
    const cli = path.join(configDir, 'gsd-core/bin/gsd-tools.cjs');
    for (const output of [fixture('vitest.tap'), xml(xmlCase('AppTest', 'rejects empty email', failure))]) {
      fs.writeFileSync(record, JSON.stringify(input(output)));
      const result = runNode([cli, 'check', 'tdd-red-evidence', record, '--raw'], { cwd: root, env: { ...process.env, NODE_PATH: '' } });
      throwIfFailed(result, 'installed RED-evidence classifier');
      assert.equal(JSON.parse(result.stdout).verdict, 'RED_EVIDENCE_OK');
    }
  });
}
