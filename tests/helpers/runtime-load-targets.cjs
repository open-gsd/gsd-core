'use strict';

/**
 * #7950: the files a runtime module loads by path, read from its syntax tree.
 *
 * A load is a `require` call, or a call of a wrapper: a function of the same file
 * whose parameter goes to `require` or to another wrapper. A target is a loaded
 * path that is a relative literal, or a `path.join` / `path.resolve` of
 * `__dirname` and literals (directly, or through a local variable). A load that
 * is none of these, and is not a package name, is returned in `unresolved`.
 */

const path = require('node:path');
const { parseModule, walk } = require('./require-reader.cjs');

const isFunction = (node) => node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression'
  || node.type === 'ArrowFunctionExpression';

/** The text of a literal that has no substitution, else null. */
function literalText(node) {
  if (node.type === 'Literal') return typeof node.value === 'string' ? node.value : null;
  return node.type === 'TemplateLiteral' && node.expressions.length === 0 ? node.quasis[0].value.cooked : null;
}

/** The name the TypeScript compiler gives an import of `path`. */
const isCompiledPathName = (node) => node.type === 'Identifier' && /^(?:node_)?path_\d+$/.test(node.name);

const isMember = (node) => node.type === 'MemberExpression' && !node.computed;

/** `path`, or a compiled default, namespace or named import of it. */
const isPathModule = (node) => (node.type === 'Identifier'
  ? node.name === 'path' || isCompiledPathName(node)
  : isMember(node) && node.property.name === 'default' && isCompiledPathName(node.object));

/** 'join' or 'resolve' when the node calls that function of `path`, else null. */
function pathMethod(node) {
  if (node.type !== 'CallExpression') return null;
  let { callee } = node;
  // A compiled named import is called as `(0, node_path_1.join)(…)`.
  if (callee.type === 'SequenceExpression') callee = callee.expressions[callee.expressions.length - 1];
  if (!isMember(callee) || !isPathModule(callee.object)) return null;
  const { name } = callee.property;
  return name === 'join' || name === 'resolve' ? name : null;
}

/** The identifier a parameter declares, or null for a pattern. */
function parameterName(parameter) {
  const declared = parameter.type === 'AssignmentPattern' ? parameter.left
    : parameter.type === 'RestElement' ? parameter.argument : parameter;
  return declared.type === 'Identifier' ? declared.name : null;
}

/** True when the identifier in this place names a value, and is not a member or a declared name. */
function isReference(parent, field, grandparent) {
  if (!parent) return true;
  if (parent.type === 'MemberExpression') return field === 'object' || parent.computed;
  if (parent.type === 'Property') {
    if (grandparent && grandparent.type === 'ObjectPattern') return false;
    return field === 'value' || parent.computed;
  }
  if (field === 'params' || field === 'id') return false;
  if (parent.type === 'MethodDefinition') return field !== 'key' || parent.computed;
  return !(isFunction(grandparent ?? parent) && field === 'left' && parent.type === 'AssignmentPattern');
}

/**
 * @param {string} text - the module's source.
 * @param {string} file - the absolute path the module has.
 * @returns {{targets: {target: string, line: number, guarded: boolean}[],
 *   unresolved: {expression: string, line: number, guarded: boolean}[]}}
 * `guarded` is true for a call inside a `try` block that has a `catch`, in the same function.
 */
