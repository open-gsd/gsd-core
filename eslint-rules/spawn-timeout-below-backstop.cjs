'use strict';

const fs = require('fs');
const path = require('path');

// The floor is the process seam's own hang backstop, read from the seam rather
// than copied here, so the rule and the seam cannot drift apart.
const { DEFAULT_TIMEOUT_MS: BACKSTOP_FLOOR_MS } = require('../tests/helpers/process-seam.cjs');
const TIMEOUT_CONSTANTS = require('../tests/helpers/timeouts.cjs');

const REPO_ROOT = path.resolve(__dirname, '..');
const BASELINE_PATH = path.join(__dirname, 'spawn-timeout-below-backstop.baseline.json');

// Explicit paths only, as Node resolves them: an extensionless `./helpers/timeouts` is not
// `timeouts.cjs` (Node tries .js, .json, .node, then index.js).
const TIMEOUTS_MODULE_PATH = 'tests/helpers/timeouts.cjs';
const SEAM_MODULE_PATH = 'tests/helpers/process-seam.cjs';
const CHILD_PROCESS_SOURCES = new Set(['child_process', 'node:child_process']);
const CHILD_PROCESS_FNS = new Set(['spawnSync', 'execFileSync', 'execSync', 'spawn', 'execFile', 'exec', 'fork']);
const SEAM_FNS = new Set(['runNode', 'runGit', 'runHook']);
// Helper exports (keyed by tests/helpers.cjs or tests/helpers/<key>.cjs) that forward a caller's timeout/timeoutMs into a spawn.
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

/** The SPAWN_WRAPPERS key of a repo-relative helper path, or null: tests/helpers.cjs, tests/helpers/<key>.cjs. */
function wrapperKey(repoPath) {
  if (repoPath === 'tests/helpers.cjs') return 'helpers';
  const match = /^tests\/helpers\/([^/]+)\.cjs$/.exec(repoPath);
  return match ? match[1] : null;
}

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

/*
 * Known boundaries (not resolved, so never reported): options built by spread (`{ ...base }`),
 * options held in a `let` or a reassigned binding, a call-site option passed to a local wrapper
 * (the wrapper's own sub-floor default is what gets reported), a constant imported
 * from a module other than helpers/timeouts.cjs, and any value that is not a literal, `* + - /`,
 * a ternary of those, or a same-file `const`. Method calls (`obj.fn()`) are not followed for
 * transitive reach. no-unbounded-spawn lists the same limits.
 */

