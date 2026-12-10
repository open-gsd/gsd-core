'use strict';

const fs = require('fs');
const path = require('path');

// The floor is the process seam's own hang backstop, read from the seam rather
// than copied here, so the rule and the seam cannot drift apart.
const { DEFAULT_TIMEOUT_MS: BACKSTOP_FLOOR_MS } = require('../tests/helpers/process-seam.cjs');
const TIMEOUT_CONSTANTS = require('../tests/helpers/timeouts.cjs');

const BASELINE_PATH = path.join(__dirname, 'spawn-timeout-below-backstop.baseline.json');

// `require('./helpers/timeouts.cjs')` / `require('../helpers/timeouts')` from any depth.
const TIMEOUTS_MODULE_RE = /^(?:\.{1,2}\/)+helpers\/timeouts(?:\.cjs)?$/;

const TIMEOUT_KEYS = new Set(['timeout', 'timeoutMs']);

/** Recursion depth cap for value resolution — guards a pathological identifier cycle. */
const MAX_EVAL_DEPTH = 20;

let cachedBaseline = null;
function loadBaselineFile() {
  if (cachedBaseline === null) {
    try {
      cachedBaseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
    } catch {
      cachedBaseline = {};
    }
  }
  return cachedBaseline;
}

/**
 * spawn-timeout-below-backstop (#7148): flag a test `timeout`/`timeoutMs` whose value resolves
 * to a number > 0 and below the process seam's hang backstop (DEFAULT_TIMEOUT_MS in
 * tests/helpers/process-seam.cjs). A tight wall clock kills a healthy child on a slow runner;
 * completion decides, the seam backstop is the only bound. Omit `timeoutMs` on a seam call.
 * Resolved: numeric literals, unary +/-, `* + - /`, same-file `const` identifiers, bindings
 * destructured from require('./helpers/timeouts.cjs') (read from the real module), and
 * `<binding>.NAME` on a whole-module require of it. Anything else is not reported.
 * Ratchet: eslint-rules/spawn-timeout-below-backstop.baseline.json maps a test path to its
 * sub-floor site count. Not in the baseline, or over it: every site is reported. At or under
 * it: silent (a stale entry never breaks the queue; scripts/gen-spawn-timeout-baseline.cjs
 * --write lowers it). No eslint-disable escape. The `baseline` option replaces the file.
 * @type {import('eslint').Rule.RuleModule}
 */
