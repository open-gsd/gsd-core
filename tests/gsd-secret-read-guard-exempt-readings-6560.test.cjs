'use strict';

// #6560: the guard kept the first reading's "this line is read-only" verdict for a `secret_read_exempt`
// path across the heredoc readings, so `cat P <<${x #}; mv /tmp/a P; cat P` was allowed: bash reads the
// tag as one word and runs the `mv`, the plain (dash-style) reading takes `#}…` as a comment and never
// sees it. Each reading now judges the line under its own tokenization.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const fc = require('fast-check');
const { runHook } = require('./helpers/process-seam.cjs');
const { QUICK_SPAWN_TIMEOUT_MS, GIT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { createTempGitProject, cleanup } = require('./helpers.cjs');

const HOOK_PATH = path.join(__dirname, '..', 'hooks', 'gsd-secret-read-guard.js');

function git(cwd, args) {
  const r = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
}

/** A temp repo with a committed `.env` listed as exempt; returns { root, exempt, run(command) -> 'ALLOW' | 'DENY' }. */
function exemptProject(t) {
  const root = fs.realpathSync(createTempGitProject('gsd-6560-'));
  t.after(() => cleanup(root));
  fs.writeFileSync(path.join(root, '.env'), 'X=1\n');
  fs.mkdirSync(path.join(root, '.planning'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify({ hooks: { secret_read_exempt: ['.env'] } }));
  git(root, ['add', '-f', '-A']);
  git(root, ['commit', '-m', 'exempt env']);
  // Single-quoted: on Windows an absolute path holds backslashes, which an unquoted shell word reads as escapes, so the
  // guard would see no `.env` basename (the convention of the #4432 exemption tests).
  const exempt = `'${path.join(root, '.env')}'`;
  const env = { ...process.env };
  delete env.GSD_SECRET_READ_GUARD_ON_CRASH;
  const run = (command) => {
    const r = runHook(HOOK_PATH, [], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: root }),
      env,
      timeoutMs: QUICK_SPAWN_TIMEOUT_MS,
      cwd: root,
    });
    return r.exitCode === 2 ? 'DENY' : 'ALLOW';
  };
  return { root, exempt, run };
}

describe('#6560 an exempt path is not read-only once any heredoc reading sees a mutating command', () => {
  test('controls: a plain exempt read is allowed; a line with a mutator and no heredoc tag is denied; an unlisted secret is denied', (t) => {
    const { root, exempt, run } = exemptProject(t);
    assert.equal(run(`cat ${exempt}`), 'ALLOW');
    assert.equal(run(`cat ${exempt}; mv /tmp/a /tmp/b; cat ${exempt}`), 'DENY');
    assert.equal(run(`cat '${path.join(root, '.env.local')}'`), 'DENY');
  });

  test('a brace-tag heredoc then a move elsewhere is denied', (t) => {
    const { exempt, run } = exemptProject(t);
    assert.equal(run(`cat ${exempt} <<\${x #}; mv /tmp/a /tmp/b; cat ${exempt}`), 'DENY');
  });

  test('a brace-tag heredoc then a move onto the exempt path is denied', (t) => {
    const { exempt, run } = exemptProject(t);
    assert.equal(run(`cat ${exempt} <<\${x #}; mv /tmp/a ${exempt}; cat ${exempt}`), 'DENY');
  });

  test('a brace-tag heredoc then a copy onto the exempt path is denied', (t) => {
    const { exempt, run } = exemptProject(t);
    assert.equal(run(`cat ${exempt} <<\${x #}; cp /tmp/k ${exempt}; cat ${exempt}`), 'DENY');
  });

  test('the spaced and tagged variants are denied', (t) => {
    const { exempt, run } = exemptProject(t);
    assert.equal(run(`cat ${exempt} <<\${ #};mv /tmp/a ${exempt}; cat ${exempt}`), 'DENY');
    assert.equal(run(`cat ${exempt} <<E\${x #};mv /tmp/a ${exempt}; cat ${exempt}`), 'DENY');
  });

  test('property: any mutator after the brace-tag heredoc denies; extra plain exempt reads alone stay allowed', (t) => {
    const { exempt, run } = exemptProject(t);
    fc.assert(
      fc.property(
        fc.constantFrom('mv /tmp/a', 'cp /tmp/k', 'rm -f', 'ln -sf /tmp/k', 'tee'),
        fc.integer({ min: 1, max: 3 }),
        (mutator, reads) => {
          const tail = Array.from({ length: reads }, () => `cat ${exempt}`).join('; ');
          assert.equal(run(`cat ${exempt} <<\${x #}; ${mutator} ${exempt}; ${tail}`), 'DENY');
          assert.equal(run(tail), 'ALLOW');
        },
      ),
      { seed: 6560, numRuns: 8 },
    );
  });
});
