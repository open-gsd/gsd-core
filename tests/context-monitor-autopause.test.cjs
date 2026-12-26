'use strict';

/**
 * #7029 (Phase 4 of #4846): with autopause on, the context monitor gives the session one signal, not two. WARNING says
 * to wrap up because the pause runs at the autopause threshold; CRITICAL says the pause is requested at the next stop.
 * With autopause off both messages are the ones the monitor always sent. `buildMessage` is the pure seam; the spawn rows
 * run the real script against a bridge file in a private temp directory.
 */

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { cleanup } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { runHook, assertSeamExit } = require('./helpers/process-seam.cjs');

const MONITOR = path.join(__dirname, '..', 'hooks', 'gsd-context-monitor.js');
const { buildMessage } = require(MONITOR);

const USAGE = 'Usage at 70%. Remaining: 30%. ';
const ON = (pct = 75) => ({ enabled: true, threshold_used_pct: pct });
const scratch = [];

function tmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-autopause-'));
  scratch.push(dir);
  return dir;
}

afterEach(() => {
  while (scratch.length > 0) cleanup(scratch.pop());
});

describe('buildMessage with autopause off is the message the monitor always sent', () => {
  const baseline = {
    'critical gsd': 'CONTEXT CRITICAL: ' + USAGE +
      'Context is nearly exhausted. Do NOT start new complex work or write handoff files — ' +
      'GSD state is already tracked in STATE.md. Inform the user so they can run ' +
      '/gsd:pause-work at the next natural stopping point.',
    'critical plain': 'CONTEXT CRITICAL: ' + USAGE +
      'Context is nearly exhausted. Inform the user that context is low and ask how they ' +
      'want to proceed. Do NOT autonomously save state or write handoff files unless the user asks.',
    'warning gsd': 'CONTEXT WARNING: ' + USAGE +
      'Context is getting limited. Avoid starting new complex work. If not between ' +
      'defined plan steps, inform the user so they can prepare to pause.',
    'warning plain': 'CONTEXT WARNING: ' + USAGE +
      'Be aware that context is getting limited. Avoid unnecessary exploration or ' +
      'starting new complex work.',
  };
  for (const [name, expected] of Object.entries(baseline)) {
    const [level, kind] = name.split(' ');
    for (const autopause of [null, undefined, { enabled: false, threshold_used_pct: 75 }]) {
      test(`M4 ${name} (${autopause === null ? 'null' : autopause === undefined ? 'undefined' : 'disabled'})`, () => {
        assert.equal(buildMessage({ level, isGsdActive: kind === 'gsd', usage: USAGE, autopause }), expected);
      });
    }
  }
});

describe('buildMessage with autopause on', () => {
  test('M1 WARNING names the autopause threshold and drops the prepare-to-pause line', () => {
    const msg = buildMessage({ level: 'warning', isGsdActive: true, usage: USAGE, autopause: ON(75) });
    assert.match(msg, /^CONTEXT WARNING: Usage at 70%\. Remaining: 30%\. /);
    assert.match(msg, /Autopause is on/);
    assert.match(msg, /75%/);
    assert.doesNotMatch(msg, /prepare to pause/);
  });

  test('M2 CRITICAL says the pause is requested at the next stop at or past the threshold, not that context is already there', () => {
    const msg = buildMessage({ level: 'critical', isGsdActive: true, usage: USAGE, autopause: ON(75) });
    assert.match(msg, /^CONTEXT CRITICAL: /);
    assert.match(msg, /Autopause is on/);
    assert.match(msg, /next stop/);
    assert.doesNotMatch(msg, /context is at or past/);
    assert.match(msg, /nearly exhausted/);
    assert.doesNotMatch(msg, /Inform the user so they can run/);
    assert.doesNotMatch(msg, /Do NOT start new complex work or write handoff files — GSD state/);
  });

  test('M3 outside a GSD project the signal is the same one, without the ask-the-user line', () => {
    const warning = buildMessage({ level: 'warning', isGsdActive: false, usage: USAGE, autopause: ON(75) });
    const critical = buildMessage({ level: 'critical', isGsdActive: false, usage: USAGE, autopause: ON(75) });
    assert.match(warning, /Autopause is on/);
    assert.match(critical, /Autopause is on/);
    assert.doesNotMatch(critical, /ask how they want to proceed/);
  });

  test('the CRITICAL message never tells the session to write the handoff itself', () => {
    const msg = buildMessage({ level: 'critical', isGsdActive: true, usage: USAGE, autopause: ON(75) });
    assert.match(msg, /Do not write the handoff yourself|do not write a handoff/i);
  });

  for (const pct of [1, 74, 75, 76, 100]) {
    test(`M5 the threshold ${pct} is named exactly`, () => {
      for (const level of ['warning', 'critical']) {
        const msg = buildMessage({ level, isGsdActive: true, usage: USAGE, autopause: ON(pct) });
        assert.ok(msg.includes(`${pct}%`), `${level}: ${msg}`);
      }
    });
  }
});