const rule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow a test timeout/timeoutMs below the process seam hang backstop; completion decides, the backstop is the only bound',
      category: 'Reliability',
    },
    schema: [
      {
        type: 'object',
        properties: {
          baseline: { type: 'object', additionalProperties: { type: 'integer', minimum: 0 } },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      belowBackstop:
        '`{{key}}: {{value}}` is below the {{floor}}ms process-seam hang backstop{{context}}. ' +
        'A tight wall-clock bound kills a healthy child on a slow or loaded runner and hides ' +
        'the kill behind empty stdout (#7148: a ~60ms hook spawn ran 8240ms under an 8000ms ' +
        'bound on Windows and surfaced as a JSON parse error). Completion should decide ' +
        '(stdin closed, the child exits); the only bound is the seam backstop. Omit ' +
        '`timeoutMs` on a runNode/runHook/runGit call to take it, and fail on a result whose ' +
        'outcome is not exited using formatSeamResult.',
    },
  },

  create(context) {
    const filename = context.filename || context.getFilename();
    const cwd = context.cwd || (context.getCwd ? context.getCwd() : process.cwd());
    const rel = path.relative(cwd, filename).split(path.sep).join('/');
    if (!rel.startsWith('tests/')) return {};

    const options = context.options[0] || {};
    const baseline = options.baseline || loadBaselineFile();
    const sourceCode = context.sourceCode || context.getSourceCode();

    /** @type {Array<{node: object, key: string, value: number}>} */
    const sites = [];

    function stringValue(node) {
      return node && node.type === 'Literal' && typeof node.value === 'string' ? node.value : null;
    }

    function keyName(prop) {
      if (prop.computed) return null;
      return prop.key.type === 'Identifier' ? prop.key.name : stringValue(prop.key);
    }

    function isTimeoutsRequire(node) {
      return Boolean(
        node &&
          node.type === 'CallExpression' &&
          node.callee.type === 'Identifier' &&
          node.callee.name === 'require' &&
          node.arguments.length === 1 &&
          TIMEOUTS_MODULE_RE.test(stringValue(node.arguments[0]) || '')
      );
    }

    /** The in-scope variable `name` as seen from `node`, or null. */
    function findVariable(node, name) {
      let scope = sourceCode.getScope(node);
      while (scope) {
        const variable = scope.set.get(name);
        if (variable) return variable;
        scope = scope.upper;
      }
      return null;
    }

    /** The VariableDeclarator of a single-definition `const` variable, or null. */
    function constDeclarator(variable) {
      if (!variable || variable.defs.length !== 1) return null;
      const def = variable.defs[0];
      if (def.type !== 'Variable' || !def.parent || def.parent.kind !== 'const') return null;
      return def.node.init ? def.node : null;
    }

    /** The helpers/timeouts.cjs export a destructured binding stands for, as a number, or undefined. */
    function destructuredTimeoutsValue(declarator, name) {
      if (declarator.id.type !== 'ObjectPattern' || !isTimeoutsRequire(declarator.init)) return undefined;
      for (const prop of declarator.id.properties) {
        if (prop.type !== 'Property') continue;
        const key = keyName(prop);
        if (key === null) continue;
        const target = prop.value.type === 'AssignmentPattern' ? prop.value.left : prop.value;
        if (target.type === 'Identifier' && target.name === name) {
          const value = TIMEOUT_CONSTANTS[key];
          return typeof value === 'number' ? value : undefined;
        }
      }
      return undefined;
    }

    function evalNumeric(node, depth = 0) {
      if (depth > MAX_EVAL_DEPTH) return undefined;
      switch (node.type) {
        case 'Literal':
          return typeof node.value === 'number' ? node.value : undefined;
        case 'UnaryExpression': {
          if (node.operator !== '-' && node.operator !== '+') return undefined;
          const arg = evalNumeric(node.argument, depth + 1);
          if (arg === undefined) return undefined;
          return node.operator === '-' ? -arg : arg;
        }
        case 'BinaryExpression': {
          const left = evalNumeric(node.left, depth + 1);
          const right = evalNumeric(node.right, depth + 1);
          if (left === undefined || right === undefined) return undefined;
          switch (node.operator) {
            case '*': return left * right;
            case '+': return left + right;
            case '-': return left - right;
            case '/': return left / right;
            default: return undefined;
          }
        }
        case 'Identifier': {
          const declarator = constDeclarator(findVariable(node, node.name));
          if (!declarator) return undefined;
          if (declarator.id.type === 'Identifier') return evalNumeric(declarator.init, depth + 1);
          return destructuredTimeoutsValue(declarator, node.name);
        }
        case 'MemberExpression': {
          if (node.object.type !== 'Identifier') return undefined;
          const name = node.computed ? stringValue(node.property) : (node.property.type === 'Identifier' ? node.property.name : null);
          if (name === null) return undefined;
          const declarator = constDeclarator(findVariable(node, node.object.name));
          if (!declarator || declarator.id.type !== 'Identifier' || !isTimeoutsRequire(declarator.init)) {
            return undefined;
          }
          const value = TIMEOUT_CONSTANTS[name];
          return typeof value === 'number' ? value : undefined;
        }
        default:
          return undefined;
      }
    }

    return {
      Property(node) {
        if (!node.parent || node.parent.type !== 'ObjectExpression') return;
        const key = keyName(node);
        if (key === null || !TIMEOUT_KEYS.has(key)) return;
        const value = evalNumeric(node.value);
        if (value === undefined || !Number.isFinite(value)) return;
        if (value > 0 && value < BACKSTOP_FLOOR_MS) sites.push({ node, key, value });
      },

      'Program:exit'() {
        const count = sites.length;
        const allowed = Object.prototype.hasOwnProperty.call(baseline, rel) ? baseline[rel] : undefined;

        if (allowed === undefined || count > allowed) {
          const reportContext = allowed === undefined
            ? ` (${rel} is not in the baseline)`
            : ` (${rel} has ${count} such sites, over its baseline of ${allowed})`;
          for (const site of sites) {
            context.report({
              node: site.node,
              messageId: 'belowBackstop',
              data: {
                key: site.key,
                value: String(site.value),
                floor: String(BACKSTOP_FLOOR_MS),
                context: reportContext,
              },
            });
          }
        }
      },
    };
  },
};

// The floor the rule enforces, exposed so a parity test can pin it to the seam's DEFAULT_TIMEOUT_MS.
rule.floorMs = BACKSTOP_FLOOR_MS;

module.exports = rule;
