'use strict';

/**
 * The parse and the walk that the readers of `require` calls share
 * (`copy-script-fixture.cjs` and `runtime-load-targets.cjs`).
 */

const espree = require('espree');

/**
 * Parse attempts tried in order by `parseModule`. `globalReturn: true` is
 * required on the `script` attempt because Node wraps every CommonJS module
 * body in an implicit function, which makes a top-level `return` legal there
 * even though it is not legal in a bare ECMAScript Program — `espree` without
 * the flag rejects it with "'return' outside of function". A real shipped
 * script relies on exactly this (`scripts/check-coverage-gate.cjs` has a
 * top-level `return`), so dropping the flag silently breaks the #2858
 * packaging guard that scans it. Do not remove this without re-verifying
 * every shipped `scripts/**`, `bin/**`, and `gsd-core/bin/**` .cjs/.js file
 * still parses.
 */
const PARSE_ATTEMPTS = [
  { ecmaVersion: 'latest', sourceType: 'script', ecmaFeatures: { globalReturn: true } },
  { ecmaVersion: 'latest', sourceType: 'module' },
];

/** The syntax tree of a CJS or ESM source, with positions, or null when it does not parse. */
function parseModule(source) {
  for (const options of PARSE_ATTEMPTS) {
    try {
      return espree.parse(source, { ...options, loc: true, range: true });
    } catch {
      /* try next */
    }
  }
  return null;
}

/** Visits each node before its children, with its parent node and the parent's field that holds it. */
function walk(tree, visit, parent = null, field = null) {
  if (tree === null || typeof tree !== 'object') return;
  if (Array.isArray(tree)) {
    for (const node of tree) walk(node, visit, parent, field);
    return;
  }
  const isNode = typeof tree.type === 'string';
  if (isNode) visit(tree, parent, field);
  for (const key of Object.keys(tree)) walk(tree[key], visit, isNode ? tree : parent, isNode ? key : field);
}

module.exports = { parseModule, walk };
