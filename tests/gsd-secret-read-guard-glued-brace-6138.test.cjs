'use strict';

/** gsd-secret-read-guard.js: a `{cmd}` with no blanks is judged as `{ cmd; }`, also behind zsh's `repeat` (#6138). */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');
const { runHook, bash, bashVerdict, assertBlocked, assertBashBlocked, assertBashAllowed } = require('./helpers/secret-read-guard-harness.cjs');

describe('gsd-secret-read-guard: the debugger check behind a glued brace (#6138)', () => {
  // zsh runs `{cmd}` with no blanks, so the launch is judged as `{ cmd; }`.
  const G = 'claude --agent gsd-debugger -p x';
  for (const cmd of [`{${G}}`, `true && {${G}}`, `x; {${G}}`, `sh -c '{${G}}'`, `if true; then {${G}}; fi`, `coproc {${G}}`]) {
    test(`denies the debugger launch in ${JSON.stringify(cmd)}`, () => {
      assertBlocked(runHook(bash(cmd)), cmd, { code: 'debugger-cli-spawn', tool: 'Bash' });
    });
  }
  // The issue's other rows, which next already denies.
  for (const cmd of [
    "if true; then git -c alias.x='!cat .env' x; fi", "! git -c alias.x='!cat .env' x",
    "while git -c alias.x='!cat .env' x; do :; done", "if true; then sh -c 'cat .env'; fi", "coproc sh -c 'cat .env'",
    "repeat 1 sh -c 'cat .env'", "noglob sh -c 'cat .env'", "nocorrect sh -c 'cat .env'", "- sh -c 'cat .env'",
    '{cat .env}', "{sh -c 'cat .env'}",
  ]) {
    test(`denies the read in ${JSON.stringify(cmd)}`, () => {
      assertBashBlocked(cmd, '.env');
    });
  }
  for (const cmd of [`if true; then ${G}; fi`, `! ${G}`, `while ${G}; do :; done`, `coproc ${G}`, `repeat 1 ${G}`, `- ${G}`]) {
    test(`denies the debugger launch in ${JSON.stringify(cmd)}`, () => {
      assertBlocked(runHook(bash(cmd)), cmd, { code: 'debugger-cli-spawn', tool: 'Bash' });
    });
  }
  for (const cmd of ['{claude --agent other -p x}', `echo {${G}}`, 'echo {a,b}', '{ echo ok; }']) {
    test(`allows ${JSON.stringify(cmd)}`, () => {
      assertBashAllowed(cmd);
    });
  }

  // zsh runs `repeat COUNT {cmd}`. `- {cmd}` is a parse error (`zsh -fc -- '- {echo hi}'`), so it stays allowed.
  for (const cmd of ['repeat 1 {cat .env}', 'repeat "2" {cat .env}', 'repeat 1 repeat 1 {cat .env}', 'coproc repeat 1 {cat .env}']) {
    test(`denies the read in ${JSON.stringify(cmd)}`, () => {
      assertBashBlocked(cmd, '.env');
    });
  }
  test('denies the debugger launch behind a repeat count', () => {
    const cmd = `repeat 1 {${G}}`;
    assertBlocked(runHook(bash(cmd)), cmd, { code: 'debugger-cli-spawn', tool: 'Bash' });
  });
  for (const cmd of ['- {cat .env}', `- {${G}}`, 'echo - {cat .env}', 'echo repeat 1 {cat .env}']) {
    test(`allows ${JSON.stringify(cmd)}`, () => {
      assertBashAllowed(cmd);
    });
  }
  // bash has no `repeat` word, so these functions get `{ .env` as operands and read it.
  for (const cmd of ['repeat() { cat "$3"; }; repeat 1 { .env', 'repeat() { shift 2; cat "$@"; }; repeat 1 { .env']) {
    test(`denies the read in ${JSON.stringify(cmd)}`, () => {
      assertBashBlocked(cmd, '.env');
    });
  }

  // Prefix stacks that `zsh -fc` runs: at most one of `!` and `coproc`, the precommand modifiers after every reserved
  // word, `nocorrect` first among them. A modifier takes no `{…}` body, so the braced form goes without one.
  const MODIFIERS = ['noglob', 'nocorrect', '-'];
  const PREFIXES = fc.array(fc.constantFrom('if', '!', 'coproc', 'repeat 1', ...MODIFIERS), { minLength: 1, maxLength: 3 })
    .filter((p) => {
      const first = p.findIndex((w) => MODIFIERS.includes(w));
      return p.filter((w) => w === '!' || w === 'coproc').length <= 1
        && (first === -1 || p.slice(first).every((w, i) => MODIFIERS.includes(w) && (i === 0 || w !== 'nocorrect')));
    });
  test('property: a keyword prefix never changes the verdict of the bare command', () => {
    const wrap = (prefixes, cmd) => prefixes.reduceRight((c, p) => (p === 'if' ? `if true; then ${c}; fi` : `${p} ${c}`), cmd);
    fc.assert(fc.property(PREFIXES, fc.constantFrom('cat .env', G, 'ls -la'), (prefixes, bare) => {
      const expected = bashVerdict(bare);
      const cmds = [wrap(prefixes, bare)];
      if (!prefixes.some((p) => MODIFIERS.includes(p))) cmds.push(wrap(prefixes, `{${bare}}`));
      for (const cmd of cmds) assert.deepEqual(bashVerdict(cmd), expected, cmd);
    }), { seed: 6138, numRuns: 100 });
  });

  // The hook's MAX_NESTING_DEPTH (not exported) is 3: a script nested deeper is `nesting-too-deep`.
  const LIMIT = 3;
  for (const levels of [LIMIT - 1, LIMIT, LIMIT + 1]) {
    test(`keywords at every level keep the depth limit: ${levels}`, () => {
      for (const [bare, within] of [['cat .env', 'secret-read'], [G, 'debugger-cli-spawn'], ['ls -la', undefined]]) {
        let cmd = bare;
        for (let k = 0; k < levels; k++) cmd = 'sh -c ' + JSON.stringify(`if true; then ${cmd}; fi`);
        assert.equal(bashVerdict(cmd)?.code, levels > LIMIT ? 'nesting-too-deep' : within, cmd);
      }
    });
  }
});
