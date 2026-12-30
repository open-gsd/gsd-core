'use strict';

/**
 * #7950: the files a runtime module loads by path, read from its syntax tree.
 *
 * A target is the argument of a `require` call that is a relative literal, or a
 * `path.join` / `path.resolve` of `__dirname` and literals (directly, or through
 * a local variable). A `require` whose argument is none of these, and is not a
 * package name, is returned in `unresolved`.
 */

const path = require('node:path');
const ts = require('typescript');

const isStringLiteral = (node) => ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);

/** `path`, or the name the TypeScript compiler gives its import. */
const isPathModule = (node) => (ts.isIdentifier(node)
  ? node.text === 'path'
  : ts.isPropertyAccessExpression(node)
    && node.name.text === 'default'
    && ts.isIdentifier(node.expression)
    && /^(?:node_)?path_\d+$/.test(node.expression.text));

const isPathCall = (node) => ts.isCallExpression(node)
  && ts.isPropertyAccessExpression(node.expression)
  && isPathModule(node.expression.expression)
  && (node.expression.name.text === 'join' || node.expression.name.text === 'resolve');

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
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

  walk(source, (node) => {
    if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !node.initializer) return;
    if (ts.isIdentifier(node.initializer) && node.initializer.text === 'require') requireNames.add(node.name.text);
    // A name declared twice has no single value.
    bindings.set(node.name.text, bindings.has(node.name.text) ? null : node.initializer);
  });

  /** The string an expression stands for, or null when the text does not fix it. */
  function evaluate(node, seen = new Set()) {
    if (isStringLiteral(node)) return node.text;
    if (ts.isIdentifier(node)) {
      if (node.text === '__dirname') return dir;
      const initializer = bindings.get(node.text);
      if (!initializer || seen.has(node.text)) return null;
      return evaluate(initializer, new Set([...seen, node.text]));
    }
    if (!isPathCall(node)) return null;
    const parts = node.arguments.map((argument) => evaluate(argument, seen));
    if (parts.length === 0 || parts.includes(null)) return null;
    // Without an absolute first part the result depends on the working directory.
    if (!path.isAbsolute(parts[0])) return null;
    return path[node.expression.name.text](...parts);
  }

  const targets = [];
  const unresolved = [];
  walk(source, (node) => {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return;
    if (!requireNames.has(node.expression.text) || node.arguments.length !== 1) return;
    const [argument] = node.arguments;
    const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    const value = evaluate(argument);
    if (value === null) {
      unresolved.push({ expression: argument.getText(), line });
    } else if (path.isAbsolute(value)) {
      targets.push({ target: value, line });
    } else if (value.startsWith('.')) {
      targets.push({ target: path.resolve(dir, value), line });
    }
  });
  return { targets, unresolved };
}

/** The file names Node tries for a load target. */
const loadCandidates = (target) => [
  target,
  `${target}.js`,
  `${target}.cjs`,
  `${target}.json`,
  path.join(target, 'index.js'),
  path.join(target, 'index.cjs'),
];

module.exports = { collectLoadTargets, loadCandidates };