function collectLoadTargets(text, file) {
  const tree = parseModule(text);
  if (tree === null) throw new Error(`collectLoadTargets: ${file} did not parse as script or module`);
  const dir = path.dirname(file);
  const bindings = new Map();
  const requireNames = new Set(['require']);
  const calls = [];
  const references = [];
  const places = new Map();

  walk(tree, (node, parent, field) => {
    places.set(node, { parent, field });
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier') calls.push(node);
    if (node.type === 'Identifier' && isReference(parent, field, places.get(parent)?.parent)) references.push(node);
    if (node.type !== 'VariableDeclarator' || node.id.type !== 'Identifier' || !node.init) return;
    if (node.init.type === 'Identifier' && node.init.name === 'require') requireNames.add(node.id.name);
    // A name declared twice has no single value.
    bindings.set(node.id.name, bindings.has(node.id.name) ? null : node.init);
  });

  /** The name a function can be called by: its own, or that of what it initializes. */
  function functionName(fn) {
    if (fn.id) return fn.id.name;
    const { parent } = places.get(fn);
    if (parent.type === 'VariableDeclarator') return parent.id.type === 'Identifier' ? parent.id.name : null;
    const isMethod = parent.type === 'MethodDefinition' || (parent.type === 'Property' && parent.method);
    return isMethod && parent.key.type === 'Identifier' ? parent.key.name : null;
  }

  /** The function and position that declare an identifier as a parameter, or null. */
  function parameterOf(identifier) {
    for (let node = places.get(identifier).parent; node; node = places.get(node).parent) {
      if (!isFunction(node)) continue;
      const index = node.params.findIndex((p) => parameterName(p) === identifier.name);
      if (index !== -1) return { fn: node, index };
    }
    return null;
  }

  /** True inside a `try` block with a `catch`, with no function between the two. */
  function isGuarded(call) {
    for (let node = call; node; node = places.get(node).parent) {
      if (isFunction(node)) return false;
      const { parent, field } = places.get(node);
      if (parent && parent.type === 'TryStatement' && field === 'block' && parent.handler) return true;
    }
    return false;
  }

  /** Wrapper name to the position of the parameter it loads. */
  const wrappers = new Map();
  /** The argument a call loads: null when it is no load, undefined when the call leaves it out. */
  const loadedArgument = (call) => {
    const { name } = call.callee;
    if (requireNames.has(name)) return call.arguments.length === 1 ? call.arguments[0] : null;
    return wrappers.has(name) ? call.arguments[wrappers.get(name)] : null;
  };
  /** The wrapper that an argument is the loaded parameter of, or null. */
  const forwardedBy = (argument) => {
    const declared = argument && argument.type === 'Identifier' ? parameterOf(argument) : null;
    const name = declared && functionName(declared.fn);
    return name ? { name, index: declared.index } : null;
  };

  // A wrapper of a wrapper is found once the inner one is known.
  for (let size = -1; size !== wrappers.size;) {
    size = wrappers.size;
    for (const call of calls) {
      const forwarded = forwardedBy(loadedArgument(call));
      if (forwarded) wrappers.set(forwarded.name, forwarded.index);
    }
  }

  /** The string an expression stands for, or null when the text does not fix it. */
  function evaluate(node, seen = new Set()) {
    const literal = literalText(node);
    if (literal !== null) return literal;
    if (node.type === 'Identifier') {
      if (node.name === '__dirname') return dir;
      if (parameterOf(node)) return null;
      const initializer = bindings.get(node.name);
      if (!initializer || seen.has(node.name)) return null;
      return evaluate(initializer, new Set([...seen, node.name]));
    }
    const method = pathMethod(node);
    if (!method) return null;
    const parts = node.arguments.map((argument) => evaluate(argument, seen));
    if (parts.length === 0 || parts.includes(null)) return null;
    // Without an absolute first part the result depends on the working directory.
    if (!path.isAbsolute(parts[0])) return null;
    return path[method](...parts);
  }

  const lineOf = (node) => node.loc.start.line;
  const targets = [];
  const unresolved = [];
  for (const call of calls) {
    const argument = loadedArgument(call);
    if (argument === null || forwardedBy(argument)) continue;
    const line = lineOf(call);
    const value = argument ? evaluate(argument) : null;
    if (value === null) {
      unresolved.push({ expression: argument ? text.slice(...argument.range) : '', line, guarded: isGuarded(call) });
    } else if (path.isAbsolute(value)) {
      targets.push({ target: value, line, guarded: isGuarded(call) });
    } else if (value.startsWith('.')) {
      targets.push({ target: path.resolve(dir, value), line, guarded: isGuarded(call) });
    }
  }

  // The loads of a wrapper are read at its calls, so it must be called, and only called.
  for (const name of wrappers.keys()) {
    const uses = references.filter((node) => node.name === name);
    const isCallee = (node) => places.get(node).parent.type === 'CallExpression' && places.get(node).field === 'callee';
    const other = uses.find((node) => !isCallee(node));
    // What reaches such a wrapper is not known, so it counts as not guarded.
    if (other || uses.length === 0) unresolved.push({ expression: name, line: other ? lineOf(other) : 1, guarded: false });
  }
  return { targets, unresolved };
}

/** The file names Node tries for a load target. */
const loadCandidates = (target) => [
  target,
  `${target}.js`,
  `${target}.json`,
  `${target}.node`,
  path.join(target, 'index.js'),
  path.join(target, 'index.json'),
  path.join(target, 'index.node'),
];

module.exports = { collectLoadTargets, loadCandidates };
