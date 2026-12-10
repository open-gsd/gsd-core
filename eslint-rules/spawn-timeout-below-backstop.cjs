'use strict';

const fs = require('fs');
const path = require('path');

// The floor is the process seam's own hang backstop, read from the seam rather
// than copied here, so the rule and the seam cannot drift apart.
const { DEFAULT_TIMEOUT_MS: BACKSTOP_FLOOR_MS } = require('../tests/helpers/process-seam.cjs');
const TIMEOUT_CONSTANTS = require('../tests/helpers/timeouts.cjs');

const REPO_ROOT = path.resolve(__dirname, '..');
const BASELINE_PATH = path.join(__dirname, 'spawn-timeout-below-backstop.baseline.json');

// `require('./helpers/timeouts.cjs')` / `require('../helpers/timeouts')` from any depth.
const TIMEOUTS_MODULE_RE = /^(?:\.{1,2}\/)+helpers\/timeouts(?:\.cjs)?$/;
const SEAM_MODULE_RE = /(?:^|\/)process-seam(?:\.cjs)?$/;
const CHILD_PROCESS_SOURCES = new Set(['child_process', 'node:child_process']);
const CHILD_PROCESS_FNS = new Set(['spawnSync', 'execFileSync', 'execSync', 'spawn', 'execFile', 'exec']);
const SEAM_FNS = new Set(['runNode', 'runGit', 'runHook', 'spawnSeam']);
// Any other callee that reads as a spawn site: spawn*, exec*, run*, or a git wrapper.
const SPAWN_NAME_RE = /^(?:spawn|exec|run)|git/i;
// node:test APIs and polling helpers take a `timeout` that is not a child's bound.
const NOT_A_SPAWN_RE = /^(?:test|it|describe|suite|before|after|beforeEach|afterEach|waitFor\w*|poll\w*)$/;

const TIMEOUT_KEYS = new Set(['timeout', 'timeoutMs']);

/** Recursion depth cap for value resolution — guards a pathological identifier cycle. */
const MAX_EVAL_DEPTH = 20;

// Parsed baselines by path, reloaded when the file's mtime changes (a long-lived ESLint
// process sees a regenerated baseline).
const baselineCache = new Map();
function loadBaselineFile(file) {
  let mtimeMs = null;
  try { mtimeMs = fs.statSync(file).mtimeMs; } catch { /* absent: empty baseline */ }
  const cached = baselineCache.get(file);
  if (cached && cached.mtimeMs === mtimeMs) return cached.data;
  let data = {};
  if (mtimeMs !== null) {
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { data = {}; }
  }
  baselineCache.set(file, { mtimeMs, data });
  return data;
}

/**
 * spawn-timeout-below-backstop (#7148): flag a `timeout`/`timeoutMs` in the options object
 * passed DIRECTLY to a spawn call under tests/ whose value is > 0 and below the process seam's
 * hang backstop (DEFAULT_TIMEOUT_MS in tests/helpers/process-seam.cjs). Spawn calls: child_process
 * functions and process-seam exports (aliases included) and any callee named spawn*, exec*, run*
 * or *git*. node:test options, polling helpers and nested fixture data are never reported.
 * Values resolved: literals, unary +/-, `* + - /`, same-file `const`, names destructured from
 * require('./helpers/timeouts.cjs') and `<binding>.NAME` on a whole-module require of it.
 * Ratchet: the baseline JSON maps a test path to its site count. A file may not exceed its entry
 * (not in it, or over it: every site is reported); headroom left by removed sites stays usable
 * until scripts/gen-spawn-timeout-baseline.cjs --write lowers the entry (the comment-ratchet
 * precedent, eslint-rules/lib/comment-ratchet.cjs). #7152 drives entries to zero.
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
          baselinePath: { type: 'string' },
          root: { type: 'string' },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      belowBackstop:
        '`{{key}}: {{value}}` is below the {{floor}}ms process-seam hang backstop{{context}}. ' +
        'A tight wall-clock bound on a spawn kills a healthy child on a slow or loaded runner ' +
        'and hides the kill behind empty stdout (#7148: a ~60ms hook spawn ran 8240ms under an ' +
        '8000ms bound on Windows and surfaced as a JSON parse error). Let completion decide ' +
        '(stdin closed, the child exits) with the seam backstop as the only bound: on a ' +
        'process-seam call omit `timeoutMs`; on a raw child_process call or a wrapper, route ' +
        'it through the seam or give it at least the backstop. Fail on a result whose outcome ' +
        'is not exited (requireExited in tests/helpers/process-seam.cjs).',
    },
  },

  create(context) {
    const options = context.options[0] || {};
    const root = options.root ? path.resolve(options.root) : REPO_ROOT;
    const filename = context.filename || context.getFilename();
    // From the repo root, never the process cwd: another cwd must not switch the rule off.
    const rel = path.relative(root, path.resolve(filename)).split(path.sep).join('/');
    if (!rel.startsWith('tests/')) return {};

    const baseline = options.baseline || loadBaselineFile(options.baselinePath || BASELINE_PATH);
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

    /** Local names bound to a child_process function or a process-seam export. */
    const spawnAliases = new Set();

    function requireSource(node) {
      return node && node.type === 'CallExpression' && node.callee.type === 'Identifier' &&
        node.callee.name === 'require' && node.arguments.length === 1
        ? stringValue(node.arguments[0])
        : null;
    }

    function calleeName(callee) {
      if (callee.type === 'Identifier') return callee.name;
      if (callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier') {
        return callee.property.name;
      }
      return null;
    }

    /** True when `call` is a spawn site: its options object is where a child's bound lives. */
    function isSpawnCall(call) {
      const name = calleeName(call.callee);
      if (name === null || NOT_A_SPAWN_RE.test(name)) return false;
      if (call.callee.type === 'Identifier' && spawnAliases.has(name)) return true;
      return CHILD_PROCESS_FNS.has(name) || SEAM_FNS.has(name) || SPAWN_NAME_RE.test(name);
    }

    return {
      VariableDeclarator(node) {
        if (node.id.type !== 'ObjectPattern') return;
        const source = requireSource(node.init);
        if (source === null) return;
        const fns = CHILD_PROCESS_SOURCES.has(source) ? CHILD_PROCESS_FNS : SEAM_MODULE_RE.test(source) ? SEAM_FNS : null;
        if (fns === null) return;
        for (const prop of node.id.properties) {
          if (prop.type !== 'Property' || prop.computed) continue;
          const key = keyName(prop);
          const target = prop.value.type === 'AssignmentPattern' ? prop.value.left : prop.value;
          if (key !== null && fns.has(key) && target.type === 'Identifier') spawnAliases.add(target.name);
        }
      },

      Property(node) {
        const literal = node.parent;
        if (!literal || literal.type !== 'ObjectExpression') return;
        const call = literal.parent;
        if (!call || call.type !== 'CallExpression' || !call.arguments.includes(literal)) return;
        if (!isSpawnCall(call)) return;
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
