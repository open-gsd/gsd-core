'use strict';

/**
 * quick-cell-versions.cjs — the quick hosts' cell version table (ADR-6178 D2, D5). Hand-authored; requires nothing,
 * so the capability validator and scripts/gen-loop-host-contract.cjs both read it with no build step and no cycle.
 *
 * Which cells exist is not decided here: it is the generated QUICK_HOST_CONTRACT (gsd-core/bin/lib/
 * loop-host-contract.cjs), read from the `gsd:quick-cell` markers at the quick call sites. This table holds only each
 * cell's first supported GSD version and its gating mode, and tests/quick-cell-versions.test.cjs fails when it names
 * a cell the contract lacks or the contract has a cell it does not name.
 *
 * A cell is a host and a shape: { host, point, kind, into (contributions only, else null), mode, since }. Additive
 * only: an increment adds its cells with the version that first ships them, and a released cell never changes its
 * `since`. That version is above the released one: the same test fails for a new cell that names a version already out.
 */

const QUICK_CELL_VERSIONS = Object.freeze([
  // Increment 1 (#6533): /gsd-quick plan:pre and execute:post.
  Object.freeze({ host: 'quick', point: 'plan:pre', kind: 'step', into: null, mode: 'always', since: '1.27.0' }),
  Object.freeze({ host: 'quick', point: 'plan:pre', kind: 'gate', into: null, mode: 'always', since: '1.27.0' }),
  Object.freeze({ host: 'quick', point: 'plan:pre', kind: 'contribution', into: 'planner', mode: 'always', since: '1.27.0' }),
  Object.freeze({ host: 'quick', point: 'execute:post', kind: 'step', into: null, mode: 'always', since: '1.27.0' }),
  Object.freeze({ host: 'quick', point: 'execute:post', kind: 'gate', into: null, mode: 'always', since: '1.27.0' }),
  // Increment 2 (#6534): /gsd-quick discuss:* with --discuss and verify:* with --validate.
  Object.freeze({ host: 'quick', point: 'discuss:pre', kind: 'step', into: null, mode: 'discuss', since: '1.27.0' }),
  Object.freeze({ host: 'quick', point: 'discuss:pre', kind: 'gate', into: null, mode: 'discuss', since: '1.27.0' }),
  Object.freeze({ host: 'quick', point: 'discuss:pre', kind: 'contribution', into: 'orchestrator', mode: 'discuss', since: '1.27.0' }),
  Object.freeze({ host: 'quick', point: 'discuss:post', kind: 'step', into: null, mode: 'discuss', since: '1.27.0' }),
  Object.freeze({ host: 'quick', point: 'discuss:post', kind: 'gate', into: null, mode: 'discuss', since: '1.27.0' }),
  Object.freeze({ host: 'quick', point: 'verify:pre', kind: 'step', into: null, mode: 'validate', since: '1.27.0' }),
  Object.freeze({ host: 'quick', point: 'verify:pre', kind: 'gate', into: null, mode: 'validate', since: '1.27.0' }),
  Object.freeze({ host: 'quick', point: 'verify:pre', kind: 'contribution', into: 'orchestrator', mode: 'validate', since: '1.27.0' }),
  Object.freeze({ host: 'quick', point: 'verify:post', kind: 'step', into: null, mode: 'validate', since: '1.27.0' }),
  Object.freeze({ host: 'quick', point: 'verify:post', kind: 'gate', into: null, mode: 'validate', since: '1.27.0' }),
]);

module.exports = { QUICK_CELL_VERSIONS };
