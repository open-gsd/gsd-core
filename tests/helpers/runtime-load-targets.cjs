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
const ts = require('typescript');

const isStringLiteral = (node) => ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);

/** The name the TypeScript compiler gives an import of `path`. */
const isCompiledPathName = (node) => ts.isIdentifier(node) && /^(?:node_)?path_\d+$/.test(node.text);

/** `path`, or a compiled default, namespace or named import of it. */
const isPathModule = (node) => (ts.isIdentifier(node)
  ? node.text === 'path' || isCompiledPathName(node)
  : ts.isPropertyAccessExpression(node) && node.name.text === 'default' && isCompiledPathName(node.expression));

/** 'join' or 'resolve' when the node calls that function of `path`, else null. */
function pathMethod(node) {
  if (!ts.isCallExpression(node)) return null;
  let callee = node.expression;
  while (ts.isParenthesizedExpression(callee)) callee = callee.expression;
  // A compiled named import is called as `(0, node_path_1.join)(…)`.
  if (ts.isBinaryExpression(callee) && callee.operatorToken.kind === ts.SyntaxKind.CommaToken) callee = callee.right;
  if (!ts.isPropertyAccessExpression(callee) || !isPathModule(callee.expression)) return null;
  return callee.name.text === 'join' || callee.name.text === 'resolve' ? callee.name.text : null;
}

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

/** The name a function can be called by: its own, or that of the variable it initializes. */
function functionName(node) {
  if (node.name && ts.isIdentifier(node.name)) return node.name.text;
  const { parent } = node;
  return ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) ? parent.name.text : null;
}

/** The function and position that declare an identifier as a parameter, or null. */
function parameterOf(identifier) {
  for (let node = identifier.parent; node; node = node.parent) {
    if (!ts.isFunctionLike(node)) continue;
    const index = node.parameters.findIndex((p) => ts.isIdentifier(p.name) && p.name.text === identifier.text);
    if (index !== -1) return { fn: node, index };
  }
  return null;
}

/** True when the identifier names a value here, and is not a member or a declared name. */
function isReference(identifier) {
  const { parent } = identifier;
  if (ts.isPropertyAccessExpression(parent)) return parent.expression === identifier;
  return !((ts.isPropertyAssignment(parent) || ts.isFunctionLike(parent) || ts.isVariableDeclaration(parent)
    || ts.isParameter(parent) || ts.isBindingElement(parent)) && parent.name === identifier);
}

/**
 * @param {string} text - the module's source.
 * @param {string} file - the absolute path the module has.
 * @returns {{targets: {target: string, line: number}[], unresolved: {expression: string, line: number}[]}}
 */
function collectLoadTargets(text, file) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const dir = path.dirname(file);
  const bindings = new Map();
  const requireNames = new Set(['require']);
  const calls = [];
  const references = [];

  walk(source, (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) calls.push(node);
    if (ts.isIdentifier(node) && isReference(node)) references.push(node);
    if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !node.initializer) return;
    if (ts.isIdentifier(node.initializer) && node.initializer.text === 'require') requireNames.add(node.name.text);
    // A name declared twice has no single value.
    bindings.set(node.name.text, bindings.has(node.name.text) ? null : node.initializer);
  });

  /** Wrapper name to the position of the parameter it loads. */
  const wrappers = new Map();
  /** The argument a call loads: null when it is no load, undefined when the call leaves it out. */
  const loadedArgument = (call) => {
    const name = call.expression.text;
    if (requireNames.has(name)) return call.arguments.length === 1 ? call.arguments[0] : null;
    return wrappers.has(name) ? call.arguments[wrappers.get(name)] : null;
  };
  /** The wrapper that an argument is the loaded parameter of, or null. */
  const forwardedBy = (argument) => {
    const declared = argument && ts.isIdentifier(argument) ? parameterOf(argument) : null;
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
    if (isStringLiteral(node)) return node.text;
    if (ts.isIdentifier(node)) {
      if (node.text === '__dirname') return dir;
      if (parameterOf(node)) return null;
      const initializer = bindings.get(node.text);
      if (!initializer || seen.has(node.text)) return null;
      return evaluate(initializer, new Set([...seen, node.text]));
    }
    const method = pathMethod(node);
    if (!method) return null;
    const parts = node.arguments.map((argument) => evaluate(argument, seen));
    if (parts.length === 0 || parts.includes(null)) return null;
    // Without an absolute first part the result depends on the working directory.
    if (!path.isAbsolute(parts[0])) return null;
    return path[method](...parts);
  }

  const lineOf = (node) => source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
  const targets = [];
  const unresolved = [];
  for (const call of calls) {
    const argument = loadedArgument(call);
    if (argument === null || forwardedBy(argument)) continue;
    const line = lineOf(call);
    const value = argument ? evaluate(argument) : null;
    if (value === null) {
      unresolved.push({ expression: argument ? argument.getText() : '', line });
    } else if (path.isAbsolute(value)) {
      targets.push({ target: value, line });
    } else if (value.startsWith('.')) {
      targets.push({ target: path.resolve(dir, value), line });
    }
  }

  // The loads of a wrapper are read at its calls, so it must be called, and only called.
  for (const name of wrappers.keys()) {
    const uses = references.filter((node) => node.text === name);
    const isCallee = (node) => ts.isCallExpression(node.parent) && node.parent.expression === node;
    const other = uses.find((node) => !isCallee(node));
    if (other || uses.length === 0) unresolved.push({ expression: name, line: other ? lineOf(other) : 1 });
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