describe('the real script reads the autopause configuration', () => {
  function run({ autopause, remaining = 30, defaults = null, from = null, startDir = null }) {
    const cwd = tmp();
    const tmpdir = tmp();
    const home = tmp();
    fs.mkdirSync(path.join(cwd, '.planning'), { recursive: true });
    if (autopause !== null) fs.writeFileSync(path.join(cwd, '.planning', 'config.json'), JSON.stringify({ autopause }));
    if (defaults !== null) {
      fs.mkdirSync(path.join(home, '.gsd'), { recursive: true });
      fs.writeFileSync(path.join(home, '.gsd', 'defaults.json'), JSON.stringify({ autopause: defaults }));
    }
    const sid = 'sess-1';
    fs.writeFileSync(path.join(tmpdir, `claude-ctx-${sid}.json`), JSON.stringify({
      session_id: sid,
      used_pct: 100 - remaining,
      remaining_percentage: remaining,
      timestamp: Math.floor(Date.now() / 1000),
    }));
    const here = from === null ? cwd : from(cwd);
    const override = { TMPDIR: tmpdir, TEMP: tmpdir, TMP: tmpdir, GSD_HOME: home };
    if (startDir !== null) override.CLAUDE_PROJECT_DIR = startDir(cwd);
    const r = runHook(MONITOR, [], {
      cwd: here,
      input: JSON.stringify({ session_id: sid, cwd: here, hook_event_name: 'PostToolUse' }),
      env: isolatedEnv({ home, override }),
    });
    assertSeamExit(assert, r, 0);
    return r.stdout === '' ? null : JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  }

  test('M7 enabled in the project config: the message carries the autopause signal and the derived threshold', () => {
    const msg = run({ autopause: { enabled: true } });
    assert.match(msg, /Autopause is on/);
    assert.match(msg, /75%/);
  });

  test('M7b a configured threshold is the one named', () => {
    assert.match(run({ autopause: { enabled: true, threshold_used_pct: 60 } }), /60%/);
  });

  test('M8 disabled: no autopause text', () => {
    assert.doesNotMatch(run({ autopause: { enabled: false } }), /Autopause/);
  });

  test('M8b absent: no autopause text', () => {
    assert.doesNotMatch(run({ autopause: null }), /Autopause/);
  });

  test('M6 an invalid enabled value is treated as off', () => {
    assert.doesNotMatch(run({ autopause: { enabled: 'yes' } }), /Autopause/);
  });

  test('enabled in the user defaults reaches the message', () => {
    assert.match(run({ autopause: null, defaults: { enabled: true } }), /Autopause is on/);
  });

  // #7314: the event's cwd follows the session's `cd`; CLAUDE_PROJECT_DIR keeps naming the project.
  const sub = (project) => {
    const dir = path.join(project, 'src');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  for (const [place, from] of [['a subdirectory of the project', sub], ['another directory', () => tmp()]]) {
    test(`M9 from ${place} the project's autopause configuration reaches the message`, () => {
      const msg = run({ autopause: { enabled: true, threshold_used_pct: 60 }, from, startDir: (project) => project });
      assert.match(msg, /Autopause is on/);
      assert.match(msg, /60%/);
    });
  }

  test('M9b from another directory with no start directory there is no autopause text', () => {
    assert.doesNotMatch(run({ autopause: { enabled: true }, from: () => tmp() }), /Autopause/);
  });
});
