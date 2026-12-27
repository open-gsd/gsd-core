// #5531: the executor-prompt compose blocks of
// gsd-core/workflows/execute-phase/steps/executor-isolation-dispatch.md, run in real bash.
// The text checks that no shell run can show stay in the executor-isolation-prompt-contract text contract (scripts/static-checks/text-contracts/).
// Integration suite: the Linux lane; the generator's suffix rule keeps *.integration.test.cjs out of the Windows and macOS tiers.
'use strict';

// #6053: the fences run below guard GSD_WS; a user's shell has it set (empty without a workstream).
process.env.GSD_WS = '';

const { describe, test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');
const { cleanup, readFileNormalized, createTempDir } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { runHook, OUTCOME } = require('./helpers/process-seam.cjs');
const { HOOK_FANOUT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const {
  DISPATCH_STEP_PATH, RESOLUTION_STEP_PATH, createBlock, readBlock, extractFencedBashBlock,
} = require('./qa/tdd-walk.cjs');
const { substitutePlaceholders } = require('../scripts/lint-workflow-shellcheck.cjs');
const { renderRoleRules } = require('../gsd-core/bin/lib/loop-resolver.cjs');

describe('executor-isolation-dispatch: the compose blocks run in real bash (#5531)', () => {
  // Read at run time, so a missing fragment fails one hook, not the load of the file.
  let content;
  // The prefix the step declares in its own text, so a rename there cannot leave these tests proving nothing.
  let PREFIX;
  let STEM;
  before(() => {
    content = readFileNormalized(DISPATCH_STEP_PATH);
    const declared = /^_PROMPT_PREFIX='([^']+)'/m.exec(content);
    assert.ok(declared, 'the step declares _PROMPT_PREFIX');
    PREFIX = declared[1];
    STEM = `${PREFIX}-${WAVE}-${PHASE}-${PLAN}`;
  });

  const PHASE = '7';
  const PLAN = '3';
  // The wave id the blocks take from $WAVE_WORKTREE_MANIFEST, so one wave's file is another wave's stranger.
  const WAVE = 'gsd-worktree-wave-aBc123';
  const BOM = String.fromCharCode(0xfeff);
  // Every halt #5531 adds exits 69 UNAVAILABLE (the exit-code registry doc), so the exit code does not tell them apart: each case below
  // is a separate input, and a stub mark or a payload check shows that its own guard fired. The older guards keep exit 1.
  const EXIT = { mkdir: 69, leftover: 69, mktemp: 69, symlink: 69, none: 69, two: 69, nul: 69, unreadable: 69, count: 69, guard: 1 };
  // The two markers the read-and-check guards need, so a payload after them reaches the last guard.
  const GUARDED = '<required_reading>\nskipped_gitignored\n';

  /** A temp dir removed when the test `t` ends. */
  function tempDir(t) {
    const dir = createTempDir('gsd-5531-');
    t.after(() => cleanup(dir));
    return dir;
  }

  /** `text` as its own bash command with this plan's identifiers substituted, as the orchestrator does. */
  function runBlock(root, text, tail = '') {
    const script = `${root}.sh`;
    const code = text.replaceAll('{phase_number}', PHASE).replaceAll('{plan_number}', PLAN);
    fs.mkdirSync(path.dirname(root), { recursive: true });
    // The substitution must leave no placeholder behind except those in comments and in the stubbed TDD lookup line.
    const live = code.split('\n').filter((l) => !l.trimStart().startsWith('#') && !l.startsWith('_TDD_APPLICABLE_RAW='));
    assert.equal(substitutePlaceholders(live.join('\n')), live.join('\n'), 'every placeholder of the block is substituted');
    // failglob makes an unquoted glob that matches nothing fatal, as zsh does: the blocks must not rely on one.
    fs.writeFileSync(script, `set -euo pipefail\nshopt -s failglob\n${code}\n${tail}`);
    // Each block fans out to find, cat, rm and a printf|grep pipeline per guard: the fan-out bound of timeouts.cjs.
    return runHook(script, [], { interpreter: 'bash', timeoutMs: HOOK_FANOUT_TIMEOUT_MS, env: isolatedEnv({ home: path.dirname(root), override: { GSD_WS: '', ORCH_ROOT: root, WAVE_WORKTREE_MANIFEST: path.join(path.dirname(root), `${WAVE}.json`) } }) });
  }

  /** Block 1 (its TDD lookup stubbed to a successful "false"); returns the prompt file path it printed. */
  function create(root) {
    const r = runBlock(root, `gsd_run() { echo false; }\n${createBlock(content)}`);
    assert.equal(r.outcome, OUTCOME.EXITED, r.stderr);
    assert.equal(r.exitCode, 0, r.stderr);
    const made = fs.readdirSync(path.join(root, '.claude')).filter((n) => n.startsWith(`${STEM}-`));
    assert.equal(made.length, 1, 'block 1 leaves exactly one prompt file');
    return path.join(root, '.claude', made[0]);
  }

  /** The read-and-check block in a fresh shell; prints $EXECUTOR_PROMPT. */
  function readAndCheck(root) {
    return runBlock(root, readBlock(content), 'printf "%s" "$EXECUTOR_PROMPT"');
  }

  /** Put `name` under ORCH_ROOT/.claude with `text`. */
  function place(root, name, text = '') {
    const file = path.join(root, '.claude', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  }

  test('#5531: an apostrophe, a $(...) text and a backtick in the prompt reach the executor prompt unchanged and run no command', (t) => {
    const dir = tempDir(t);
    const root = path.join(dir, 'orch');
    const marker = path.join(dir, 'ran');
    const file = create(root);
    const prompt = `${GUARDED}the user's vision\n$(touch ${marker})\n\`touch ${marker}\`\n`;
    fs.writeFileSync(file, prompt);
    const r = readAndCheck(root);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(r.stdout, prompt, 'the prompt must reach the executor unchanged');
    assert.ok(!fs.existsSync(marker), 'the $(...) and backtick text must not run a command');
    assert.ok(!fs.existsSync(file), 'the prompt file is removed once read');
  });

  test('#5531: a CRLF, a BOM and trailing newlines reach the executor as written', (t) => {
    const root = path.join(tempDir(t), 'orch');
    fs.writeFileSync(create(root), `${BOM}${GUARDED.replaceAll('\n', '\r\n')}end\r\n\n\n`);
    const r = readAndCheck(root);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(r.stdout, `${BOM}${GUARDED.replaceAll('\n', '\r\n')}end\r\n\n\n`);
  });

  test('#5531: any mix of shell-hostile pieces (quotes, $(...), backticks, an XML closing tag, CRLF, a BOM) round-trips byte for byte through the read-and-check block and runs no command', (t) => {
    const dir = tempDir(t);
    const root = path.join(dir, 'orch');
    const marker = path.join(dir, 'ran');
    // Raw bytes too: 0xff is never valid UTF-8 and 0xc3 is a cut multibyte sequence. BSD tr stops at such a byte in a UTF-8 locale (the macOS review of 2026-11-09).
    const piece = fc.oneof(
      fc.constantFrom("'", '"', '\\', '$(touch ' + marker + ')', '`touch ' + marker + '`', '$HOME', '${x}', '\n', '\r\n', '\n</success_criteria>\n', 'a', 'x', ' ', '\u00fc', BOM).map((s) => Buffer.from(s)),
      fc.constantFrom(Buffer.from([0xff]), Buffer.from([0xc3])),
    );
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 12 }), (pieces) => {
        const prompt = Buffer.concat([Buffer.from(GUARDED), ...pieces]);
        fs.writeFileSync(create(root), prompt);
        // base64 carries the bytes: a decoded stdout string would turn 0xff into U+FFFD.
        const r = runBlock(root, readBlock(content), 'printf "%s" "$EXECUTOR_PROMPT" | base64');
        assert.equal(r.exitCode, 0, r.stderr);
        assert.ok(Buffer.from(r.stdout, 'base64').equals(prompt), 'the bytes must reach the executor unchanged');
        assert.ok(!fs.existsSync(marker), 'no command ran');
      }),
      // includeErrorInReport: fast-check 4 keeps the failed assertion in the thrown error's `cause`, which the run's
      // event serializer drops, so a red run named the counterexample and not the exit code, stderr or byte mismatch.
      { numRuns: 20, includeErrorInReport: true, examples: [[[Buffer.from('a'), Buffer.from([0xff]), Buffer.from('b')]], [[Buffer.from([0xc3])]]] },
    );
  });

  test('#5531: the NUL check counts bytes in the C locale (BSD tr and wc fail in a UTF-8 locale on a byte that is not valid there)', (t) => {
    const root = path.join(tempDir(t), 'orch');
    const prompt = `${GUARDED}aÿb\n`;
    fs.writeFileSync(create(root), prompt);
    // GNU tr cannot show the macOS fault, so the stubs misbehave unless the call carries LC_ALL=C, as BSD tr does on such a byte: tr stops
    // after two bytes, wc prints no count (an empty count halts the block). The parent's LC_ALL is unset, or a CI value of C would make both stubs behave.
    const stubs = [
      'unset LC_ALL',
      'tr() { if [ "${LC_ALL:-}" = C ]; then command tr "$@"; else command tr "$@" | command head -c 2; fi; }',
      'wc() { if [ "${LC_ALL:-}" = C ]; then command wc "$@"; else return 1; fi; }',
    ].join('\n');
    const r = runBlock(root, `${stubs}\n${readBlock(content)}`, 'printf "%s" "$EXECUTOR_PROMPT"');
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(r.stdout, prompt, 'the prompt must reach the executor unchanged');
  });

  test('#5531: a prompt larger than a pipe buffer passes the contract checks although grep -q stops reading at its first match', (t) => {
    const root = path.join(tempDir(t), 'orch');
    // Over the 64 KiB pipe buffer, so a printf feeding a grep that has already exited is killed by SIGPIPE (141), which `set -o pipefail`
    // turns into a failed check: the required-reading guard then halts on a prompt that carries the marker, and the `&&` guards for the
    // markers that must be absent read the same SIGPIPE as "not found". The stub answers each guard pattern at once without reading, as a
    // grep -q that matched on the first chunk does.
    const prompt = `${GUARDED}${'x'.repeat(200 * 1024)}\n`;
    fs.writeFileSync(create(root), prompt);
    const stub = [
      'grep() {',
      '  case "$*" in',
      "    *'<required_reading>'*|*skipped_gitignored*) return 0 ;;",
      "    *'Inline the actual contents'*|*AGENT_SKILLS*|*TDD_APPLICABLE*) return 1 ;;",
      '  esac',
      '  command grep "$@"',
      '}',
    ].join('\n');
    const r = runBlock(root, `${stub}\n${readBlock(content)}`, 'printf "%s" "$EXECUTOR_PROMPT" | wc -c | tr -d " "');
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(Number(r.stdout), Buffer.byteLength(prompt), 'the whole prompt must reach the executor');
  });

  test('#5531: block 1 prints the TDD verdict it resolved, so the orchestrator can fill the ${TDD_APPLICABLE ? ...} line', (t) => {
    const root = path.join(tempDir(t), 'orch');
    for (const verdict of ['true', 'false']) {
      const r = runBlock(root, `gsd_run() { echo ${verdict}; }\n${createBlock(content)}`);
      assert.equal(r.exitCode, 0, r.stderr);
      const [made] = fs.readdirSync(path.join(root, '.claude'));
      assert.equal(r.stdout, `PROMPT_FILE=${path.join(root, '.claude', made)}\nTDD_APPLICABLE=${verdict}\n`, `block 1 prints its file and the verdict ${verdict}`);
    }
  });

  test('#7292: both TDD blocks halt when the query exits 0 without answering true or false', (t) => {
    const root = path.join(tempDir(t), 'orch');
    // The harness backend's block without its CLI bootstrap line, which would replace the stub.
    const lines = extractFencedBashBlock(readFileNormalized(RESOLUTION_STEP_PATH), 0).split('\n');
    const kept = lines.filter((l) => !l.startsWith('_GSD_SHIM_NAME='));
    assert.equal(lines.length - kept.length, 1, 'exactly the bootstrap line is removed');
    const harness = kept.join('\n')
      .replaceAll('{phase_dir}', 'phase-dir').replaceAll('{plan_file}', 'plan.md');
    for (const [name, block] of [['dispatch', createBlock(content)], ['harness', harness]]) {
      for (const stub of [':', 'echo maybe']) {
        const r = runBlock(root, `gsd_run() { ${stub}; }\n${block}`);
        assert.equal(r.exitCode, EXIT.guard, `${name}, gsd_run() { ${stub}; }: ${r.stderr}`);
        assert.match(r.stderr, /could not resolve TDD-applicability/, `${name}, ${stub}`);
      }
    }
  });

  test('#5531: block 1 halts with the unavailable code when the directory, a dangling .claude link, the leftover removal or mktemp fails', (t) => {
    const dir = tempDir(t);
    // The directory halt and the later mktemp halt share exit 69: a stubbed mktemp leaves a mark, so a halt before it shows the directory guard fired.
    const cases = {
      mkdir: [(root) => fs.writeFileSync(path.join(root, '.claude'), 'a file where the directory should be'), 'mktemp() { : > "$MARK"; return 1; }\n'],
      // The removals run in node: a failing node stands in for a removal that fails, also as root.
      leftover: [() => {}, 'node() { return 1; }\nmktemp() { : > "$MARK"; return 1; }\n'],
      symlink: [(root) => fs.symlinkSync(path.join(root, 'nowhere'), path.join(root, '.claude')), 'mktemp() { : > "$MARK"; return 1; }\n'],
      mktemp: [() => {}, 'mktemp() { return 1; }\n'],
    };
    for (const [name, [setup, stub]] of Object.entries(cases)) {
      const root = path.join(dir, name);
      const mark = path.join(dir, `${name}-mktemp-ran`);
      const prelude = stub.replace('"$MARK"', `"${mark}"`);
      fs.mkdirSync(root, { recursive: true });
      setup(root);
      const r = runBlock(root, `gsd_run() { echo false; }\n${prelude}${createBlock(content)}`);
      if (stub.includes('MARK')) assert.ok(!fs.existsSync(mark), `${name}: the directory guard halts before mktemp`);
      assert.equal(r.exitCode, EXIT[name], `${name} must halt with its code: ${r.stderr}`);
    }
  });

  test('#7143: marker text inside the advisory executor rules block does not halt the spawn', (t) => {
    const root = path.join(tempDir(t), 'advisory');
    const inline = 'Inline the actual contents $' + '{AGENT_SKILLS} $' + '{TDD_APPLICABLE';
    const prompt = `${GUARDED}${renderRoleRules([{ kind: 'contribution', into: 'executor', capId: 'x', fragment: { inline } }], 'executor')}\n`;
    place(root, `${STEM}-aaaaaa`, prompt);
    const r = runBlock(root, readBlock(content), 'printf "%s" "$EXECUTOR_PROMPT"');
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(r.stdout, prompt);
  });

  test('#5531: the read-and-check block removes the matched file and halts for no match, two matches and a NUL byte (exit 69) and, with the shared exit 1, an empty file, a truncated or unmarked file and each unfinished-template marker', (t) => {
    const dir = tempDir(t);
    const put = (text) => (root) => [place(root, `${STEM}-aaaaaa`, text)];
    const cases = {
      none: [() => [], EXIT.none],
      two: [(root) => [place(root, `${STEM}-aaaaaa`, GUARDED), place(root, `${STEM}-bbbbbb`, GUARDED)], EXIT.two],
      empty: [put(''), EXIT.guard],
      nul: [put(`${GUARDED}a\0b`), EXIT.nul],
      truncated: [put('objective only'), EXIT.guard],
      noReading: [put('skipped_gitignored\n'), EXIT.guard],
      noSkip: [put('<required_reading>\n'), EXIT.guard],
      skipOnlyInRules: [put('<required_reading>\n<capability_executor_rules>\nskipped_gitignored\n</capability_executor_rules>\n'), EXIT.guard],
      readingOnlyInRules: [put('<capability_executor_rules>\n<required_reading>\n</capability_executor_rules>\nskipped_gitignored\n'), EXIT.guard],
      placeholder: [put(`${GUARDED}Inline the actual contents`), EXIT.guard],
      persona: [put(`${GUARDED}$` + '{AGENT_SKILLS}'), EXIT.guard],
      tdd: [put(`${GUARDED}$` + '{TDD_APPLICABLE'), EXIT.guard],
      contributions: [put(`${GUARDED}$` + '{EXECUTOR_CONTRIBUTIONS}'), EXIT.guard],
      afterRules: [put(`${GUARDED}<capability_executor_rules>\nx\n</capability_executor_rules>\n$` + '{AGENT_SKILLS}'), EXIT.guard],
    };
    for (const [name, [setup, code]] of Object.entries(cases)) {
      const root = path.join(dir, name);
      const files = setup(root);
      // A stub leaves a mark when a later step runs: grep for the empty guard, cat for the no-match guard (without its guard the empty
      // path would fail inside cat and still exit 69).
      const mark = path.join(dir, `${name}-stub-ran`);
      const stub = { empty: 'grep', none: 'cat' }[name];
      const prelude = stub ? `${stub}() { : > "${mark}"; return 1; }\n` : '';
      const r = runBlock(root, `${prelude}${readBlock(content)}`, 'printf "%s" "$EXECUTOR_PROMPT"');
      assert.equal(r.outcome, OUTCOME.EXITED, `${name}: ${r.stderr}`);
      assert.equal(r.exitCode, code, `${name} must halt with its code: ${r.stderr}`);
      assert.equal(r.stdout, '', `${name}: no prompt printed`);
      if (stub) assert.ok(!fs.existsSync(mark), `${name}: the guard itself halts, before the ${stub} step`);
      for (const f of files) assert.ok(!fs.existsSync(f) && fs.readdirSync(path.dirname(f)).length === 0, `${name}: every match removed`);
    }
  });

  test('#5531: the read-and-check block counts a matching directory as no prompt file, halts and removes it', (t) => {
    const root = path.join(tempDir(t), 'orch');
    const dir = path.join(root, '.claude', `${STEM}-aaaaaa`);
    fs.mkdirSync(dir, { recursive: true });
    const mark = path.join(tempDir(t), 'cat-ran');
    const r = runBlock(root, `cat() { : > "${mark}"; return 1; }\n${readBlock(content)}`, 'printf "%s" "$EXECUTOR_PROMPT"');
    assert.equal(r.outcome, OUTCOME.EXITED, r.stderr);
    assert.equal(r.exitCode, EXIT.none, r.stderr);
    assert.ok(!fs.existsSync(mark), 'the no-file guard halts before any read');
    assert.equal(r.stdout, '', 'no prompt printed');
    assert.ok(!fs.existsSync(dir), 'a matching directory is removed, so the next dispatch of the plan does not halt on it');
  });

  test('#5531: a symlink named like the prompt file is no prompt file: the block halts, removes the link and never reads its target', (t) => {
    const dir = tempDir(t);
    const root = path.join(dir, 'orch');
    const target = path.join(dir, 'elsewhere.txt');
    fs.writeFileSync(target, `${GUARDED}text that must not reach the executor\n`);
    const link = path.join(root, '.claude', `${STEM}-aaaaaa`);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(target, link);
    const mark = path.join(dir, 'cat-ran');
    const r = runBlock(root, `cat() { : > "${mark}"; return 1; }\n${readBlock(content)}`, 'printf "%s" "$EXECUTOR_PROMPT"');
    assert.equal(r.outcome, OUTCOME.EXITED, r.stderr);
    assert.equal(r.exitCode, EXIT.none, r.stderr);
    assert.ok(!fs.existsSync(mark), 'the no-file guard halts before any read');
    assert.equal(r.stdout, '', 'no prompt printed');
    assert.throws(() => fs.lstatSync(link), { code: 'ENOENT' }, 'the link is removed');
    assert.ok(fs.existsSync(target), 'the link target stays');
  });

  test('#5531: block 1 leaves a symlink named like the prompt file in place and still creates its own file', (t) => {
    const dir = tempDir(t);
    const root = path.join(dir, 'orch');
    const target = path.join(dir, 'elsewhere.txt');
    fs.writeFileSync(target, 'kept');
    const link = path.join(root, '.claude', `${STEM}-aaaaaa`);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(target, link);
    const r = runBlock(root, `gsd_run() { echo false; }\n${createBlock(content)}`);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the leftover removal matches regular files only');
    assert.equal(fs.readFileSync(target, 'utf8'), 'kept');
  });

  test('#5531: the read-and-check block removes a regular prompt file whose read fails and halts with the unreadable code', (t) => {
    const root = path.join(tempDir(t), 'orch');
    const file = place(root, `${STEM}-aaaaaa`, GUARDED);
    // A failing `cat` stands in for a mode-000 file without mode bits, so the case also runs as root.
    const mark = path.join(path.dirname(root), 'cat-ran');
    const r = runBlock(root, `cat() { : > "${mark}"; return 1; }\n${readBlock(content)}`, 'printf "%s" "$EXECUTOR_PROMPT"');
    assert.equal(r.outcome, OUTCOME.EXITED, r.stderr);
    assert.equal(r.exitCode, EXIT.unreadable, r.stderr);
    assert.ok(fs.existsSync(mark), 'the read ran and failed, unlike the no-file halt');
    assert.ok(!fs.existsSync(file), 'the file is removed before the halt');
  });

  test('#5531: the read-and-check block halts (exit 69) when a byte count fails instead of skipping the NUL check, and when the removal fails', (t) => {
    const dir = tempDir(t);
    // A failing `wc` leaves one count empty (the first count reads a file, the second reads a pipe); a failing `rm` leaves the file.
    // Neither may let the prompt through.
    // Each stub leaves the mark of its case name, so a halt is told apart by the step that failed, not by its message.
    const stubFor = (name, fn, test) => `${fn}() { if ${test}; then : > "${path.join(dir, `${name}-stub-failed`)}"; return 1; fi; command ${fn} "$@"; }`;
    const cases = {
      bytes: [stubFor('bytes', 'wc', '[ ! -p /dev/stdin ]'), true],
      nonnul: [stubFor('nonnul', 'wc', '[ -p /dev/stdin ]'), true],
      remove: [stubFor('remove', 'rm', 'true'), false],
    };
    for (const [name, [stub, removed]] of Object.entries(cases)) {
      const root = path.join(dir, name);
      const file = place(root, `${STEM}-aaaaaa`, GUARDED);
      const r = runBlock(root, `${stub}\n${readBlock(content)}`, 'printf "%s" "$EXECUTOR_PROMPT"');
      assert.equal(r.outcome, OUTCOME.EXITED, `${name}: ${r.stderr}`);
      assert.equal(r.exitCode, EXIT.count, `${name}: ${r.stderr}`);
      assert.ok(fs.existsSync(path.join(dir, `${name}-stub-failed`)), `${name}: its stubbed step failed`);
      assert.equal(r.stdout, '', `${name}: no prompt printed`);
      assert.equal(!fs.existsSync(file), removed, `${name}: the count halt removes the file; the stubbed rm cannot`);
    }
  });

  // #7473: an empty name once made the prompt path the .claude directory itself, which the removal then deleted.
  test('#7473: a prompt file that vanishes between the count and the name lookup halts, and .claude survives', (t) => {
    const root = path.join(tempDir(t), 'orch');
    const file = place(root, `${STEM}-aaaaaa`, GUARDED);
    const other = place(root, 'settings.json', 'kept');
    const stub = `node() { command node "$@" || return; if [ "$4" = count ]; then command rm -f -- "${file}"; fi; }`;
    const r = runBlock(root, `${stub}\n${readBlock(content)}`, 'printf "%s" "$EXECUTOR_PROMPT"');
    assert.equal(r.outcome, OUTCOME.EXITED, r.stderr);
    assert.equal(r.exitCode, EXIT.none, r.stderr);
    assert.ok(!fs.existsSync(file), 'the stub removed the file after it was counted');
    assert.equal(r.stdout, '', 'no prompt printed');
    assert.equal(fs.readFileSync(other, 'utf8'), 'kept', 'the .claude directory stays');
  });

  test('#5531: the name pattern keeps plan 3 apart from plan 30, plan 9 and the plan 3 of another wave for the lookup and for the leftover removal', (t) => {
    const root = path.join(tempDir(t), 'orch');
    const others = [place(root, `${PREFIX}-${WAVE}-${PHASE}-30-abcdef`, GUARDED), place(root, `${PREFIX}-${WAVE}-${PHASE}-9-abcdef`, GUARDED), place(root, `${PREFIX}-gsd-worktree-wave-zZ9876-${PHASE}-${PLAN}-abcdef`, GUARDED)];
    const r = readAndCheck(root);
    assert.equal(r.exitCode, EXIT.none, 'plan 3 finds no file when only other plans have one');
    for (const f of others) assert.ok(fs.existsSync(f), 'the halt removes only this plan\'s matches');
    const leftover = place(root, `${STEM}-abcdef`, 'old');
    const file = create(root);
    assert.ok(!fs.existsSync(leftover), 'block 1 removes this plan\'s leftover file');
    assert.ok(fs.existsSync(file) && others.every((f) => fs.existsSync(f)), 'block 1 creates its file and keeps the other plans\'');
  });

  test('#5531: a root path with a space, quotes, a newline, a non-ASCII character, $(...) and a backtick is data: compose and read-and-check run no command and keep the prompt', (t) => {
    const dir = tempDir(t);
    const marker = path.join(dir, 'ran');
    const root = path.join(dir, `or ch's \n\u00fc $(touch ${marker}) \`touch ${marker}\``);
    const prompt = `${GUARDED}the user's vision\n`;
    const file = create(root);
    fs.writeFileSync(file, prompt);
    const r = readAndCheck(root);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(r.stdout, prompt);
    assert.ok(!fs.existsSync(marker), 'path text ran no command');
  });

  test('#5531: block 1 sweeps a prompt file of any wave just over a day old, keeps one just under, and keeps a fresh one', (t) => {
    const root = path.join(tempDir(t), 'orch');
    const aged = (wave, seconds) => {
      const file = place(root, `${PREFIX}-${wave}-${PHASE}-${PLAN}-abcdef`, GUARDED);
      const when = new Date(Date.now() - seconds * 1000);
      fs.utimesSync(file, when, when);
      return file;
    };
    const minute = 60;
    const over = aged('gsd-worktree-wave-oLd111', 1441 * minute);
    // find -mmin +1440 counts the age in whole minutes rounded up, so a file 30 seconds short of the limit is the limit input
    // that stays; a file at exactly the limit is a little older by the time find runs and joins the swept side.
    const atLimit = aged('gsd-worktree-wave-oLd333', 1440 * minute - 30);
    const under = aged('gsd-worktree-wave-oLd222', 1439 * minute);
    const fresh = aged('gsd-worktree-wave-zZ9876', 0);
    create(root);
    assert.ok(!fs.existsSync(over), 'a file one minute over the limit is swept');
    assert.ok([atLimit, under, fresh].every((f) => fs.existsSync(f)), 'a file at the limit, one minute under it and a fresh one stay');
  });

  // #7473: the removals were `find` calls, which agent shells refuse. What they delete must not grow.
  test('#7473: with find refused, block 1 removes exactly what the old find removals did: old entries of the prefix of any type, this plan\'s regular leftover, and no near miss', (t) => {
    const dir = tempDir(t);
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'kept'), 'x');
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    const build = (root) => {
      const at = (name) => path.join(root, '.claude', name);
      const age = (name) => fs.utimesSync(at(name), twoDaysAgo, twoDaysAgo);
      const other = `${PREFIX}-gsd-worktree-wave-oLd111-1-1`;
      for (const name of [`${other}-abcdef`, `${PREFIX}-`, PREFIX, `x${PREFIX}-old`, `${PREFIX}_old`, `${STEM}-abcdef`, `${STEM}-abcde`, `${STEM}-abcdefg`, `${STEM}-fresh1`, `${other}-new123`]) place(root, name, 'x');
      for (const name of [`${other}-dir`, `${STEM}-dirdir`]) { fs.mkdirSync(at(name)); fs.writeFileSync(path.join(at(name), 'inner'), 'x'); }
      fs.symlinkSync(outside, at(`${other}-link`), 'dir');
      fs.symlinkSync(path.join(outside, 'kept'), at(`${STEM}-linkfl`));
      // A link's own age is what counts.
      fs.lutimesSync(at(`${other}-link`), twoDaysAgo, twoDaysAgo);
      for (const name of [`${other}-abcdef`, `${PREFIX}-`, PREFIX, `x${PREFIX}-old`, `${PREFIX}_old`, `${other}-dir`]) age(name);
    };
    const before = path.join(dir, 'old');
    const after = path.join(dir, 'new');
    build(before);
    build(after);
    const oldRemovals = [
      `find -H "$ORCH_ROOT/.claude" -maxdepth 1 -name '${PREFIX}-*' -mmin +1440 -exec rm -rf -- {} +`,
      `find -H "$ORCH_ROOT/.claude" -maxdepth 1 -type f -name '${STEM}-??????' -exec rm -rf -- {} +`,
    ].join('\n');
    assert.equal(runBlock(before, oldRemovals).exitCode, 0);
    const r = runBlock(after, `find() { return 126; }\ngsd_run() { echo false; }\n${createBlock(content)}`);
    assert.equal(r.exitCode, 0, r.stderr);
    const made = path.basename(r.stdout.split('\n')[0].slice('PROMPT_FILE='.length));
    assert.deepEqual(fs.readdirSync(path.join(after, '.claude')).filter((n) => n !== made).sort(), fs.readdirSync(path.join(before, '.claude')).sort());
    for (const name of [PREFIX, `x${PREFIX}-old`, `${PREFIX}_old`, `${STEM}-abcde`, `${STEM}-abcdefg`, `${STEM}-linkfl`]) {
      assert.ok(fs.lstatSync(path.join(after, '.claude', name)), `${name} is a near miss and stays`);
    }
    assert.ok(fs.existsSync(path.join(outside, 'kept')), 'no link target is touched');
  });

  test('#5531: a none or two match halt removes the matches through a .claude that is a symlink', (t) => {
    const dir = tempDir(t);
    const root = path.join(dir, 'orch');
    const target = path.join(dir, 'elsewhere');
    fs.mkdirSync(target, { recursive: true });
    fs.mkdirSync(root, { recursive: true });
    fs.symlinkSync(target, path.join(root, '.claude'));
    const two = ['aaaaaa', 'bbbbbb'].map((n) => {
      const file = path.join(target, `${STEM}-${n}`);
      fs.writeFileSync(file, GUARDED);
      return file;
    });
    const r = readAndCheck(root);
    assert.equal(r.exitCode, EXIT.two, r.stderr);
    assert.ok(two.every((f) => !fs.existsSync(f)), 'the halt removal reaches through the link');
  });

  test('#5531: a .claude that is a symlink to a directory is followed: the prompt file lands in the target', (t) => {
    const dir = tempDir(t);
    const root = path.join(dir, 'orch');
    const target = path.join(dir, 'elsewhere');
    fs.mkdirSync(target, { recursive: true });
    fs.mkdirSync(root, { recursive: true });
    fs.symlinkSync(target, path.join(root, '.claude'));
    // A leftover of this wave and plan, and a crashed wave's two-day-old file, both sit in the target.
    const leftover = path.join(target, `${STEM}-abcdef`);
    fs.writeFileSync(leftover, 'old');
    const crashed = path.join(target, `${PREFIX}-gsd-worktree-wave-oLd111-${PHASE}-${PLAN}-abcdef`);
    fs.writeFileSync(crashed, 'old');
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    fs.utimesSync(crashed, twoDaysAgo, twoDaysAgo);
    const unrelated = path.join(target, 'notes.txt');
    fs.writeFileSync(unrelated, 'keep');
    fs.utimesSync(unrelated, twoDaysAgo, twoDaysAgo);
    const file = create(root);
    assert.equal(path.dirname(fs.realpathSync(file)), fs.realpathSync(target));
    assert.ok(!fs.existsSync(leftover) && !fs.existsSync(crashed), 'the leftover removal and the sweep reach through the link');
    assert.ok(fs.existsSync(unrelated), 'a file of no wave in the target stays');
    const prompt = `${GUARDED}through a link\n`;
    fs.writeFileSync(file, prompt);
    const r = readAndCheck(root);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(r.stdout, prompt, 'the read-and-check block finds the file through the link');
  });
});
