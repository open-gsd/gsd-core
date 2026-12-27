'use strict';

// #6053: an agent whose text holds the declared workstream sentence, or sends it to the bootstrap
// reference that reads GSD_WS, takes GSD_WS as empty when its prompt names no workstream, and then
// works on the main project without a word. So the prompt of every call that starts one assigns it.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { WORKSTREAM_SENTENCE } = require('../scripts/lib/shipped-bindings.cjs');

const ROOT = path.join(__dirname, '..');
const SHIPPED_DIRS = ['gsd-core', 'agents', 'commands', 'capabilities'];
const BOOTSTRAP = 'references/agent-skills-bootstrap.md';
/** The new-project workflow: its file and its folder. */
const NEW_PROJECT = /^gsd-core\/workflows\/new-project(?:\.md$|\/)/;
// An agent by name, a placeholder or a capability's `ref.agent`.
const START = /(?:^\s*|[(,]\s*)subagent_type\s*[=:]\s*["']?(gsd-[a-z-]+|\{[A-Z_]+\}|(?:\w+_hook\.)?ref\.agent)/;
const CALL_OPEN = /\b(?:Agent|Task)\s*\(/;
const CALL_END = /^\s*\}?\)|["'}]\)\s*$/;
const INLINE_PROMPT = /\bprompt\s*[=:]\s*f?["'`]/;
// The assignment as a prompt writes it, its quotes escaped or not. A suggested command that only
// expands the variable assigns nothing.
const ASSIGNMENT = /GSD_WS=\\?"\$?\{GSD_WS\}\\?"/;

// The prompt of a call is the text of the call when it is written there, and otherwise the text
// above the call since the previous one (`prompt=filled_template`: the file's template). A call
// quoted in an inline code span is prose.
function unnamedStarts(text, takes) {
  const lines = text.split('\n');
  const found = [];
  let from = 0;
  for (let i = 0; i < lines.length; i++) {
    const match = START.exec(lines[i]);
    if (!match || lines[i].slice(0, match.index).split('`').length % 2 === 0) continue;
    let end = i;
    for (let j = i; j < lines.length && j < i + 200; j++) {
      if (j > i && START.test(lines[j])) break;
      if (CALL_END.test(lines[j])) { end = j; break; }
    }
    let open = i;
    while (open > from && !CALL_OPEN.test(lines[open])) open--;
    const block = lines.slice(from, end + 1).join('\n');
    const call = lines.slice(open, end + 1).join('\n');
    from = end + 1;
    const agent = match[1];
    if (!takes(agent)) continue;
    let prompt = INLINE_PROMPT.test(call) ? call : block;
    if (/\bprompt=filled_template\b/.test(call)) prompt = lines.slice(0, end + 1).join('\n');
    if (ASSIGNMENT.test(prompt)) continue;
    if (agent === 'gsd-verifier' && /phase directory/i.test(block)) continue; // derived from the path
    if (block.includes('same planning_context as step')) continue; // carries the earlier prompt
    if (block.includes('prompt="..."')) continue; // a syntax example, not a start
    found.push({ line: i + 1, agent });
  }
  return found;
}

function markdownFiles(dir) {
  return fs.readdirSync(path.join(ROOT, dir), { recursive: true })
    .map((name) => path.join(dir, String(name)).split(path.sep).join('/'))
    .filter((name) => name.endsWith('.md') && !name.includes('node_modules/'));
}

describe('#6053: every start of an agent that uses GSD_WS names the workstream', () => {
  const texts = new Map(SHIPPED_DIRS.flatMap(markdownFiles)
    .map((file) => [file, fs.readFileSync(path.join(ROOT, file), 'utf8')]));
  const takers = new Set([...texts]
    .filter(([file, text]) => file.startsWith('agents/') && (text.includes(WORKSTREAM_SENTENCE) || text.includes(BOOTSTRAP)))
    .map(([file]) => path.basename(file).replace(/(\.compact)?\.md$/, '')));
  // A placeholder or a bare `ref.agent` may name any of them. A `<capability>_hook.ref.agent`
  // gets the capability's fragment as its prompt: the next row reads that.
  const takes = (agent) => !/_hook\./.test(agent) && (!agent.startsWith('gsd-') || takers.has(agent));

  test('the shipped texts', () => {
    assert.ok(takers.has('gsd-executor'), 'no agent holds the declared sentence: the scan reads nothing');
    assert.ok(takers.has('gsd-doc-writer'), 'no agent reads the bootstrap reference');
    const offenders = [...texts].flatMap(([file, text]) => unnamedStarts(text, takes)
      // new-project creates the project, so no workstream exists yet.
      .filter(() => !NEW_PROJECT.test(file))
      .map(({ line, agent }) => `${file}:${line} ${agent}`));
    assert.deepEqual(offenders, []);
  });

  test('a hook fragment that starts such an agent names the workstream', () => {
    const hooks = new Set([...texts.values()]
      .flatMap((text) => [...text.matchAll(/subagent_type=(\w+)_hook\.ref\.agent/g)].map((m) => m[1].replace(/_/g, '-'))));
    assert.ok(hooks.has('research'), 'no hook start found: the row reads nothing');
    for (const id of hooks) {
      const capability = JSON.parse(fs.readFileSync(path.join(ROOT, 'capabilities', id, 'capability.json'), 'utf8'));
      for (const step of capability.steps.filter(({ ref }) => takers.has(ref.agent))) {
        assert.match(texts.get(`capabilities/${id}/${step.fragment.path}`), ASSIGNMENT, `${id}: ${step.ref.agent}`);
      }
    }
  });

  test('a start whose prompt assigns no workstream is found', () => {
    const takesExecutor = (agent) => agent === 'gsd-executor';
    const assignment = '<workstream>GSD_WS=\\"{GSD_WS}\\"</workstream>';
    const named = `Agent(\n  prompt="${assignment}",\n  subagent_type="gsd-executor"\n)`;
    const unnamed = 'Agent(\n  prompt="Execute the plan",\n  subagent_type="gsd-executor"\n)';
    assert.deepEqual(unnamedStarts(named, takesExecutor), []);
    assert.deepEqual(unnamedStarts(`${named}\n${unnamed}`, takesExecutor), [{ line: 7, agent: 'gsd-executor' }]);
    assert.deepEqual(unnamedStarts('Agent(subagent_type="gsd-executor", prompt="Execute")', takesExecutor),
      [{ line: 1, agent: 'gsd-executor' }]);
    assert.deepEqual(unnamedStarts('Use `Agent(subagent_type="gsd-executor", ...)` here.', takesExecutor), []);
    // A suggested command above, and an assignment above an inline prompt, name nothing.
    for (const above of ['Next: `/gsd:verify-work 1 ${GSD_WS}`', 'Resume with /gsd:execute-phase ${GSD_WS}', assignment]) {
      assert.deepEqual(unnamedStarts(`${above}\n${unnamed}`, takesExecutor), [{ line: 4, agent: 'gsd-executor' }], above);
    }
    // A prompt that is a name is written above the call.
    assert.deepEqual(unnamedStarts(`${assignment}\nAgent(\n  prompt=plan_prompt,\n  subagent_type="gsd-executor"\n)`, takesExecutor), []);
  });
});
