#!/usr/bin/env node
'use strict';

/**
 * The entry file of the `gsd_exec` launcher (#7875, ADR-7874 D7): the verbs that run a command of
 * the caller, or that install executable code. It runs the same `main` as gsd-tools.cjs and states
 * the launcher as an argument of that call, so no flag and no variable can select it.
 */

const { runMain } = require('./lib/cli-exit.cjs');
const { main } = require('./gsd-tools.cjs');

// The command of its own process started with it (#7521).
const processStartedAt = Date.now() - process.uptime() * 1000;
runMain(() => main(processStartedAt, 'gsd_exec'));
