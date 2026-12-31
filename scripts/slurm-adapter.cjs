#!/usr/bin/env node
'use strict';

/**
 * The path of the SLURM adapter in a gsd-core checkout. The program is
 * gsd-core/bin/slurm-adapter.cjs, which each install copies (#7875). This file
 * has the same command line, output, exit codes and exports.
 */

const adapter = require('../gsd-core/bin/slurm-adapter.cjs');
const { runMain } = require('../gsd-core/bin/lib/cli-exit.cjs');

if (require.main === module) {
  runMain(adapter.main);
}

module.exports = adapter;
