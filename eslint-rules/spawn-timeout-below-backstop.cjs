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
const CHILD_PROCESS_FNS = new Set(['spawnSync', 'execFileSync', 'execSync', 'spawn', 'execFile', 'exec', 'fork']);
const SEAM_FNS = new Set(['runNode', 'runGit', 'runHook']);
// Helper exports (by module basename) that forward a caller's timeout/timeoutMs into a spawn.
// tests/spawn-timeout-below-backstop.test.cjs checks every name is exported by its helper.
const SPAWN_WRAPPERS = Object.freeze({
  'git-fixture': ['gitOrThrow'],
  'cli-negative': ['runCli'],
  helpers: ['runNpm'],
  'compact-content-split': ['readBoundaryMoveTrailers'],
  'emitted-runtime': ['readAckTrailers'],
  'opencode-real': ['realRun'],
});
// A function with one of these names takes a poll deadline, not a child's bound.
const POLL_HELPER_RE = /^(?:waitFor|poll)\w*$/;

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
 * spawn-timeout-below-backstop (#7148): flag a `timeout`/`timeoutMs` below the process seam's hang
 * backstop (DEFAULT_TIMEOUT_MS in tests/helpers/process-seam.cjs) in tests/. Reported: a property
 * of an object literal passed directly to a spawn call, and a sub-floor default on a binding named
 * timeout/timeoutMs (`{ timeoutMs = 8000 }`, `opts.timeoutMs ?? 15000`). A spawn call resolves to a
 * child_process function, a process-seam export, or a SPAWN_WRAPPERS helper export, by require or
 * destructure (aliases, member access and util.promisify included); a name alone never counts.
 * Values: literals, unary +/-, `* + - /`, same-file `const`, and helpers/timeouts.cjs bindings.
 * Evidence: Tests run 48613816260, job 149393349514: a hook spawn ran 8240 ms against an 8000 ms
 * timeout, was killed, and the kill surfaced as a JSON parse error; sibling hook spawns ran 60-95 ms.
 * Ratchet: the baseline JSON maps a test path to its site count. A file may not exceed its entry;
 * headroom left by removed sites stays usable until scripts/gen-spawn-timeout-baseline.cjs --write
 * lowers it (eslint-rules/lib/comment-ratchet.cjs precedent). #7152 drives entries to zero.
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
        'A tight wall-clock bound on a spawn kills a child that is only slow and hides the ' +
        'kill behind empty stdout (#7148: a hook spawn ran 8240ms against an 8000ms timeout, ' +
        'was killed, and surfaced as a JSON parse error; Tests run 48613816260, job ' +
        '149393349514). Let completion decide (stdin closed, the child exits) with the seam ' +
        'backstop as the only bound: on a process-seam call omit `timeoutMs`; on a raw ' +
        'child_process call or a wrapper, route it through the seam or give it at least the ' +
        'backstop. Fail on a result whose outcome is not exited (requireExited in ' +
        'tests/helpers/process-seam.cjs).',
    },
  },

  create(context) {
    const options = context.options[0] || {};
    const root = options.root ? path.resolve(options.root) : REPO_ROOT;
    const filename = context.filename || context.getFilename();
    // From the repo root, never the process cwd: another cwd must not switch the rule off.
    const rel = path.relative(root, path.resolve(root, filename)).split(path.sep).join('/');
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

    function requireSource(node) {
      return node && node.type === 'CallExpression' && node.callee.type === 'Identifier' &&
        node.callee.name === 'require' && node.arguments.length === 1
        ? stringValue(node.arguments[0])
        : null;
    }

    function propertyName(member) {
      if (member.computed) return stringValue(member.property);
      return member.property.type === 'Identifier' ? member.property.name : null;
    }

    /** The export names a require() of `source` is known to spawn with, or null. */
    function spawnNamesFor(source) {
      if (source === null) return null;
      if (CHILD_PROCESS_SOURCES.has(source)) return CHILD_PROCESS_FNS;
      if (SEAM_MODULE_RE.test(source)) return SEAM_FNS;
      if (!source.startsWith('.')) return null;
      const base = source.split('/').pop().replace(/\.cjs$/, '');
      return Object.prototype.hasOwnProperty.call(SPAWN_WRAPPERS, base) ? new Set(SPAWN_WRAPPERS[base]) : null;
    }

    function isPromisify(node) {
      return node.type === 'CallExpression' && node.arguments.length === 1 &&
        ((node.callee.type === 'Identifier' && node.callee.name === 'promisify') ||
          (node.callee.type === 'MemberExpression' && propertyName(node.callee) === 'promisify'));
    }

    /** The spawn-name set of the module `expr` evaluates to (a require() or a const bound to one), or null. */
    function moduleNames(expr) {
      if (expr.type === 'CallExpression') return spawnNamesFor(requireSource(expr));
      if (expr.type !== 'Identifier') return null;
      const declarator = constDeclarator(findVariable(expr, expr.name));
      return declarator && declarator.id.type === 'Identifier' ? spawnNamesFor(requireSource(declarator.init)) : null;
    }

    /**
     * True when `callee` resolves to a child_process function, a process-seam export or a
     * SPAWN_WRAPPERS export. A local binding of the same name (a parameter, a mock) does not.
     */
    function resolvesToSpawn(callee, depth = 0) {
      if (depth > 5) return false;
      if (callee.type === 'Identifier') {
        const declarator = constDeclarator(findVariable(callee, callee.name));
        if (!declarator) return false;
        if (declarator.id.type === 'ObjectPattern') {
          const names = spawnNamesFor(requireSource(declarator.init));
          if (!names) return false;
          return declarator.id.properties.some((prop) => {
            if (prop.type !== 'Property' || prop.computed) return false;
            const target = prop.value.type === 'AssignmentPattern' ? prop.value.left : prop.value;
            const key = keyName(prop);
            return key !== null && names.has(key) && target.type === 'Identifier' && target.name === callee.name;
          });
        }
        if (declarator.id.type !== 'Identifier') return false;
        const init = declarator.init;
        if (init.type === 'MemberExpression' || init.type === 'Identifier') return resolvesToSpawn(init, depth + 1);
        return isPromisify(init) && resolvesToSpawn(init.arguments[0], depth + 1);
      }
      if (callee.type === 'MemberExpression') {
        const names = moduleNames(callee.object);
        const name = propertyName(callee);
        return Boolean(names) && name !== null && names.has(name);
      }
      return isPromisify(callee) && resolvesToSpawn(callee.arguments[0], depth + 1);
    }

    /** True inside a poll helper (`waitFor*`, `poll*`), whose `timeoutMs` default is a deadline, not a child's bound. */
    function insidePollHelper(node) {
      for (let cur = node.parent; cur; cur = cur.parent) {
        if (cur.type !== 'FunctionDeclaration' && cur.type !== 'FunctionExpression' && cur.type !== 'ArrowFunctionExpression') continue;
        let name = cur.id ? cur.id.name : null;
        if (!name && cur.parent && cur.parent.type === 'VariableDeclarator' && cur.parent.id.type === 'Identifier') name = cur.parent.id.name;
        if (!name && cur.parent && cur.parent.type === 'Property') name = keyName(cur.parent);
        return name !== null && POLL_HELPER_RE.test(name);
      }
      return false;
    }

    function record(node, key, valueNode) {
      const value = evalNumeric(valueNode);
      if (value === undefined || !Number.isFinite(value)) return;
      if (value > 0 && value < BACKSTOP_FLOOR_MS) sites.push({ node, key, value });
    }

    return {
      // `{ timeout: X }` passed directly to a spawn call.
      Property(node) {
        const literal = node.parent;
        if (!literal || literal.type !== 'ObjectExpression') return;
        const call = literal.parent;
        if (!call || call.type !== 'CallExpression' || !call.arguments.includes(literal)) return;
        const key = keyName(node);
        if (key === null || !TIMEOUT_KEYS.has(key)) return;
        if (!resolvesToSpawn(call.callee)) return;
        record(node, key, node.value);
      },

      // `function f({ timeoutMs = 8000 })`, `const { timeout = 5000 } = opts`, `function f(timeoutMs = 8000)`.
      AssignmentPattern(node) {
        const viaKey = node.parent && node.parent.type === 'Property' && node.parent.parent.type === 'ObjectPattern'
          ? keyName(node.parent)
          : null;
        const key = viaKey !== null && TIMEOUT_KEYS.has(viaKey)
          ? viaKey
          : (node.left.type === 'Identifier' && TIMEOUT_KEYS.has(node.left.name) ? node.left.name : null);
        if (key === null || insidePollHelper(node)) return;
        record(node, key, node.right);
      },

      // `opts.timeoutMs ?? 15000`, `timeout || 5000`.
      LogicalExpression(node) {
        if (node.operator !== '??' && node.operator !== '||') return;
        const left = node.left;
        const key = left.type === 'Identifier' ? left.name : (left.type === 'MemberExpression' ? propertyName(left) : null);
        if (key === null || !TIMEOUT_KEYS.has(key) || insidePollHelper(node)) return;
        record(node, key, node.right);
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
rule.spawnWrappers = SPAWN_WRAPPERS;
rule.seamFns = SEAM_FNS;
rule.childProcessFns = CHILD_PROCESS_FNS;

module.exports = rule;
