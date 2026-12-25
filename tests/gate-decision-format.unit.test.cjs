'use strict';

/**
 * `check decision-format` (#4882): the write-time check that a CONTEXT.md decisions section holds
 * decisions the parser can read. The gate and the parser's `inspectDecisionFormat` are loaded per
 * test, so the rows that only protect existing behavior do not depend on them.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');
const { createTempProject, cleanup, runGsdTools } = require('./helpers.cjs');
const decisions = require('../gsd-core/bin/lib/decisions.cjs');
const planGate = require('../gsd-core/bin/lib/gate-decision-coverage-plan.cjs');
const { isGateUsageFailure } = require('../gsd-core/bin/lib/gate-verdict.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');

const FIXTURE = path.join(__dirname, 'fixtures', 'decision-format', 'grouped-headings-no-ids-CONTEXT.md');
const CONTEXT = '.planning/phases/01-x/01-CONTEXT.md';
const EXPECTED_FORM = '- **D-NN:** text';

function loadGate() {
  let mod;
  try {
    mod = require('../gsd-core/bin/lib/gate-decision-format.cjs');
  } catch (err) {
    assert.fail(`gate-decision-format.cjs did not load: ${err.message}`);
  }
  return mod;
}

function inspect(content) {
  assert.equal(typeof decisions.inspectDecisionFormat, 'function', 'decisions.cjs exports inspectDecisionFormat');
  return decisions.inspectDecisionFormat(content);
}

function write(dir, rel, content) {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}

function project(t, content, config) {
  const dir = createTempProject('gate-decision-format-');
  t.after(() => cleanup(dir));
  if (content !== undefined) write(dir, CONTEXT, content);
  if (config !== undefined) write(dir, '.planning/config.json', config);
  return dir;
}

/** Run the gate in-process; a gate writes nothing itself. */
function evaluate(t, dir, args = [CONTEXT]) {
  const gate = loadGate();
  const warn = t.mock.method(console, 'warn', () => {});
  const result = gate.evaluateDecisionFormat({ ctx: resolveProjectContext(dir), args });
  assert.equal(warn.mock.callCount(), 0, 'the gate must not warn');
  warn.mock.restore();
  return result;
}

function judge(t, content) {
  return evaluate(t, project(t, content));
}

const block = (...lines) => ['<decisions>', ...lines, '</decisions>', ''].join('\n');

function assertPass(result) {
  assert.equal(result.outcome, 'pass');
  assert.equal(result.block, false);
  assert.equal(result.payload.passed, true);
  assert.deepStrictEqual(result.payload.lines, []);
}

function assertFail(result, reason, lines) {
  assert.equal(result.outcome, 'block');
  assert.equal(result.block, true);
  assert.equal(result.payload.passed, false);
  assert.equal(result.payload.skipped, false);
  assert.equal(result.payload.reason, reason);
  assert.equal(result.payload.expected, EXPECTED_FORM);
  assert.deepStrictEqual(result.payload.lines, lines);
}

