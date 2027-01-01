'use strict';

/**
 * Extract a documented bash capture from a workflow/reference/agent .md file and run it (#5170).
 *
 * The workflows tell an agent to run a shell block; whether that block survives an exit status the CLI
 * now reports (1 = negative verdict, 66 = empty scope, 69 = could not look) is a property of the
 * block's TEXT. These helpers pull the block's lines out by their first words (so a reflow of the
 * prose around it does not break the test) and run them under bash with a stub `gsd_run` that returns
 * a chosen stdout and status, optionally under `set -e`, which is how an agent shell may run them.
 */

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { splitLines } = require('../../gsd-core/bin/lib/text-lines.cjs');
const { runHook, requireExited } = require('./process-seam.cjs');

const REPO_ROOT = path.join(__dirname, '..', '..');

/**
 * The lines of `relFile` (repo-relative) from the one whose trimmed text starts with `from` through
 * the first later one starting with `through`. Both markers must exist.
 */
function span(relFile, from, through) {
  const lines = splitLines(fs.readFileSync(path.join(REPO_ROOT, relFile), 'utf8'));
  const start = lines.findIndex((l) => l.trim().startsWith(from));
  assert.notEqual(start, -1, `${relFile} must carry a line starting with ${from}`);
  const end = lines.findIndex((l, i) => i >= start && l.trim().startsWith(through));
  assert.notEqual(end, -1, `${relFile} must carry a line starting with ${through} after ${from}`);
  return lines.slice(start, end + 1);
}

/**
 * Run `lines` under bash with `gsd_run` and `gsd_exec` stubbed to print `stdout` and return `rc`. `setE` runs them
 * under `set -e`; `preamble` lines (variable seeds) run first; `probe` runs last (read variables).
 * `timeoutMs` bounds the bash run (the seam's backstop when omitted); a block that fans out to several CLI and
 * jq spawns passes a larger one.
 * `env` is the environment the run starts from (a test that runs the real CLI passes `isolatedEnv(...)`).
 */
function runBash(lines, { stdout, rc }, { setE = true, preamble = [], probe = '', timeoutMs, env = process.env } = {}) {
  // A real `jq` on PATH is used as is. Where there is none (the Tester Image has no jq, and a block that
  // calls it dies with exit 127 before the logic under test runs) `jq` is the subset stub, which knows ONLY
  // the filters the gate handler's blocks use (tests/helpers/jq-subset-stub.cjs). Shadowing a real jq with
  // the stub would break every other documented block that uses a different filter (CI's ubuntu runner has
  // jq; verify-work's `jq -r '.passed // false'` then read PASSED=false).
  const script = [
    ...(setE ? ['set -e'] : []),
    'gsd_run() { printf %s "$STUB_OUT"; return "$STUB_RC"; }',
    'gsd_exec() { printf %s "$STUB_OUT"; return "$STUB_RC"; }',
    'command -v jq >/dev/null 2>&1 || jq() { "$STUB_NODE" "$STUB_JQ" "$@"; }',
    ...preamble,
    ...lines,
    probe,
    '',
  ].join('\n');
  // Spawned through the process seam (#7179): the caller's `timeoutMs`, else the seam's default backstop
  // (DEFAULT_TIMEOUT_MS in tests/helpers/process-seam.cjs, which epic #7174 removes), applies, and a child that did not run
  // to completion (killed by a signal, timed out, never started) throws naming its outcome instead of
  // returning a null status a caller would read as a pass.
  const r = requireExited(
    runHook('-c', [script], {
      interpreter: 'bash',
      timeoutMs,
      env: {
        ...env,
        STUB_OUT: stdout,
        STUB_RC: String(rc),
        STUB_NODE: process.execPath,
        STUB_JQ: path.join(__dirname, 'jq-subset-stub.cjs'),
      },
    }),
    'doc-bash-span runBash',
  );
  return { status: r.exitCode, stdout: r.stdout, stderr: r.stderr };
}

module.exports = { span, runBash };
