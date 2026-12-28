'use strict';

/**
 * Tracker-held task fixtures for the verify-command reader tests (#7291).
 *
 * The resolver is the real `createTrackerResolver` over the real `resolveTaskContent`; only the
 * capability loader, the subprocess boundary (`execFn`) and the clock are injected, so every
 * failure class is the production one and nothing spawns or waits.
 */

const m = require('../../gsd-core/bin/lib/task-content-resolution.cjs');
const { resolveProjectContext } = require('../../gsd-core/bin/lib/project-context.cjs');
const { TASK_RESOLVER_INVOKE_TIMEOUT_MS } = require('./timeouts.cjs');

/** A command whose `cd` target does not exist: `broken` for the path probe, blocker for the direction probe. */
const BROKEN = 'cd no/such/dir && node -e 1';

function capability(id, trackerPrefix = 'stub') {
  return {
    id,
    taskContentResolver: {
      trackerPrefix,
      invoke: { binary: 'stub-tracker', args: ['{{id}}'], timeoutMs: TASK_RESOLVER_INVOKE_TIMEOUT_MS },
    },
  };
}

/** A resolver answer carrying `verify`; `description` must be non-empty or the answer reads as `empty`. */
function answer(verify) {
  return { status: 0, stdout: JSON.stringify({ description: 'do the tracked thing', verify }), stderr: '' };
}

/** The exec results of the failure classes of `resolveTaskContent`. */
const FAILURES = {
  nonZeroExit: () => ({ status: 3, stdout: '', stderr: 'tracker unreachable' }),
  timeout: () => {
    const error = new Error('spawnSync stub-tracker ETIMEDOUT');
    error.code = 'ETIMEDOUT';
    return { status: null, stdout: '', stderr: '', error };
  },
  malformed: () => ({ status: 0, stdout: 'not json', stderr: '' }),
};

/**
 * @param {string} root project root
 * @param {Record<string, object|Function>} answers exec result per id (the part after `stub:`)
 * @returns {{tracker: object, calls: Array<{id: string, timeout: number}>, loads: () => number}}
 */
function stubTracker(root, answers = {}, { capabilities, loadCapabilities, now } = {}) {
  const calls = [];
  let loads = 0;
  const execFn = (binary, args, opts) => {
    const id = args[0];
    calls.push({ id, timeout: opts.timeout });
    const result = answers[id];
    if (result === undefined) throw new Error(`unplanned resolver call for ${id}`);
    return typeof result === 'function' ? result() : result;
  };
  const tracker = m.createTrackerResolver(resolveProjectContext(root), {
    loadCapabilities: (ctx) => {
      loads += 1;
      return loadCapabilities ? loadCapabilities(ctx) : (capabilities ?? [capability('stub-a')]);
    },
    resolveTaskContentFn: (input) => m.resolveTaskContent({ ...input, execFn }),
    ...(now ? { now } : {}),
  });
  return { tracker, calls, loads: () => loads };
}

/** A `<task>` held by a tracker; `inline` is the stale command still written in the plan. */
function trackerTask(trackerId, { inline, name = 'tracked', type = 'auto' } = {}) {
  return [
    `<task type="${type}" tracker-id="${trackerId}">`,
    `  <name>${name}</name>`,
    ...(inline === undefined ? [] : [`  <verify><automated>${inline}</automated></verify>`]),
    '</task>',
  ].join('\n');
}

/** An ordinary inline `<task>`. */
function inlineTask(command, name = 'inline') {
  return `<task type="auto">\n  <name>${name}</name>\n  <verify><automated>${command}</automated></verify>\n</task>`;
}

module.exports = {
  BROKEN,
  FAILURES,
  answer,
  capability,
  inlineTask,
  stubTracker,
  trackerTask,
};