describe('check decision-format (#4882)', () => {
  test('R1: the issue shape fails through gsd-tools with the exact lines', (t) => {
    const dir = project(t, fs.readFileSync(FIXTURE, 'utf8'));
    const run = runGsdTools(['check', 'decision-format', CONTEXT], dir);
    assert.equal(run.exitCode, 0);
    const out = JSON.parse(run.output);
    assert.equal(out.passed, false);
    assert.equal(out.reason, 'no decision ids');
    assert.equal(out.section, '<decisions>');
    assert.equal(out.expected, EXPECTED_FORM);
    assert.deepStrictEqual(out.lines, [7, 8, 11, 12]);
    assert.ok(out.message.includes('<decisions>'));
    assert.ok(out.message.includes(EXPECTED_FORM));
    assert.ok(out.message.includes('7, 8, 11, 12'));
    assert.ok(out.message.includes("### Claude's Discretion"));
  });

  test('R2: plain, starred, plus and numbered bullets without ids fail', (t) => {
    const r = judge(t, block('- use a queue', '* use a cache', '+ use a lock', '1. use a log', '2) use a map'));
    assertFail(r, 'no decision ids', [2, 3, 4, 5, 6]);
  });

  test('R3: prose only fails with the first line of each paragraph', (t) => {
    const r = judge(t, block('We will use a queue', 'for every write.', '', 'Reads stay direct.'));
    assertFail(r, 'no decision ids', [2, 5]);
  });

  test('R4: nested bullets report the top-level lines only', (t) => {
    const r = judge(t, block('- storage', '  - postgres', '  - redis', '', '  more detail', '- api', '    - cursors'));
    assertFail(r, 'no decision ids', [2, 7]);
  });

  for (const [name, line] of [
    ['colon', '- **D-01:** Use a queue'],
    ['em-dash', '- **D-01 — Queue** Use a queue'],
    ['titled', '- **D-01: Queue.** Use a queue'],
    ['phase-prefixed', '- **D4-01:** Use a queue'],
  ]) {
    test(`R5: the ${name} form passes`, (t) => assertPass(judge(t, block(line))));
  }

  test('R5: the filled shipped template passes', (t) => {
    const template = fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'workflows', 'discuss-phase', 'templates', 'context.md'), 'utf8');
    const lines = template.split(/\r?\n/);
    const section = lines.slice(lines.indexOf('<decisions>'), lines.indexOf('</decisions>') + 1);
    // Filling the template drops its bracketed instructions and the optional process subsection.
    const filled = [];
    let instruction = false;
    let skipped = false;
    for (const line of section) {
      if (line.startsWith('### ')) skipped = line.startsWith('### Process steps');
      if (line.startsWith('[') && !line.startsWith('[Category')) instruction = true;
      if (!instruction && !skipped) filled.push(line.replace(/\[[^\]\n]{0,200}\]/g, 'x'));
      if (instruction && line.endsWith(']')) instruction = false;
    }
    assert.ok(filled.some((line) => line.startsWith('- **D-03:**')));
    assertPass(judge(t, filled.join('\n')));
  });

  test('R54: every example of the shipped CONTEXT.md template passes', (t) => {
    const template = fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'templates', 'context.md'), 'utf8').replace(/\r\n/g, '\n');
    const examples = template.slice(template.indexOf('<good_examples>')).split('```markdown\n').slice(1).map((part) => part.split('\n```')[0]);
    assert.equal(examples.length, 3);
    for (const example of examples) {
      assert.ok(example.includes('\n- **D-01:** '), example.split('\n')[0]);
      assertPass(judge(t, example));
    }
  });

  test('R6: a malformed bullet beside a valid one reports its id and line only', (t) => {
    const r = judge(t, block('- **D-01:** Use a queue', '- **D-02** Use a cache'));
    assertFail(r, 'could-not-parse', [3]);
    assert.deepStrictEqual(r.payload.unreadable, ['D-02']);
  });

  test('R6: a malformed duplicate of a readable id still reports its line', (t) => {
    const r = judge(t, block('- **D-01:** Use a queue', '- **D-01** Use a queue'));
    assertFail(r, 'could-not-parse', [3]);
  });

  test('R7: a foreign id grammar, an id table and an id heading report their lines', (t) => {
    assertFail(judge(t, block('- **DEC-01:** Use a queue', '- **DEC-02:** Use a cache')), 'could-not-parse', [2, 3]);
    assertFail(judge(t, block('| id | decision |', '|----|----------|', '| D-01 | queue |')), 'could-not-parse', [2, 4]);
    assertFail(judge(t, block('### D-01: Queue', 'Use a queue.')), 'could-not-parse', [2, 3]);
  });

  test('R8: one readable decision beside an id-less bullet passes', (t) => {
    assertPass(judge(t, block('- **D-01:** Use a queue', '- and keep it small')));
  });

  for (const heading of ["Claude's Discretion", 'Claude’s Discretion', 'Folded Todos']) {
    test(`R9: content only under "${heading}" passes`, (t) => {
      assertPass(judge(t, block(`### ${heading}`, '- pick any queue library', '', 'Naming is free.')));
    });
  }

  test('R10: an id under Discretion does not cover id-less bullets elsewhere', (t) => {
    const r = judge(t, block('### Storage', '- use a queue', "### Claude's Discretion", '- **D-01:** pick the library'));
    assertFail(r, 'no decision ids', [3]);
  });

  for (const tag of ['informational', 'folded', 'deferred']) {
    test(`R11: a section of [${tag}] decisions passes`, (t) => {
      assertPass(judge(t, block(`- **D-01 [${tag}]:** Note`, '- follow-up')));
    });
  }

  test('R12: an empty section, headings only and comments only pass', (t) => {
    assertPass(judge(t, block()));
    assertPass(judge(t, block('## Implementation Decisions', '### Storage')));
    assertPass(judge(t, block('<!--', '- not a decision', '-->')));
  });

  test('R13: line numbers are those of the file, past a fenced example', (t) => {
    const r = judge(t, ['# c', '```md', '- **X:** example', '```', '', '<decisions>', '- use a queue', '</decisions>'].join('\n'));
    assertFail(r, 'no decision ids', [7]);
  });

  test('R51: a tagged example fence before id-less bullets is listed with every bullet', (t) => {
    const r = judge(t, ['# c', '```md', '<decisions>', '- **X:** example', '</decisions>', '```', '', '<decisions>', '- use a queue', '- use a cache', '</decisions>'].join('\n'));
    assertFail(r, 'could-not-parse', [2, 9, 10]);
    assert.equal(r.payload.section, '<decisions>');
  });

  test('R14: several blocks are judged together, with the lines of each', (t) => {
    const r = judge(t, `${block('- use a queue')}\ntext\n\n${block('', '- use a cache')}`);
    assertFail(r, 'no decision ids', [2, 9]);
  });

  test('R15: a heading section without a tag is judged and named', (t) => {
    const r = judge(t, ['# c', '', '## Implementation Decisions', '', '- use a queue', '', '## Next', '- other'].join('\n'));
    assertFail(r, 'no decision ids', [5]);
    assert.equal(r.payload.section, 'Implementation Decisions');
  });

  test('R16: no section passes, unless ids are loose in the text', (t) => {
    assertPass(judge(t, '# c\n\n- use a queue\n'));
    const r = judge(t, '# c\n\nWe settled D-01 yesterday.\n');
    assertFail(r, 'could-not-parse', [3]);
    assert.equal(r.payload.section, null);
    assert.match(r.payload.message, /No decisions section was found/);
  });

  test('R17: an unterminated fence reports the line that opens it', (t) => {
    const r = judge(t, block('- **D-01:** Use a queue', '```', 'code'));
    assertFail(r, 'could-not-parse', [3]);
  });

  test('R18: CRLF files answer like LF files', (t) => {
    for (const content of [
      fs.readFileSync(FIXTURE, 'utf8'),
      block('- **D-01:** Use a queue', '- **D-02** Use a cache'),
      ['```', '<decisions>', '```', '<decisions>', '- use a queue', '</decisions>'].join('\n'),
    ]) {
      const lf = content.replace(/\r\n/g, '\n');
      const a = judge(t, lf);
      const b = judge(t, lf.replace(/\n/g, '\r\n'));
      assert.ok(a.payload.lines.length > 0);
      assert.deepStrictEqual(b.payload, a.payload);
    }
  });

  test('R19: a wrapped lead-in stays valid, and a malformed one reports its first line', (t) => {
    assertPass(judge(t, block('- **D-01: A long title that', '  wraps.** body')));
    const r = judge(t, block('- **D-01:** ok', '', '- **D-02 with no separator that', '  wraps** body'));
    assertFail(r, 'could-not-parse', [4]);
  });

  for (const value of ['false', '"false"']) {
    test(`R20: workflow.context_coverage_gate ${value} skips`, (t) => {
      const dir = project(t, block('- use a queue'), `{"workflow":{"context_coverage_gate":${value}}}`);
      const r = evaluate(t, dir);
      assert.equal(r.outcome, 'skip');
      assert.equal(r.block, false);
      assert.equal(r.payload.passed, true);
      assert.equal(r.payload.skipped, true);
    });
  }

  for (const args of [[], ['--context']]) {
    test(`R21: ${JSON.stringify(args)} blocks on the missing argument`, (t) => {
      assertFail(evaluate(t, project(t), args), 'missing context path argument', []);
    });
  }

  test('R21: --context wins over a positional path', (t) => {
    const dir = project(t, block('- **D-01:** Use a queue'));
    write(dir, 'other.md', block('- use a queue'));
    assertPass(evaluate(t, dir, ['other.md', '--context', CONTEXT]));
    assertFail(evaluate(t, dir, ['--context', 'other.md']), 'no decision ids', [2]);
  });

  test('R22: an absent file blocks', (t) => {
    assertFail(evaluate(t, project(t)), 'context file not found', []);
  });

  test('R23: a directory blocks', (t) => {
    const r = evaluate(t, project(t, ''), ['.planning/phases/01-x']);
    assertFail(r, 'context path is not a file', []);
  });

  test('R24: a read error is unreadable', (t) => {
    const dir = project(t, block('- **D-01:** Use a queue'));
    const read = fs.readFileSync;
    t.mock.method(fs, 'readFileSync', (file, ...rest) => {
      if (String(file).endsWith('01-CONTEXT.md')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return read(file, ...rest);
    });
    const r = evaluate(t, dir);
    assert.equal(r.outcome, 'unreadable');
    assert.equal(r.block, true);
    assert.equal(r.payload.passed, false);
    assert.equal(r.payload.reason, 'unreadable evidence');
    assert.match(r.payload.message, /EACCES/);
  });

  test('R25: a path outside the project is a usage failure', (t) => {
    assert.ok(isGateUsageFailure(evaluate(t, project(t), ['../../outside-CONTEXT.md'])));
  });

  test('R28: the dotted spelling routes to the same gate', (t) => {
    const dir = project(t, fs.readFileSync(FIXTURE, 'utf8'));
    const dotted = runGsdTools(['check', 'decision.format', CONTEXT], dir);
    const hyphen = runGsdTools(['check', 'decision-format', CONTEXT], dir);
    assert.equal(dotted.exitCode, 0);
    assert.deepStrictEqual(JSON.parse(dotted.output), JSON.parse(hyphen.output));
    assert.equal(JSON.parse(dotted.output).passed, false);
  });

  test('R29: the message lists at most 20 lines, and the payload lists all', (t) => {
    const bullets = (n) => block(...Array.from({ length: n }, () => '- use a queue'));
    const at = judge(t, bullets(20));
    assert.doesNotMatch(at.payload.message, /more\b/);
    assert.ok(at.payload.message.includes('20, 21.'));
    const over = judge(t, bullets(21));
    assert.equal(over.payload.lines.length, 21);
    assert.ok(over.payload.message.includes('20, 21 and 1 more.'));
    assert.ok(!over.payload.message.includes(', 22'));
  });

  test('R30: the plan gate still skips a section of decisions without ids', (t) => {
    const content = block('## Implementation Decisions', '### Area', '- Use the existing queue', "### Claude's Discretion", '- Naming');
    const dir = project(t, content);
    const r = planGate.evaluateDecisionCoveragePlan({ ctx: resolveProjectContext(dir), args: ['.planning/phases/01-x', CONTEXT] });
    assert.equal(r.outcome, 'skip');
    assert.equal(r.payload.passed, true);
  });

  const fenceNamed = (line) => `The text in the code fence opened on line ${line} is not read; close the fence where the code ends, and take any decisions out of it.`;

  test('R31: an unclosed fence that swallows the closing tag is named, whatever stands before it', (t) => {
    for (const [content, line] of [
      [block('## Decisions', '- **D-01:** Use a queue', '```', 'code'), 4],
      [block('```', '- use a queue'), 2],
    ]) {
      const r = judge(t, content);
      assertFail(r, 'could-not-parse', [line]);
      assert.equal(r.payload.section, '<decisions>');
      assert.ok(r.payload.message.includes(fenceNamed(line)), r.payload.message);
      assert.doesNotMatch(r.payload.message, /Lines not read/);
      assert.doesNotMatch(r.payload.message, /No decisions section/);
    }
  });

  test('R32: an unclosed fence in a heading section fails', (t) => {
    const r = judge(t, ['## Decisions', '', '- **D-01:** Use a queue', '```', '- use a cache'].join('\n'));
    assertFail(r, 'could-not-parse', [4]);
    assert.equal(r.payload.section, 'Decisions');
    assert.ok(r.payload.message.includes(fenceNamed(4)), r.payload.message);
  });

  test('R32: an unclosed fence after a closed block with a good decision passes', (t) => {
    assertPass(judge(t, `${block('- **D-01:** Use a queue')}\n\`\`\`\ncode\n`));
  });

  test('R33: a commented decision is not a readable one', (t) => {
    const r = judge(t, block('<!--', '- **D-01:** dropped', '-->', '- use a queue'));
    assertFail(r, 'no decision ids', [5]);
    assert.equal(r.payload.section, '<decisions>');
  });

  test('R33: an id only inside a comment fails with its line', (t) => {
    const r = judge(t, block('<!-- D-01 dropped -->'));
    assertFail(r, 'could-not-parse', [2]);
    assert.equal(r.payload.section, '<decisions>');
  });

  test('R34: after Discretion, a level-2 heading gives content that no decision under it can satisfy', (t) => {
    const content = (...after) => block("### Claude's Discretion", '- Naming', '## Storage', ...after);
    for (const bullet of ['- use a queue', '- **D-01:** Use a queue']) {
      const r = judge(t, content(bullet));
      assertFail(r, 'no decision ids', [5]);
      assert.equal(r.payload.section, '<decisions>');
    }
    assertPass(judge(t, content('### Queue', '- **D-01:** Use a queue')));
  });

  for (const rule of ['---', '***', '* * *']) {
    test(`R35: the thematic break "${rule}" alone is not content`, (t) => assertPass(judge(t, block(rule))));
  }

  test('R36: the section name is cleaned of control and format characters and cut at 80', (t) => {
    const r = judge(t, ['## Decisions \u202E\u0007' + 'x'.repeat(200), '', '- use a queue'].join('\n'));
    assertFail(r, 'no decision ids', [3]);
    const section = `Decisions ${'x'.repeat(70)}`;
    assert.equal(r.payload.section, section);
    assert.ok(r.payload.message.includes(`Section checked: ${section}.`), r.payload.message);
    assert.doesNotMatch(r.payload.message, /[\p{Cc}\p{Cf}]/u);
  });

  test('R36: the message lists at most 20 unreadable ids, and the payload lists all', (t) => {
    const ids = Array.from({ length: 21 }, (_, i) => `D-${String(i + 1).padStart(2, '0')}`);
    const r = judge(t, block(...ids.map((id) => `- **${id}** Use a queue`)));
    assertFail(r, 'could-not-parse', ids.map((_, i) => i + 2));
    assert.equal(r.payload.section, '<decisions>');
    assert.deepStrictEqual(r.payload.unreadable, ids);
    assert.ok(r.payload.message.includes(`Unreadable ids: ${ids.slice(0, 20).join(', ')} and 1 more.`), r.payload.message);
  });

  for (const [name, later] of [
    ['with an info string', ['', '```bash', 'x', '```']],
    ['bare', ['```', 'x', '```']],
  ]) {
    test(`R38: an open fence closed by a later fenced block (${name}) is named`, (t) => {
      const r = judge(t, ['<decisions>', '```', '- use a queue', '</decisions>', ...later].join('\n'));
      assertFail(r, 'could-not-parse', [2]);
      assert.equal(r.payload.section, '<decisions>');
      assert.ok(r.payload.message.includes(fenceNamed(2)), r.payload.message);
    });

    test(`R38: a readable decision before such a fence (${name}) does not hide the lost one`, (t) => {
      const r = judge(t, ['<decisions>', '## Decisions', '- **D-01:** Use a queue', '```', '- **D-02:** Use a cache', '</decisions>', ...later].join('\n'));
      assertFail(r, 'could-not-parse', [4]);
      assert.equal(r.payload.section, '<decisions>');
    });
  }

  test('R39: an unclosed fence after a good block that hides a second block fails', (t) => {
    const r = judge(t, `${block('- **D-01:** Use a queue')}\n\`\`\`\n${block('- use a cache')}`);
    assertFail(r, 'could-not-parse', [5]);
    assert.equal(r.payload.section, '<decisions>');
  });

  test('R40: a fenced example block or a lone fenced tag beside a sound block passes', (t) => {
    const sound = block('- **D-01:** Use a queue');
    assertPass(judge(t, ['```', '<decisions>', '- **D-09:** example', '</decisions>', '```', '', sound].join('\n')));
    assertPass(judge(t, ['```', '<decisions>', '```', '', sound].join('\n')));
  });

  test('R41: a closed block without ids, then an unclosed fence, names the fence', (t) => {
    const r = judge(t, `${block('- use a queue')}\n\`\`\`\ncode`);
    assertFail(r, 'could-not-parse', [2, 5]);
    assert.equal(r.payload.section, '<decisions>');
  });

  test('R41: an unclosed fence after the heading section has ended changes nothing', (t) => {
    const section = ['## Decisions', '', '- use a queue', '', '## Next', ''];
    const r = judge(t, [...section, '```', 'code'].join('\n'));
    assertFail(r, 'no decision ids', [3]);
    assert.deepStrictEqual(r.payload, judge(t, section.join('\n')).payload);
  });

  for (const [name, content, reason, line, section] of [
    ['a tag section', block('```', '- **D-01:** Use a queue', '```'), 'could-not-parse', 2, '<decisions>'],
    ['a heading section', ['## Decisions', '', '```', '- use a queue', '```'].join('\n'), 'no decision ids', 3, 'Decisions'],
  ]) {
    test(`R45: all decisions in a closed fence inside ${name} fail`, (t) => {
      const r = judge(t, content);
      assertFail(r, reason, [line]);
      assert.equal(r.payload.section, section);
      assert.ok(r.payload.message.includes(fenceNamed(line)), r.payload.message);
      assert.doesNotMatch(r.payload.message, /Lines not read/);
    });
  }

  for (const [name, content] of [
    ['the whole file in one markdown fence', ['```markdown', '<decisions>', '- **D-01:** Use a queue', '</decisions>', '```']],
    ['a block swallowed by a stray fence that a later one closes', ['```', '<decisions>', '- use a queue', '</decisions>', '', '```bash', 'x', '```']],
  ]) {
    test(`R46: ${name} fails`, (t) => {
      const r = judge(t, content.join('\n'));
      assertFail(r, 'could-not-parse', [1]);
      assert.equal(r.payload.section, '<decisions>');
      assert.ok(r.payload.message.includes(fenceNamed(1)), r.payload.message);
    });
  }

  test('R47: a <decisions> tag that is never closed, with no heading, fails with its line', (t) => {
    const r = judge(t, ['# c', '', '<decisions>', '- use a queue'].join('\n'));
    assertFail(r, 'could-not-parse', [3]);
    assert.equal(r.payload.section, '<decisions>');
    assert.ok(r.payload.message.includes(loneTagNamed(3)), r.payload.message);
    assert.doesNotMatch(r.payload.message, /Lines not read/);
  });

  const loneTagNamed = (line) => `The decisions tag on line ${line} is not part of a <decisions> … </decisions> pair; write it as one.`;

  for (const [open, close] of [['<Decisions>', '</Decisions>'], ['<decisions phase="1">', '</decisions>']]) {
    test(`R53: "${open}", which the parser does not read, fails with its line`, (t) => {
      const r = judge(t, ['# c', '', open, '- use a queue', close].join('\n'));
      assertFail(r, 'could-not-parse', [3]);
      assert.equal(r.payload.section, '<decisions>');
      assert.ok(r.payload.message.includes(loneTagNamed(3)), r.payload.message);
    });

    test(`R53: "${open}" beside a readable <decisions> block changes nothing`, (t) => {
      assertPass(judge(t, `${block('- **D-01:** Use a queue')}\n${open}\n- use a cache\n${close}\n`));
    });
  }

  for (const [name, bullets, reason] of [
    ['D-NN bullets', ['- **D-01:** a', '- **D-02:** b'], 'could-not-parse'],
    ['id-less bullets', ['- a', '- b'], 'no decision ids'],
  ]) {
    test(`R50: a sentence, then a fence with ${name}, reports both`, (t) => {
      const r = judge(t, block('We settled the following:', '```', ...bullets, '```'));
      assertFail(r, reason, [2, 3]);
      assert.equal(r.payload.section, '<decisions>');
      assert.ok(r.payload.message.includes(fenceNamed(3)), r.payload.message);
    });
  }

  test('R52: a fence that holds a decision fails beside a readable one', (t) => {
    const r = judge(t, block('- **D-01:** a', '```', '- **D-02:** b', '```'));
    assertFail(r, 'could-not-parse', [3]);
    assert.equal(r.payload.section, '<decisions>');
    assert.ok(r.payload.message.includes(fenceNamed(3)), r.payload.message);
  });

  test('R52: a fence that holds a malformed decision fails beside a readable one', (t) => {
    assertFail(judge(t, block('- **D-01:** a', '```', '- **D-02** b', '```')), 'could-not-parse', [3]);
  });

  test('R52: a decision on the last line of a fence in a CRLF file is read', (t) => {
    const content = block('- **D-01:** a', '```', '- **D-02:** b', '```').replace(/\n/g, '\r\n');
    assertFail(judge(t, content), 'could-not-parse', [3]);
  });

  test('R52: plain code in a fence, or a decision fenced under Discretion, passes', (t) => {
    assertPass(judge(t, block('- **D-01:** a', '```js', 'queue.push(x);', '```')));
    assertPass(judge(t, block('- **D-01:** a', '```bash', '# D-01: start the queue first', '```')));
    assertPass(judge(t, block('- **D-01:** a', '```js', '/**', ' * D-01: start the queue first', ' */', '```')));
    assertPass(judge(t, block('- **D-01:** a', "### Claude's Discretion", '```', '- **D-02:** b', '```')));
  });

  test('R48: a readable decision under Folded Todos, or under a level-2 heading after it, counts', (t) => {
    assertPass(judge(t, block('### Storage', '- use a queue', '### Folded Todos', '- **D-01:** Use a cache')));
    assertPass(judge(t, block('### Folded Todos', '- a todo', '## Storage', '- **D-01:** Use a queue')));
  });

  test('R49: a fence under Discretion only, or an empty fence in the section, passes', (t) => {
    assertPass(judge(t, block("### Claude's Discretion", '```', '- any name', '```')));
    assertPass(judge(t, ['## Decisions', '', "### Claude's Discretion", '```', 'x', '```'].join('\n')));
    assertPass(judge(t, block('```', '', '```')));
    assertPass(judge(t, ['## Decisions', '', '```', '```'].join('\n')));
  });

  test('P1: property: the reported lines are exactly the id-less bullets and the fences with text', () => {
    const piece = fc.constantFrom(
      { lines: ['- **Label:** text'], bullet: true },
      { lines: [''], bullet: false },
      { lines: ['```', '- fenced', '```'], bullet: false },
      { lines: ['<!-- - commented -->'], bullet: false },
    );
    fc.assert(fc.property(fc.array(piece, { minLength: 1, maxLength: 12 }).filter((p) => p.some((x) => x.bullet)), (pieces) => {
      const lines = ['<decisions>'];
      const expected = [];
      for (const p of pieces) {
        if (p.bullet || p.lines[0] === '```') expected.push(lines.length + 1);
        lines.push(...p.lines);
      }
      lines.push('</decisions>');
      assert.deepStrictEqual(inspect(lines.join('\n')).lines, expected);
    }));
  });

  const CORPUS = [
    { content: block('- **D-01:** a', '- **D-02** b'), outcome: 'could-not-parse', ids: ['D-01'], warnings: ['parseDecisions: ignored unparseable decision bullet: - **D-02** b'] },
    { content: block('- **Label:** a'), outcome: 'none-present', ids: [], warnings: [] },
    { content: '## Decisions\n\n- **D-01: A title that\n  wraps.** body\n', outcome: 'parsed', ids: ['D-01'], warnings: [] },
    { content: 'loose D-01\n', outcome: 'could-not-parse', ids: [], warnings: [] },
  ];

  function observe(content) {
    const warnings = [];
    const real = console.warn;
    console.warn = (message) => warnings.push(message);
    try {
      return { result: decisions.extractDecisions(content), warnings };
    } finally {
      console.warn = real;
    }
  }

  test('P2: extractDecisions keeps its outcomes, ids and warnings', () => {
    for (const row of CORPUS) {
      const { result, warnings } = observe(row.content);
      assert.equal(result.outcome, row.outcome);
      assert.deepStrictEqual(result.decisions.map((d) => d.id), row.ids);
      assert.deepStrictEqual(warnings, row.warnings);
      assert.ok(Object.keys(result).every((key) => ['decisions', 'outcome', 'unreadableIds'].includes(key)));
    }
  });

  // One build compared with itself: it shows that an inspection changes no later parser answer.
  test('P2: property: an inspection warns nothing and changes no later answer', (t) => {
    const line = fc.constantFrom(
      '<decisions>', '</decisions>', '## Decisions', "### Claude's Discretion", '- **D-01:** a', '- **D-02** b',
      '- **D-03: wraps', '  here.** c', '- plain', '```', '<!--', '-->', 'D-04 loose', '',
    );
    const warn = t.mock.method(console, 'warn', () => {});
    fc.assert(fc.property(fc.array(line, { maxLength: 12 }), (lines) => {
      const content = lines.join('\n');
      const before = observe(content);
      warn.mock.resetCalls();
      inspect(content);
      assert.equal(warn.mock.callCount(), 0);
      assert.deepStrictEqual(observe(content), before);
    }));
  });
});
