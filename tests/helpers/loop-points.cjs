'use strict';

const { LOOP_HOST_CONTRACT } = require('../../gsd-core/bin/lib/loop-host-contract.cjs');

/**
 * A new `byLoopPoint` map for a synthetic capability registry: one empty entry
 * for every loop point of the generated contract, in contract order. Each call
 * returns its own objects, so a test can change one without reaching another.
 */
function emptyByLoopPoint() {
  const byLoopPoint = {};
  for (const point of LOOP_HOST_CONTRACT.flatMap((host) => host.points)) {
    byLoopPoint[point] = { steps: [], contributions: [], gates: [] };
  }
  return byLoopPoint;
}

module.exports = { emptyByLoopPoint };
