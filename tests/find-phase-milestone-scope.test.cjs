'use strict';

/**
 * #6978: `find-phase <N> --milestone <version>` searches only that milestone's phases: its archive
 * `milestones/v<version>-phases/`, plus the active `phases/` only when `<version>` is the current milestone. The
 * version is written `1.0` or `v1.0`. `ambiguous_matches` and `searched_directories` cover that scope only. Without
 * the flag every archive is searched and a number that several hold is refused (ADR-7241, #7253). Tokens past the phase
 * are ignored, with or without the flag. An
 * invalid `--milestone`, or a second one, is a usage error that searches nothing. The result depends on the active
 * workstream, so the registry declares the verb workstream scoped.
 *
 * Every row runs the real CLI in a child process on a fixture. Cases 1-3 are the issue's: after
 * --reset-phase-numbers, (1) an older archive shadows the audited one, (2) an older archive's ambiguity stops a phase
 * that has no directory, (3) an active phase of the next milestone answers for an archived one.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempProject, cleanup, TEST_ENV_BASE } = require('./helpers.cjs');
const { TOOLS_PATH } = require('./helpers/gsd-tools-cli.cjs');
const { runNode, requireExited } = require('./helpers/process-seam.cjs');
const { ERROR_REASON } = require('../gsd-core/bin/lib/io.cjs');
const { CLI_SURFACE } = require('../gsd-core/bin/lib/cli-surface.cjs');

const OLD = '.planning/milestones/v1.0-phases/01-old';
const NEW = '.planning/milestones/v2.0-phases/01-new';
const ARCHIVED = '.planning/milestones/v1.0-phases/01-setup';
const ACTIVE = '.planning/phases/01-next';
// A ROADMAP whose current milestone is `version`.
const roadmap = (version) => `# Roadmap\n\n## ${version} Current\n\n### Phase 1: Setup\n\n**Goal**: g\n`;

// A project with the given directories (relative, posix) and a ROADMAP naming `current` (null: no milestone heading).
function project(t, dirs, { current = 'v2.0' } = {}) {
  const dir = createTempProject('gsd-find-phase-milestone-');
  t.after(() => cleanup(dir));
  for (const rel of dirs) fs.mkdirSync(path.join(dir, ...rel.split('/')), { recursive: true });
  fs.writeFileSync(path.join(dir, '.planning', 'ROADMAP.md'), current === null ? '# Roadmap\n\n### Phase 1: Setup\n' : roadmap(current));
  return dir;
}

// The real CLI through the process seam; a child that did not exit throws, naming itself (TESTING-STANDARDS.md).
function runTools(args, dir) {
  return requireExited(runNode([TOOLS_PATH, ...args], { cwd: dir, env: { ...process.env, ...TEST_ENV_BASE } }), `gsd-tools ${args.join(' ')}`);
}

// find-phase's JSON answer, which must exit 0.
function find(dir, ...args) {
  const r = runTools(['find-phase', ...args], dir);
  assert.equal(r.exitCode, 0, r.stderr);
  return JSON.parse(r.stdout);
}

// A milestone version of exactly `length` characters: `prefix` (`''` or `v`), then `1.` and zeros.
const milestoneOfLength = (length, prefix) => `${prefix}1.${'0'.repeat(length - prefix.length - 2)}`;

const norm = (list) => list.map((p) => path.posix.normalize(p));

describe('find-phase --milestone scopes the lookup to one milestone (#6978)', () => {
  describe('case 1: an older archive no longer shadows the audited one', () => {
    for (const version of ['2.0', 'v2.0']) {
      test(`--milestone ${version} answers v2.0's phase 01, not v1.0's`, (t) => {
        const dir = project(t, [OLD, NEW]);
        const out = find(dir, '01', '--milestone', version);
        assert.equal(out.found, true);
        assert.equal(out.directory, NEW);
      });
    }

    test('--milestone 1.0 answers v1.0\'s phase 01', (t) => {
      const dir = project(t, [OLD, NEW]);
      assert.equal(find(dir, '01', '--milestone', '1.0').directory, OLD);
    });
  });

  describe("case 2: an older archive's ambiguity does not stop a phase that has no directory", () => {
    test('--milestone 2.0 answers none, with no ambiguous_matches, and searched only v2.0\'s archive', (t) => {
      const dir = project(t, ['.planning/milestones/v1.0-phases/01-old', '.planning/milestones/v1.0-phases/01-dup', '.planning/milestones/v2.0-phases/02-other'], { current: 'v3.0' });
      const out = find(dir, '01', '--milestone', '2.0');
      assert.equal(out.found, false);
      assert.equal(out.directory, null);
      assert.equal(Object.hasOwn(out, 'ambiguous_matches'), false);
      assert.deepEqual(norm(out.searched_directories), ['.planning/milestones/v2.0-phases']);
    });

    test('a number that matches several directories inside the scope is still ambiguous', (t) => {
      const dir = project(t, ['.planning/milestones/v2.0-phases/01-a', '.planning/milestones/v2.0-phases/01-b', OLD], { current: 'v3.0' });
      const out = find(dir, '01', '--milestone', 'v2.0');
      assert.equal(out.found, false);
      assert.deepEqual([...out.ambiguous_matches].sort(), ['.planning/milestones/v2.0-phases/01-a', '.planning/milestones/v2.0-phases/01-b']);
      assert.deepEqual(norm(out.searched_directories), ['.planning/milestones/v2.0-phases']);
    });
  });

  describe("case 3: the active phases are searched only for the current milestone", () => {
    test('auditing an archived v1.0 while phases/ holds v2.0\'s phase 01 answers v1.0\'s archive', (t) => {
      const dir = project(t, [ARCHIVED, ACTIVE], { current: 'v2.0' });
      assert.equal(find(dir, '01', '--milestone', '1.0').directory, ARCHIVED);
    });

    test('the current milestone searches phases/ first, then its own archive', (t) => {
      const dir = project(t, [ARCHIVED, ACTIVE, '.planning/milestones/v2.0-phases/02-done'], { current: 'v2.0' });
      assert.equal(find(dir, '01', '--milestone', 'v2.0').directory, ACTIVE);
      const none = find(dir, '07', '--milestone', 'v2.0');
      assert.equal(none.found, false);
      assert.deepEqual(norm(none.searched_directories), ['.planning/phases', '.planning/milestones/v2.0-phases']);
    });

    test('a milestone that is not current and has no archive searches nothing', (t) => {
      const dir = project(t, [ARCHIVED, ACTIVE], { current: 'v2.0' });
      const out = find(dir, '01', '--milestone', '1.5');
      assert.equal(out.found, false);
      assert.deepEqual(out.searched_directories, []);
    });

    test('with no current milestone to compare, the active phases are not searched', (t) => {
      const dir = project(t, [ACTIVE], { current: null });
      const out = find(dir, '01', '--milestone', '1.0');
      assert.equal(out.found, false);
      assert.deepEqual(out.searched_directories, []);
    });
  });

  describe('without --milestone every archive is searched and none is preferred', () => {
    test('the active phase wins; a number two archives hold is refused, never the oldest or the newest', (t) => {
      const dir = project(t, [OLD, NEW]);
      const refused = find(dir, '01');
      assert.equal(refused.found, false);
      assert.deepEqual([...refused.ambiguous_matches].sort(), [OLD, NEW]);
      const withActive = project(t, [ARCHIVED, ACTIVE]);
      assert.equal(find(withActive, '01').directory, ACTIVE);
    });

    // Tokens past the phase were ignored before #6978 and still are: the answer is the bare lookup's.
    for (const [label, extra] of [['an unknown flag', ['--json']], ['a stray positional', ['extra']], ['an unknown flag with a value', ['--foo', 'bar']]]) {
      test(`${label} after the phase is still ignored`, (t) => {
        const dir = project(t, [OLD, NEW, ACTIVE]);
        assert.deepEqual(find(dir, '01', ...extra), find(dir, '01'));
      });
    }

    test('a flag-shaped phase is still looked up, and found nowhere', (t) => {
      const dir = project(t, [OLD, NEW]);
      const out = find(dir, '--foo');
      assert.equal(out.found, false);
      assert.equal(out.directory, null);
    });

    test("an older archive's ambiguity still answers ambiguous_matches, and every place is searched", (t) => {
      const dir = project(t, ['.planning/milestones/v1.0-phases/01-old', '.planning/milestones/v1.0-phases/01-dup', '.planning/milestones/v2.0-phases/02-other', '.planning/phases/03-x']);
      const out = find(dir, '01');
      assert.deepEqual([...out.ambiguous_matches].sort(), ['.planning/milestones/v1.0-phases/01-dup', '.planning/milestones/v1.0-phases/01-old']);
      assert.deepEqual(norm(out.searched_directories), ['.planning/phases', '.planning/milestones/v1.0-phases', '.planning/milestones/v2.0-phases']);
    });
  });

  describe('--milestone among other tokens', () => {
    test('the =-form names the milestone too', (t) => {
      const dir = project(t, [OLD, NEW]);
      assert.equal(find(dir, '01', '--milestone=v2.0').directory, NEW);
    });

    test('a stray positional or an unknown flag next to --milestone is ignored, as without it', (t) => {
      const dir = project(t, [OLD, NEW]);
      assert.equal(find(dir, '01', 'extra', '--milestone', '2.0', '--json').directory, NEW);
    });
  });

  // FIND_PHASE_MILESTONE_RE (src/phase.cts) admits at most 63 characters without a leading `v` and 64 with one.
  describe('the length bound: 63 characters without a leading v, 64 with one', () => {
    for (const [length, prefix] of [[62, ''], [63, ''], [63, 'v'], [64, 'v']]) {
      test(`a ${length}-character value${prefix ? ' with a leading v' : ''} is accepted and names its archive`, (t) => {
        const value = milestoneOfLength(length, prefix);
        assert.equal(value.length, length);
        const archive = `.planning/milestones/v${value.replace(/^v/, '')}-phases/01-edge`;
        const dir = project(t, [archive, NEW]);
        assert.equal(find(dir, '01', '--milestone', value).directory, archive);
      });
    }
  });

  describe('the registry declares the verb workstream scoped, and its answer is the workstream\'s', () => {
    test('CLI_SURFACE marks find-phase workstreamScoped', () => {
      assert.equal(CLI_SURFACE['find-phase'].workstreamScoped, true);
    });

    test('--ws resolves the workstream\'s phase, scoped to the workstream\'s current milestone', (t) => {
      const dir = project(t, ['.planning/phases/01-root', '.planning/workstreams/alpha/phases/01-ws']);
      fs.writeFileSync(path.join(dir, '.planning', 'workstreams', 'alpha', 'ROADMAP.md'), roadmap('v2.0'));
      assert.equal(find(dir, '01', '--ws', 'alpha', '--milestone', '2.0').directory, '.planning/workstreams/alpha/phases/01-ws');
      assert.equal(find(dir, '01', '--milestone', '2.0').directory, '.planning/phases/01-root');
    });
  });

  describe('an invalid --milestone is a usage error that searches nothing', () => {
    // The structured refusal on stderr (--json-errors), and nothing on stdout.
    function refused(t, args) {
      const dir = project(t, [OLD, NEW]);
      const before = fs.readdirSync(dir).sort();
      const r = runTools(['--json-errors', 'find-phase', ...args], dir);
      assert.notEqual(r.exitCode, 0, `${JSON.stringify(args)} must be refused`);
      assert.equal(r.stdout, '', `${JSON.stringify(args)} must answer nothing`);
      const body = JSON.parse(r.stderr.split('\n').filter((l) => l.startsWith('{')).pop());
      assert.equal(body.ok, false);
      assert.equal(body.reason, ERROR_REASON.USAGE);
      assert.equal(/\n\s+at /.test(r.stderr), false, 'no stack trace');
      assert.deepEqual(fs.readdirSync(dir).sort(), before, 'nothing written');
      return dir;
    }

    for (const [label, args] of [
      ['a missing value', ['01', '--milestone']],
      ['an empty value', ['01', '--milestone', '']],
      ['a whitespace-only value', ['01', '--milestone', '   ']],
      ['a value that looks like a flag', ['01', '--milestone', '--json']],
      ['an empty =-form', ['01', '--milestone=']],
      ['a malformed =-form', ['01', '--milestone==2.0']],
      ['two different milestones', ['01', '--milestone', '1.0', '--milestone', '2.0']],
      ['the same milestone twice', ['01', '--milestone', '2.0', '--milestone', '2.0']],
      ['an empty --milestone before a valid one', ['01', '--milestone', '', '--milestone', '2.0']],
      ['a bare --milestone before a valid one', ['01', '--milestone', '--milestone', '2.0']],
      ['a valid --milestone before a bare one', ['01', '--milestone', '2.0', '--milestone']],
      ['the space form and the =-form together', ['01', '--milestone', '2.0', '--milestone=2.0']],
      // With --milestone the phase must be a phase: the flag itself or another flag in its slot is no phase.
      ['--milestone with no phase', ['--milestone', 'v1.0']],
      ['--milestone= with no phase', ['--milestone=v1.0']],
      ['a flag-shaped phase', ['--foo', '--milestone', 'v1.0']],
      ['a version with no number', ['01', '--milestone', 'next']],
      ['a bare v', ['01', '--milestone', 'v']],
      ['a path traversal', ['01', '--milestone', '../v1.0']],
      ['a path separator', ['01', '--milestone', 'v1.0/../../x']],
      ['a backslash path', ['01', '--milestone', 'v1.0\\..\\x']],
      ['an archive directory name', ['01', '--milestone', 'v1.0-phases/01-old']],
      // argv cannot carry a NUL byte, so a control character stands for it.
      ['a control character', ['01', '--milestone', 'v1.0\u0007']],
      ['a Unicode digit', ['01', '--milestone', 'v١.٠']],
      ['a very long value', ['01', '--milestone', `1.${'0'.repeat(300)}`]],
      // One past the bound, in both forms (the accepted rows at the bound and below it are above).
      ['a 64-character value without a leading v', ['01', '--milestone', milestoneOfLength(64, '')]],
      ['a 65-character value with a leading v', ['01', '--milestone', milestoneOfLength(65, 'v')]],
      ['a 65-character =-form value with a leading v', ['01', `--milestone=${milestoneOfLength(65, 'v')}`]],
    ]) {
      test(`${label} is refused`, (t) => {
        refused(t, args);
      });
    }

    for (const hostile of ['1.0;touch pwned', '1.0 && touch pwned', '$(touch pwned)', '`touch pwned`', '1.0"\'']) {
      test(`shell metacharacters (${hostile}) are refused and never run`, (t) => {
        const dir = refused(t, ['01', '--milestone', hostile]);
        assert.equal(fs.existsSync(path.join(dir, 'pwned')), false);
      });
    }
  });
});