/**
 * spawn-timeout-below-backstop (#7148): flag a `timeout`/`timeoutMs` below the process seam's hang
 * backstop (DEFAULT_TIMEOUT_MS in tests/helpers/process-seam.cjs) in tests/. Reported: a property
 * of an options object passed to a spawn call (a literal or a single-write `const`), and a sub-floor
 * default on a `timeout`/`timeoutMs` binding, only inside a function that reaches a spawn call
 * (directly, via same-file functions, or as a SPAWN_WRAPPERS export); a default at module scope counts
 * when the file contains any resolved spawn call.
 * A spawn call resolves to a child_process function, a process-seam export, or a SPAWN_WRAPPERS
 * export, by require or destructure (aliases, member access, util.promisify); a name alone never counts.
 * Values: literals, unary +/-, `* + - /`, a ternary (the smaller positive branch), same-file `const`, and
 * helpers/timeouts.cjs bindings. Evidence: Tests run 48613816260, job 149393349514: a hook spawn ran
 * 8240 ms against an 8000 ms timeout, was killed, and surfaced as a JSON parse error (siblings 60-95 ms). Ratchet: the baseline maps a test path to its site count; a file may not exceed
 * its entry, headroom stays until gen-spawn-timeout-baseline.cjs --write lowers it. #7152 drives it to 0.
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
          resolveRequire(stringValue(node.arguments[0])) === TIMEOUTS_MODULE_PATH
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
        case 'ConditionalExpression': {
          // Either branch can run: report the smaller positive one that resolves.
          const branches = [evalNumeric(node.consequent, depth + 1), evalNumeric(node.alternate, depth + 1)]
            .filter((v) => v !== undefined && v > 0);
          return branches.length > 0 ? Math.min(...branches) : undefined;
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

    /** The repo-relative path of a relative `require(source)` with an explicit .cjs path, or null. */
    function resolveRequire(source) {
      if (typeof source !== 'string' || !source.startsWith('.') || !source.endsWith('.cjs')) return null;
      return path.posix.join(path.posix.dirname(rel), source);
    }

    /** The export names a require() of `source` is known to spawn with, or null. */
    function spawnNamesFor(source) {
      if (source === null) return null;
      if (CHILD_PROCESS_SOURCES.has(source)) return CHILD_PROCESS_FNS;
      const resolved = resolveRequire(source);
      if (resolved === null) return null;
      if (resolved === SEAM_MODULE_PATH) return SEAM_FNS;
      const key = wrapperKey(resolved);
      return key !== null && Object.prototype.hasOwnProperty.call(SPAWN_WRAPPERS, key) ? new Set(SPAWN_WRAPPERS[key]) : null;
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
          const names = moduleNames(declarator.init);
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

    const isFunction = (n) =>
      n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression';

    function functionName(fn) {
      if (fn.id) return fn.id.name;
      const parent = fn.parent;
      if (parent && parent.type === 'VariableDeclarator' && parent.id.type === 'Identifier') return parent.id.name;
      if (parent && parent.type === 'Property') return keyName(parent);
      return null;
    }

    /** True inside any enclosing poll helper (`waitFor*`, `poll*`): its `timeoutMs` default is a deadline, not a child's bound. */
    function insidePollHelper(node) {
      for (let cur = node.parent; cur; cur = cur.parent) {
        if (!isFunction(cur)) continue;
        const name = functionName(cur);
        if (name !== null && POLL_HELPER_RE.test(name)) return true;
      }
      return false;
    }

    function enclosingFunction(node) {
      for (let cur = node.parent; cur; cur = cur.parent) if (isFunction(cur)) return cur;
      return null;
    }

    /** @type {object[]} resolved spawn-site calls */
    const spawnCalls = [];
    /** @type {object[]} every call in the file, for same-file reach */
    const allCalls = [];
    /** @type {Array<{node: object, key: string, value: number}>} sub-floor defaults, kept only when a spawn is in reach */
    const defaults = [];

    function resolve(node) {
      const value = evalNumeric(node);
      return value !== undefined && Number.isFinite(value) && value > 0 && value < BACKSTOP_FLOOR_MS ? value : null;
    }

    function addSite(node, key, valueNode) {
      const value = resolve(valueNode);
      if (value !== null && !sites.some((site) => site.node === node)) sites.push({ node, key, value });
    }

    function addDefault(node, key, valueNode) {
      const value = resolve(valueNode);
      if (value !== null) defaults.push({ node, key, value });
    }

    /** The ObjectExpression an argument stands for: a literal, or a single-write `const` holding one. */
    function optionsObject(arg) {
      if (arg.type === 'ObjectExpression') return arg;
      if (arg.type !== 'Identifier') return null;
      const declarator = constDeclarator(findVariable(arg, arg.name));
      return declarator && declarator.id.type === 'Identifier' && declarator.init.type === 'ObjectExpression'
        ? declarator.init
        : null;
    }

    return {
      CallExpression(call) {
        allCalls.push(call);
        if (!resolvesToSpawn(call.callee)) return;
        spawnCalls.push(call);
        for (const arg of call.arguments) {
          const literal = optionsObject(arg);
          if (!literal) continue;
          for (const prop of literal.properties) {
            if (prop.type !== 'Property') continue;
            const key = keyName(prop);
            if (key !== null && TIMEOUT_KEYS.has(key)) addSite(prop, key, prop.value);
          }
        }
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
        addDefault(node, key, node.right);
      },

      // `opts.timeoutMs ?? 15000`, `timeout || 5000`.
      LogicalExpression(node) {
        if (node.operator !== '??' && node.operator !== '||') return;
        const left = node.left;
        const key = left.type === 'Identifier' ? left.name : (left.type === 'MemberExpression' ? propertyName(left) : null);
        if (key === null || !TIMEOUT_KEYS.has(key) || insidePollHelper(node)) return;
        addDefault(node, key, node.right);
      },

      'Program:exit'() {
        // A default counts only when its enclosing function (or the file, at top level) reaches a spawn
        // call: directly, through same-file functions (transitively), or by being a SPAWN_WRAPPERS export.
        // A SPAWN_WRAPPERS export is matched by its repo path: tests/helpers.cjs or tests/helpers/<file>.cjs.
        const helperKey = wrapperKey(rel);
        const wrapperNames = helperKey !== null && Object.prototype.hasOwnProperty.call(SPAWN_WRAPPERS, helperKey)
          ? SPAWN_WRAPPERS[helperKey]
          : [];
        const localFunction = (call) => {
          if (call.callee.type !== 'Identifier') return null;
          const variable = findVariable(call.callee, call.callee.name);
          if (!variable || variable.defs.length !== 1) return null;
          const def = variable.defs[0];
          if (def.type === 'FunctionName') return def.node;
          const init = def.type === 'Variable' && def.node.init;
          return init && isFunction(init) ? init : null;
        };
        // Fixed point over the same-file call graph: independent of declaration order.
        const reached = new Set();
        const markEnclosing = (call) => {
          let changed = false;
          for (let cur = call.parent; cur; cur = cur.parent) {
            if (isFunction(cur) && !reached.has(cur)) { reached.add(cur); changed = true; }
          }
          return changed;
        };
        for (const call of spawnCalls) markEnclosing(call);
        for (let changed = true; changed;) {
          changed = false;
          for (const call of allCalls) {
            const target = localFunction(call);
            if (target !== null && reached.has(target) && markEnclosing(call)) changed = true;
          }
        }
        const reaches = (fn) => reached.has(fn);
        for (const item of defaults) {
          const fn = enclosingFunction(item.node);
          const ok = fn
            ? reaches(fn) || wrapperNames.includes(functionName(fn))
            : spawnCalls.length > 0;
          if (ok && !sites.some((site) => site.node === item.node)) sites.push(item);
        }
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
