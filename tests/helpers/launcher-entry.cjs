'use strict';

/**
 * The entry file a user's call goes to (#7875, ADR-7874 D7): `gsd-exec.cjs` for a verb the CLI surface
 * registry gives to `gsd_exec`, `gsd-tools.cjs` for each other one. The runner helpers use it, so a test
 * of a verb of `gsd_exec` runs it through its launcher. The refusal itself is tested in
 * tests/launcher-refusal.process.test.cjs, which names each entry file.
 */

const path = require('node:path');

const BIN = path.join(__dirname, '..', '..', 'gsd-core', 'bin');
const TOOLS_PATH = path.join(BIN, 'gsd-tools.cjs');
const EXEC_PATH = path.join(BIN, 'gsd-exec.cjs');

/** The words of a call without its global flags and the `query` prefix. */
function verbWords(argv, globals) {
  const words = [];
  for (let i = 0; i < argv.length && words.length < 3; i += 1) {
    const token = String(argv[i]);
    if (token === '--') break;
    if (!token.startsWith('--')) words.push(token);
    else if (globals.valueFlags.includes(token.slice(2))) i += 1;
  }
  return words[0] === 'query' ? words.slice(1) : words;
}

function entryFor(argv) {
  const { CLI_SURFACE, GLOBAL_FLAGS } = require('../../gsd-core/bin/lib/cli-surface.cjs');
  let [command = '', sub = ''] = verbWords(argv, GLOBAL_FLAGS);
  const dot = command.indexOf('.');
  if (dot > 0) [command, sub] = [command.slice(0, dot), command.slice(dot + 1)];
  if (command === 'check') sub = sub.replace(/\./g, '-');
  const spec = [`${command}.${sub}`, command].find((key) => Object.hasOwn(CLI_SURFACE, key));
  // A verb that `gsd_run` always refuses, because it writes a hook or a settings file, goes through gsd_exec too.
  const surface = spec === undefined ? undefined : CLI_SURFACE[spec];
  const exec = surface?.launcher === 'gsd_exec' || surface?.writeTargets?.some((target) => target.kind === 'never');
  return exec ? EXEC_PATH : TOOLS_PATH;
}

/** The verb of `gsd_exec` that returns a promise, which a synchronous call must not start, else ''. */
function asyncExecCommand(argv) {
  const { GLOBAL_FLAGS } = require('../../gsd-core/bin/lib/cli-surface.cjs');
  const command = (verbWords(argv, GLOBAL_FLAGS)[0] || '').split('.')[0];
  return command === 'run-with-timeout' || command === 'capability' ? command : '';
}

module.exports = { asyncExecCommand, entryFor, TOOLS_PATH, EXEC_PATH };
