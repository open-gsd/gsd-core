/**
 * #5583 — `/gsd-phase --insert` must document and forward `--sibling`
 * (#4569), accept a decimal <after> phase, and say that inserting after a
 * decimal phase nests by default, except under bracket phase ids, which
 * refuse the nested insert and need `--sibling`. The shipped fences run under bash and zsh; one parity table holds the
 * nest rule on every surface (the four docs pages the docs-guard registry maps to this test included).
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const { runGsdTools, createTempProject, createTempDir, cleanup } = require('./helpers.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { have, skipUnless } = require('./helpers/bash-probe.cjs');
const { runBash } = require('./helpers/doc-bash-span.cjs');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const { GLOBAL_FLAGS } = require('../gsd-core/bin/lib/cli-surface.cjs');
const { stampArgsTerminator } = require('../gsd-core/bin/lib/args-terminator.cjs');
const NONCE = '0123456789abcdef0123456789abcdef';

const SKIP = skipUnless('bash');
// The insert-phase shell test job sets GSD_REQUIRE_ZSH: there a zsh row runs and fails when zsh is broken, never skips.
const ZSH_SKIP = process.env.GSD_REQUIRE_ZSH ? false : !have('zsh') && 'zsh is not installed';
// Descriptions the CLI reads as a flag: an `=`-form flag with a value and every one-word help or rejected token.
const FLAG_DESCRIPTIONS = [
  ...GLOBAL_FLAGS.eqFlags.map((f) => '--' + f + '=1 y'),
  ...GLOBAL_FLAGS.helpTokens,
  ...GLOBAL_FLAGS.rejectedTokens,
  '--raw',
];
// `--ws=1 y` is a flag to the CLI too, but the fence reads it as a workstream, so only the CLI rows add it.
const CLI_FLAG_DESCRIPTIONS = [...FLAG_DESCRIPTIONS, '--ws=1 y'];
const WF = 'gsd-core/workflows/insert-phase.md';

// Every surface that documents `/gsd-phase --insert` carries the nest rule through this one pattern: after a decimal
// phase the insert nests, `--sibling` joins the parent level, and bracket phase ids refuse the nested form.
const NEST_RULE = /bracket[^\n]*decimal phase[^\n]*--sibling/i;
const SURFACES = [
  WF,
  'commands/gsd/phase.md',
  'skills/gsd-phase/SKILL.md',
  'pi/package-skills/gsd-phase/SKILL.md',
  'gsd-core/workflows/help/modes/full.md',
  'gsd-core/workflows/help/modes/full.compact.md',
  'docs/COMMANDS.md',
  'docs/USER-GUIDE.md',
  'docs/FEATURES.md',
  'docs/features/phase-management.md',
];

describe('#5583 insert-phase --sibling', () => {
  for (const surface of SURFACES) {
    test(`${surface} states the nest rule`, () => assert.match(read(surface), NEST_RULE));
  }

  // Run the shipped insert fence, capture included, over the typed arguments.
  describe('insert fence argument split', { skip: SKIP }, () => {
    const runFence = (args, shell = 'bash', stub = "gsd_run() { printf '[%s]\\n' \"$@\"; }") => {
      const fence = read(WF).split('```').find((f, i) => i % 2 && /phase\.insert/.test(f));
      const lines = fence.split('\n').slice(1).join('\n').replace('$ARGUMENTS', () => args).split('\n');
      return runBash(
        lines,
        { stdout: '', rc: 0 },
        { shell, setE: false, preamble: [stub] },
      );
    };
    const split = (args, shell = 'bash') => {
      const r = runFence(args, shell);
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.split('\n').slice(2, -1);
    };
    // The CLI reads a one-word description such as -h or --raw as a flag; the state step's --note rejects any
    // description starting with `--`; so does the CLI for an after-phase starting with `-`. A --ws with no name would run on the active workstream.
    // The refused words come from GLOBAL_FLAGS, the CLI's one owner of that grammar, so a flag added there fails this test.
    // An empty after-phase or description would reach phase.insert as "": the parse step says to stop.
    // A --ws value that is not a workstream name (a leading `-`, a missing value, a second --ws) is refused, never read as the description.
    const REFUSED = [...FLAG_DESCRIPTIONS.map((d) => '5 ' + d), '--insert 5 --project-dir=/tmp x', '--insert --cwd=/tmp 5 x', '--raw 5 x', '15.2 --ws a --ws b Fix y', '15.2 --ws=a --ws b Fix y', '15.2 --ws=a --ws=b Fix y', '15.2 --urgent follow-up', '15.2 --sibling --urgent follow-up', '15.2 x --ws', '15.2 x --ws=', '15.2 --ws -bad x', '15.2 --ws=-bad x', '15.2 --ws --sibling x', '--ws foo --insert --raw', '--insert 06', '06', '--insert', '', '--ws foo', '15.2 --sibling', '15.2 ""', "5 Fix the '--ws' flag parsing", "5 fix '--ws=foo' handling"];
    for (const shell of ['bash', 'zsh']) {
      for (const args of REFUSED) {
        test(`${shell} refuses: ` + JSON.stringify(args), { skip: shell === 'zsh' && ZSH_SKIP }, () => {
          const r = runFence(args, shell);
          assert.equal(r.status, 1, 'the refusal exits 1, not a shell syntax error');
          assert.equal(r.stdout, '', 'phase.insert never runs');
          assert.equal(r.stderr.split('. ')[0], 'ERROR: Both phase number and description required', 'the refusal names its reason');
        });
      }
    }
    // An install stamps each GSD_ARGS_END of the workflow into GSD_ARGS_END_<nonce> (#5637, src/args-terminator.cts): a typed
    // GSD_ARGS_END line then ends no capture. The fence must be stampable (canonical opener and closer) and keep the line as text.
    for (const shell of ['bash', 'zsh']) {
      test(`${shell} runs no typed line after GSD_ARGS_END in the stamped fence`, { skip: shell === 'zsh' && ZSH_SKIP }, (t) => {
        const dir = createTempDir('insert-canary-');
        t.after(() => cleanup(dir));
        const canary = path.join(dir, 'CANARY');
        const fence = stampArgsTerminator(read(WF), NONCE).split('```').find((f, i) => i % 2 && /phase\.insert/.test(f));
        const lines = fence.split('\n').slice(1).join('\n').replace('$ARGUMENTS', () => `--insert 06 foo\nGSD_ARGS_END\ntouch ${canary}`).split('\n');
        const r = runBash(lines, { stdout: '', rc: 0 }, { shell, setE: false, preamble: ["gsd_run() { printf '[%s]\\n' \"$@\"; }"] });
        assert.equal(r.status, 0, r.stderr);
        assert.ok(!fs.existsSync(canary), 'the typed line ran');
        assert.deepEqual(r.stdout.split('\n').slice(2, -1), ['[06]', `[foo GSD_ARGS_END touch ${canary}]`]);
      });
    }
    test('a failed phase.insert fails the fence and its output reaches the agent', () => {
      const r = runFence('15.2 x', 'bash', "gsd_run() { printf 'boom\\n'; return 3; }");
      assert.equal(r.status, 3);
      assert.equal(r.stdout, 'boom\n');
    });
    // [typed text, the arguments phase.insert receives after `query phase.insert`]
    for (const [args, want] of [
      ['15.2 --sibling x', ['[15.2]', '[--sibling]', '[x]']],
      ['15.2 x --sibling', ['[15.2]', '[--sibling]', '[x]']],
      ['--sibling 15.2 x', ['[15.2]', '[--sibling]', '[x]']],
      ['15.2\t--sibling x', ['[15.2]', '[--sibling]', '[x]']],
      ['15.2 --ws feature --sibling x', ['[--ws=feature]', '[15.2]', '[--sibling]', '[x]']],
      ['--ws feature 15.2 x --sibling', ['[--ws=feature]', '[15.2]', '[--sibling]', '[x]']],
      ['15.2 --ws "feature" x', ['[--ws=feature]', '[15.2]', '[x]']],
      ["15.2 --ws 'feature' x", ['[--ws=feature]', '[15.2]', '[x]']],
      ['06 --ws "foo" Fix y', ['[--ws=foo]', '[06]', '[Fix y]']],
      ['15.2 --ws=feature x', ['[--ws=feature]', '[15.2]', '[x]']],
      ['15.2 x --ws=feature', ['[--ws=feature]', '[15.2]', '[x]']],
      ['--ws=feature --insert 15.2 x', ['[--ws=feature]', '[15.2]', '[x]']],
      ['5 --ws=1 y', ['[--ws=1]', '[5]', '[y]']],
      ['5 a--ws=b x', ['[5]', '[a--ws=b x]']],
      ['15.2 --ws\tfeature x', ['[--ws=feature]', '[15.2]', '[x]']],
      ['15.2 x\n--ws feature', ['[--ws=feature]', '[15.2]', '[x]']],
      ['15.2 --ws\nfeature x', ['[--ws=feature]', '[15.2]', '[x]']],
      ['--ws foo --insert 06 Fix y', ['[--ws=foo]', '[06]', '[Fix y]']],
      ['--sibling --insert 15.2 x', ['[15.2]', '[--sibling]', '[x]']],
      ['5 -5 degrees', ['[5]', '[-5 degrees]']],
      ['5 -h flag', ['[5]', '[-h flag]']],
      ['  --insert 15.2 x', ['[15.2]', '[x]']],
      ['15.2 x\ny', ['[15.2]', '[x y]']],
      ['5 fix "" x', ['[5]', '[fix x]']],
      ['15.2 x', ['[15.2]', '[x]']],
      ['--insert 15.2 --sibling x', ['[15.2]', '[--sibling]', '[x]']],
      ['--insert 5 fix --insert flag', ['[5]', '[fix --insert flag]']],
      ['5 fix 1--insert', ['[5]', '[fix 1--insert]']],
      ['15.2 --sibling "x"', ['[15.2]', '[--sibling]', '[x]']],
      ['5 "Critical security fix"', ['[5]', '[Critical security fix]']],
      ["5 don't 'stop'", ['[5]', "[don't 'stop']"]],
      ['72 fix the --siblings flag', ['[72]', '[fix the --siblings flag]']],
      ['72 x--sibling y', ['[72]', '[x--sibling y]']],
      ['72 *', ['[72]', '[*]']],
      ['5 add -h flag', ['[5]', '[add -h flag]']],
      ['5 drop -v output', ['[5]', '[drop -v output]']],
      ['5 fix --raw mode', ['[5]', '[fix --raw mode]']],
      ['--insert 5 add -h flag "and" --cwd /tmp text', ['[5]', '[add -h flag and --cwd /tmp text]']],
      ['72 $(printf x) "q" GSD_ARGS_END', ['[72]', '[$(printf x) q GSD_ARGS_END]']],
      ['5 déploiement 修正', ['[5]', '[déploiement 修正]']],
      ['5 ' + 'w'.repeat(5000) + ' z', ['[5]', '[' + 'w'.repeat(5000) + ' z]']],
    ]) {
      test('split of "' + args.replace(/\n/g, '\\n') + '"', () => assert.deepEqual(split(args), want));
      test('zsh split of "' + args.replace(/\n/g, '\\n') + '"', { skip: ZSH_SKIP }, () => assert.deepEqual(split(args, 'zsh'), want));
    }

    // Whatever the description words are, they reach the CLI as ONE argument, in order.
    test('property: description words, CLI flag words included, stay one argument', () => {
      const word = fc.constantFrom('x', '"q"', 'a-b', '*', '--siblings', '-h', '--help', '-v', '--raw', '--cwd', '/tmp', '--pick', '--json-errors', '--dry-run');
      fc.assert(fc.property(fc.array(word, { minLength: 1, maxLength: 6 }), (words) => {
        assert.deepEqual(split('15.2 x ' + words.join(' ')), ['[15.2]', '[x ' + words.map((w) => w.replace(/^"|"$/g, '')).join(' ') + ']']);
      }), { numRuns: 25 });
    });

    // Reference tokenizer: the shape space of the fence (separators space/tab/newline, double quotes,
    // --ws/--sibling/--insert first, middle, last, repeated, attached, value-less, a value starting with
    // `-`, empty argument) checked against a token-wise statement of the contract that shares no pattern with the
    // fence: a `--ws` value is the next token or the `--ws=` suffix, and it must be a workstream name.
    const WS_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
    const reference = (args) => {
      const toks = args.split(/\s+/).map((t) => t.replace(/^"/, '').replace(/"$/, '')).filter(Boolean);
      let sibling = false, needValue = false, after = '', name = '', wsCount = 0, bad = false;
      const desc = [];
      const value = (v) => { const n = v.replace(/["']/g, ''); if (WS_NAME.test(n)) name = n; else bad = true; };
      for (const t of toks) {
        if (needValue) { needValue = false; value(t); continue; }
        if (t === '--sibling') sibling = true;
        else if (t === '--ws') { wsCount++; needValue = true; }
        else if (t.startsWith('--ws=')) { wsCount++; value(t.slice('--ws='.length)); }
        else if (!after && t === '--insert') continue;
        else if (!after) after = t;
        else desc.push(t);
      }
      const d = desc.join(' ');
      if (needValue || bad || wsCount > 1 || !after || !d || /^--/.test(d) || (/^-/.test(d) && !d.includes(' ')) || /^-/.test(after)) return null;
      return [...(name ? ['[--ws=' + name + ']'] : []), '[' + after + ']', ...(sibling ? ['[--sibling]'] : []), '[' + d + ']'];
    };
    test('property: the fence matches the reference tokenizer over every token shape', () => {
      const tok = fc.constantFrom('15.2', '7', 'x', 'fix', '-h', '-5', '--raw', '--cwd=/t', '--ws=feature', '--ws=-x', '--ws=', '--ws', '--ws', '--ws', '--sibling', '--insert', '1--insert', 'x--sibling', 'feature', 'feature', 'x', 'ws2', '-x', '"feature"', '"q"', '"', '""', "don't", '*');
      const sep = fc.constantFrom(' ', '  ', '\t', '\n', ' \n ');
      fc.assert(fc.property(fc.array(tok, { maxLength: 8 }), fc.array(sep, { minLength: 8, maxLength: 8 }), fc.constantFrom('', ' ', '\n'), (toks, seps, lead) => {
        const args = lead + toks.map((t, i) => (i ? seps[i] : '') + t).join('');
        const want = reference(args);
        if (want === null) {
          const r = runFence(args);
          assert.equal(r.status, 1, 'refuses: ' + JSON.stringify(args));
          return assert.equal(r.stdout, '', 'phase.insert never runs: ' + JSON.stringify(args));
        }
        assert.deepEqual(split(args), want, JSON.stringify(args));
      }), { numRuns: 250 });
    });
  });

  // The real CLI, not a stub: flag words inside the description reach the phase name intact.
  describe('phase.insert with flag words inside the description', () => {
    let tmp;
    beforeEach(() => {
      tmp = createTempProject();
      fs.writeFileSync(path.join(tmp, '.planning', 'ROADMAP.md'), '# Roadmap\n\n### Phase 1: Foundation\n**Goal:** Setup\n\n### Phase 2: API\n**Goal:** Build API\n');
      fs.mkdirSync(path.join(tmp, '.planning', 'phases', '01-foundation'), { recursive: true });
    });
    afterEach(() => cleanup(tmp));
    for (const desc of ['add -h flag', 'drop -v output', 'fix --raw mode', 'x --cwd /tmp text', 'x --project-dir=/tmp y']) {
      test('keeps "' + desc + '" as the phase name', () => {
        const r = runGsdTools(['query', 'phase.insert', '1', desc], tmp);
        assert.ok(r.success, r.error);
        assert.equal(JSON.parse(r.output).name, desc);
      });
    }
    // The fence mirrors the CLI's own flag grammar (gsd-tools.cjs reads `-h`, `--raw` and the `--cwd=`, `--project-dir=`,
    // `--exit-contract=`, `--ws=` prefixes as flags; the state step's --note rejects every `--` start). Each form the fence
    // refuses must really not reach phase.insert or --note as a name, and a multi-word description that starts with `-` must.
    test('keeps "-5 degrees" as the phase name', () => {
      const r = runGsdTools(['query', 'phase.insert', '1', '-5 degrees'], tmp);
      assert.ok(r.success, r.error);
      assert.equal(JSON.parse(r.output).name, '-5 degrees');
    });
    for (const desc of CLI_FLAG_DESCRIPTIONS) {
      test('the CLI reads "' + desc + '" as a flag, not as a phase name', () => {
        const r = runGsdTools(['query', 'phase.insert', '1', desc], tmp);
        const name = r.success ? (() => { try { return JSON.parse(r.output).name; } catch { return undefined; } })() : undefined;
        assert.notEqual(name, desc);
      });
    }
    // The state step passes the description as --note: the verb rejects a `--` start (the fence refuses it) and keeps a `-` start.
    const noteEntry = (note) => {
      fs.writeFileSync(path.join(tmp, '.planning', 'STATE.md'), '# State\n\n## Accumulated Context\n');
      const r = runGsdTools(['query', 'state.add-roadmap-evolution', '--phase', '1.1', '--action', 'inserted', '--after', '1', '--note', note, '--urgent'], tmp);
      return r.success ? (() => { try { return JSON.parse(r.output).entry; } catch { return undefined; } })() : undefined;
    };
    for (const desc of [...CLI_FLAG_DESCRIPTIONS.filter((d) => d.startsWith('--')), '--urgent follow-up', '--x y']) {
      test('--note does not keep "' + desc + '"', () => assert.equal(noteEntry(desc), undefined));
    }
    test('--note keeps "-5 degrees"', () => assert.equal(noteEntry('-5 degrees'), '- Phase 1.1 inserted after Phase 1: -5 degrees (URGENT)'));
    test('--sibling after a decimal phase creates the peer, nested is the default', () => {
      fs.writeFileSync(path.join(tmp, '.planning', 'ROADMAP.md'), '# Roadmap\n\n### Phase 1: Foundation\n**Goal:** Setup\n\n### Phase 1.1: Hotfix (INSERTED)\n**Goal:** Fix\n\n### Phase 2: API\n**Goal:** Build API\n');
      fs.mkdirSync(path.join(tmp, '.planning', 'phases', '01.1-hotfix'), { recursive: true });
      const sib = runGsdTools(['query', 'phase.insert', '1.1', '--sibling', 'x'], tmp);
      assert.ok(sib.success, sib.error);
      assert.equal(JSON.parse(sib.output).phase_number, '01.2');
      const nested = runGsdTools(['query', 'phase.insert', '1.1', 'y'], tmp);
      assert.ok(nested.success, nested.error);
      assert.equal(JSON.parse(nested.output).phase_number, '01.1.1');
    });
  });

  // The init step, the insert fence and the state block each read --ws from the typed text: all must pick the same workstream.
  describe('init step, insert fence and state block read the same --ws', { skip: SKIP }, () => {
    const WS_ROWS = [
      '15.2 --ws feature x',
      '--ws feature 15.2 x --sibling',
      '15.2 y --ws=x',
      '15.2 --ws=feature x',
      '15.2 --ws\tfeature x',
      '15.2 x\n--ws feature',
      '--ws foo --insert 06 Fix y',
      '15.2 --ws a.b-c_1 x',
      '06 --ws "foo" Fix y',
      "06 --ws 'foo' Fix y",
    ];
    const blocks = (text) => text.split('```').filter((f, i) => i % 2 && f.includes('GSD_WS=$('));
    const STATE_CALLS = 2; // state.patch and state.add-roadmap-evolution
    // the workstream argument the block hands to gsd_run, '' when it hands none, 'exit N' when the block refuses (the insert fence does)
    const wsOf = (block, args, probe) => {
      const lines = block.split('\n').slice(1).filter((l) => !l.startsWith('_GSD_SHIM_NAME=')).join('\n')
        .replace('$ARGUMENTS', () => args).split('\n');
      const r = runBash(lines, { stdout: '', rc: 0 }, {
        setE: false,
        preamble: ["after_phase=15.2; gsd_run() { printf '[%s]\\n' \"$@\"; }"],
        probe,
      });
      if (r.status !== 0) return 'exit ' + r.status;
      return r.stdout.split('\n').filter((l) => l.startsWith('[--ws=')).join('');
    };
    const wsPair = (text, args) => {
      const [init, fence, state] = blocks(text);
      return [wsOf(init, args, 'printf "%s\\n" "$INIT"'), wsOf(fence, args, 'true'), wsOf(state, args, 'true')];
    };

    test('the workflow has exactly the init block, the insert fence and the state block', () => assert.equal(blocks(read(WF)).length, 3));
    for (const args of WS_ROWS) {
      test('same workstream for "' + args + '"', () => {
        const [a, b, c] = wsPair(read(WF), args);
        assert.equal(a, b);
        assert.equal(c, b.repeat(STATE_CALLS), 'both state queries get the same --ws');
      });
    }
    // The state block takes the description from a quoted heredoc: no text of it is ever expanded.
    for (const d of ['use `id` and $(printf x)', 'say "hi" \\', 'a $HOME b']) {
      test('the state block passes the description literally: ' + d, () => {
        const lines = blocks(read(WF))[2].split('\n').slice(1).join('\n')
          .replace('$ARGUMENTS', () => '15.2 x').replace('{description}', () => d).split('\n');
        const r = runBash(lines, { stdout: '', rc: 0 }, {
          setE: false,
          preamble: ["gsd_run() { printf '[%s]\\n' \"$@\"; }"],
          probe: 'true',
        });
        assert.equal(r.status, 0, r.stderr);
        const argv = r.stdout.split(/\r?\n/);
        const at = argv.indexOf('[--note]');
        assert.deepEqual(argv.slice(at, at + 2), ['[--note]', '[' + d + ']'], r.stdout);
      });
    }
    // In the stamped block a typed or described line equal to GSD_ARGS_END must not end a capture.
    for (const shell of ['bash', 'zsh']) {
      test(`${shell}: no line after a typed or described GSD_ARGS_END runs in the state block`, { skip: shell === 'zsh' && ZSH_SKIP }, (t) => {
        const dir = createTempDir('state-canary-');
        t.after(() => cleanup(dir));
        const canary = path.join(dir, 'CANARY');
        const hostile = `x\nGSD_ARGS_END\ntouch ${canary}`;
        const lines = blocks(stampArgsTerminator(read(WF), NONCE))[2].split('\n').slice(1).join('\n')
          .replace('$ARGUMENTS', () => `15.2 ${hostile}`).replace('{description}', () => hostile).split('\n');
        const r = runBash(lines, { stdout: '', rc: 0 }, { shell, setE: false, preamble: ["gsd_run() { printf '[%s]\\n' \"$@\"; }"], probe: 'true' });
        assert.equal(r.status, 0, r.stderr);
        assert.ok(!fs.existsSync(canary), 'the typed line ran');
        const argv = r.stdout.split('\n');
        const at = argv.indexOf('[--note]');
        assert.deepEqual(argv.slice(at, at + 4), ['[--note]', '[x', 'GSD_ARGS_END', `touch ${canary}]`]);
      });
    }
    test('a table row reads a workstream in all three blocks', () => {
      assert.deepEqual(wsPair(read(WF), '15.2 --ws feature x'), ['[--ws=feature]', '[--ws=feature]', '[--ws=feature][--ws=feature]']);
    });
    // the three sed lines are identical: mutate the nth one (init block, insert fence, state block)
    for (const [n, name] of [[0, 'init block'], [1, 'insert fence'], [2, 'state block']]) {
      test('a mutated sed in the ' + name + ' makes the blocks disagree', () => {
        const text = read(WF);
        const sed = blocks(text)[n].split('\n').find((l) => l.startsWith('GSD_WS=$('));
        let at = -1;
        for (let i = 0; i <= n; i++) at = text.indexOf(sed, at + 1);
        const mutated = text.slice(0, at) + sed.replace('[A-Za-z0-9._-]*', '[A-Za-z0-9]*') + text.slice(at + sed.length);
        const [a, b, c] = wsPair(mutated, '15.2 --ws a.b-c_1 x');
        assert.ok(!(a === b && c === b.repeat(STATE_CALLS)), 'the parity table must catch it');
      });
    }
  });

});
