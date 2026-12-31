#!/usr/bin/env node
'use strict';

/**
 * Drift guard for single-phase resolution (#7254, ADR-7241). `src/phase-locator.cts` owns
 * "which directory is phase N" and `src/phase-id.cts` owns the matcher; both are exempt.
 * Reported: a matcher call (`matcher`); one element taken from a listing of `phases/`,
 * `milestones/*-phases` or an enumeration owner (`pick`, `index`); a loop or callback over
 * it that keeps or stops on an element (`loop-return`, `loop-break`, `loop-assign`); a file
 * with syntax errors (`unparsable`).
 * Known limits: only `src/`, not Markdown; a listing or root passed to another function or
 * returned by a local helper is not followed; `reduce`, a hand-read opendir handle and a
 * directory kept through a call are not seen. Still reported: a returned flag property, an existence
 * test on `[0]`, a number computed from the last element, a `find` that compares a flag.
 * Exemptions cover pairings, sweeps, picks by status and such shapes: each has a reason,
 * covers one function and one kind, and fails once nothing matches it.
 */

const path = require('node:path');
const ts = require('typescript');
const { sanitizeForReport, scanTree } = require('./lib/drift-scan.cjs');

const SCAN_DIRS = ['src'];
const SCAN_EXT = new Set(['.cts', '.mts', '.ts']);
const OWNER_FILES = new Set(['src/phase-locator.cts', 'src/phase-id.cts']);

const MATCHERS = new Set(['matchPhaseDirs', 'matchPhaseDirsForLookup']);
const ENUMERATION_CALLS = new Set(['listMilestonePhaseDirs', 'listAllPhaseDirs', 'getArchivedPhaseDirs', 'getAllArchivedPhaseDirs', 'listAuditPhaseTargets']);
const READ_CALLS = new Set(['readdirSync', 'readSubdirectories', 'readDirEvidence', 'opendirSync', 'readdir', 'globSync']);
const CHAIN_METHODS = new Set(['filter', 'map', 'flatMap', 'sort', 'toSorted', 'slice', 'reverse', 'toReversed', 'concat', 'values', 'from', 'entries', 'fromEntries']);
const PREDICATE_PICKS = new Set(['find', 'findLast', 'findIndex', 'findLastIndex']);
const POSITION_PICKS = new Set(['at', 'shift', 'pop', 'get']);
const LOOP_CALLBACKS = new Set(['forEach', 'some', 'every']);
const ASSIGN_TOKENS = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
]);
const FALLBACK_TOKENS = new Set([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken]);
/** A `path.join` segment, or the end of a built string, that names a phases root. */
const ROOT_SEGMENT = /(^|\/)phases\/?$|-phases\/?$/;
const ROOT_TAIL = /[/-]phases\/?$/;

const EXEMPTIONS = Object.freeze([
  {
    file: 'src/health-diagnostic-rules/roadmap-disk-consistency.cts',
    symbol: 'dirsForPhase',
    kind: 'matcher',
    reason: 'It pairs every declared phase with its directories.',
  },
  {
    file: 'src/health-diagnostic-rules/state-consistency.cts',
    symbol: 'RULE_W026',
    kind: 'matcher',
    reason: 'It pairs every declared phase with its directory.',
  },
  {
    file: 'src/milestone.cts',
    symbol: 'cmdMilestoneComplete',
    kind: 'matcher',
    reason: 'It pairs every declared phase with its directory.',
  },
  {
    file: 'src/roadmap.cts',
    symbol: 'collectAnalyzePhases',
    kind: 'matcher',
    reason: 'It pairs every declared phase with its directory.',
  },
  {
    file: 'src/roadmap.cts',
    symbol: 'cmdRoadmapAnalyze',
    kind: 'matcher',
    reason: 'It pairs every declared phase with its directory.',
  },
  {
    file: 'src/state.cts',
    symbol: 'cmdStateSync',
    kind: 'loop-assign',
    reason: 'It sweeps the phase directories and picks the current one by unfinished plans; no phase number is looked up.',
  },
  {
    file: 'src/phase.cts',
    symbol: 'readerResolvableBracketDirectoryPhaseNumber',
    kind: 'matcher',
    reason: 'A sweep asks it of each directory whether the reader resolves that directory.',
  },
  {
    file: 'src/phase.cts',
    symbol: 'bracketPhaseOwnSubphases',
    kind: 'matcher',
    reason: 'It sweeps the directories and asks of each whether the reader resolves it.',
  },
  {
    file: 'src/phase.cts',
    symbol: 'legacySpellingsEntangledWithBracketRemoval',
    kind: 'matcher',
    reason: 'It sweeps the directories and asks of each whether the reader resolves it.',
  },
  {
    file: 'src/phase.cts',
    symbol: 'legacyOnlyBracketRemovalTarget',
    kind: 'matcher',
    reason: 'It collects every legacy spelling as evidence for a refusal and picks none.',
  },
].map((entry) => Object.freeze(entry)));

// ---- syntax helpers ----

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

function unwrap(expr) {
  let e = expr;
  while (e && (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) ||
    ts.isAwaitExpression(e) || ts.isSatisfiesExpression(e))) e = e.expression;
  return e;
}

function calleeName(call) {
  const callee = unwrap(call.expression);
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return null;
}

function literalText(expr) {
  return expr && (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) ? expr.text : null;
}

function isPathJoin(expr) {
  return ts.isCallExpression(expr) && ['join', 'resolve'].includes(calleeName(expr));
}

function lineOf(sourceFile, position) {
  return sourceFile.getLineAndCharacterOfPosition(position).line + 1;
}

// ---- which names hold a phases root or a listing of one ----

function isMilestonesDir(expr, names) {
  const e = unwrap(expr);
  if (!e) return false;
  if (ts.isIdentifier(e)) return e.text === 'milestonesDir' || names.milestones.has(e.text);
  if (!isPathJoin(e)) return false;
  const last = literalText(e.arguments[e.arguments.length - 1]);
  return last !== null && /(^|\/)milestones$/.test(last);
}

/** The literal text a built string ends with: a literal, a template or a `+` chain. */
function tailText(expr) {
  const e = unwrap(expr);
  if (ts.isTemplateExpression(e)) return e.templateSpans[e.templateSpans.length - 1].literal.text;
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) return tailText(e.right);
  return literalText(e);
}

function isPhasesRootJoin(call, names) {
  const args = call.arguments;
  if (args.length === 0) return false;
  if (args.length === 1) return isPhasesRoot(args[0], names);
  const last = args[args.length - 1];
  const text = tailText(last);
  if (text !== null && ROOT_SEGMENT.test(text)) return true;
  return isMilestonesDir(args[0], names);
}

/** The milestones directory itself is not a root: its entries are archives, not phases. */
function isPhasesRoot(expr, names) {
  const e = unwrap(expr);
  if (!e) return false;
  if (ts.isIdentifier(e)) return e.text === 'phasesDir' || names.roots.has(e.text);
  if (ts.isPropertyAccessExpression(e)) return e.name.text === 'phases' || e.name.text === 'phasesDir';
  if (isPathJoin(e)) return isPhasesRootJoin(e, names);
  const built = ts.isTemplateExpression(e) || (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken);
  return built && ROOT_TAIL.test(tailText(e) || '');
}

function isListingCall(call, names) {
  const name = calleeName(call);
  if (ENUMERATION_CALLS.has(name)) return true;
  if (READ_CALLS.has(name) && call.arguments.length && isPhasesRoot(call.arguments[0], names)) return true;
  const callee = unwrap(call.expression);
  if (!ts.isPropertyAccessExpression(callee) || !CHAIN_METHODS.has(callee.name.text)) return false;
  return isListing(callee.expression, names) || call.arguments.some((arg) => isListing(arg, names));
}

function isListing(expr, names) {
  const e = unwrap(expr);
  if (!e) return false;
  const listed = (x) => isListing(x, names);
  if (ts.isIdentifier(e)) return names.lists.has(e.text);
  if (ts.isCallExpression(e)) return isListingCall(e, names);
  if (ts.isPropertyAccessExpression(e)) return (e.name.text === 'value' || e.name.text === 'targets') && listed(e.expression);
  if (ts.isArrayLiteralExpression(e)) return e.elements.some((x) => ts.isSpreadElement(x) && listed(x.expression));
  if (ts.isConditionalExpression(e)) return listed(e.whenTrue) || listed(e.whenFalse);
  if (ts.isBinaryExpression(e)) return listed(e.left) || listed(e.right);
  if (ts.isNewExpression(e)) return (e.arguments || []).some(listed);
  return false;
}

function collectAssignments(node) {
  const assignments = [];
  walk(node, (n) => {
    if (ts.isVariableDeclaration(n) && n.initializer) {
      assignments.push([n.name, n.initializer]);
    } else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      let target = n.left;
      while (ts.isParenthesizedExpression(target)) target = target.expression;
      assignments.push([target, n.right]);
    }
  });
  return assignments;
}

/** `[key, boundName]` for one element of a destructuring pattern or assignment. */
function destructuredPair(element) {
  if (ts.isBindingElement(element)) {
    const bound = ts.isIdentifier(element.name) ? element.name.text : null;
    return [element.propertyName ? element.propertyName.text : bound, bound];
  }
  if (ts.isShorthandPropertyAssignment(element)) return [element.name.text, element.name.text];
  if (ts.isPropertyAssignment(element) && ts.isIdentifier(element.initializer)) return [element.name.text, element.initializer.text];
  return [null, null];
}

/** Names that one assignment newly marks, as `[set, name]` pairs. */
function marksFrom(target, init, names) {
  if (ts.isIdentifier(target)) {
    const marks = [];
    if (isMilestonesDir(init, names)) marks.push([names.milestones, target.text]);
    if (isPhasesRoot(init, names)) marks.push([names.roots, target.text]);
    if (isListing(init, names)) marks.push([names.lists, target.text]);
    return marks;
  }
  const isPattern = ts.isObjectBindingPattern(target) || ts.isObjectLiteralExpression(target);
  if (!isPattern) return [];
  const elements = ts.isObjectBindingPattern(target) ? target.elements : target.properties;
  const pairs = Array.from(elements, destructuredPair).filter(([, bound]) => bound);
  const source = unwrap(init);
  if (ts.isCallExpression(source) && calleeName(source) === 'planningPaths') {
    return pairs.filter(([key]) => key === 'phases').map(([, bound]) => [names.roots, bound]);
  }
  if (!isListing(init, names)) return [];
  return pairs.filter(([key]) => key === 'value' || key === 'targets').map(([, bound]) => [names.lists, bound]);
}

/** A pushed value names the element itself, or is a record with a property that does. */
function holdsElement(expr, strict, loop, names) {
  const e = unwrap(expr);
  if (!ts.isObjectLiteralExpression(e)) return isElementValue(e, strict, loop, names);
  return e.properties.some((p) => {
    if (ts.isShorthandPropertyAssignment(p)) return strict.has(p.name.text);
    return ts.isPropertyAssignment(p) && isElementValue(p.initializer, strict, loop, names);
  });
}

/** Names that a `push` of an element inside a listing loop turns into listings. */
function marksFromPushes(node, names) {
  const marks = [];
  for (const loop of listingLoops(node, names)) {
    const { strict } = elementNames(loop, names);
    walk(loop.body, (n) => {
      if (!ts.isCallExpression(n)) return;
      const callee = unwrap(n.expression);
      if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'push' || !ts.isIdentifier(callee.expression)) return;
      if (n.arguments.some((arg) => holdsElement(arg, strict, loop, names))) marks.push([names.lists, callee.expression.text]);
    });
  }
  return marks;
}

/** Adds every name `assignments` (and pushes under `node`) mark, until nothing changes. */
function trackNames(assignments, node, names) {
  let changed = true;
  while (changed) {
    changed = false;
    const marks = assignments.flatMap(([target, init]) => marksFrom(target, init, names));
    if (node) marks.push(...marksFromPushes(node, names));
    for (const [set, name] of marks) {
      if (!set.has(name)) {
        set.add(name);
        changed = true;
      }
    }
  }
  return names;
}

function emptyNames() {
  return { roots: new Set(), milestones: new Set(), lists: new Set() };
}

/** Roots and listings held by the file's top-level constants. */
function moduleNames(sourceFile) {
  const constants = sourceFile.statements
    .filter((s) => ts.isVariableStatement(s) && (s.declarationList.flags & ts.NodeFlags.Const))
    .flatMap((s) => [...s.declarationList.declarations])
    .filter((d) => d.initializer)
    .map((d) => [d.name, d.initializer]);
  return trackNames(constants, null, emptyNames());
}

function bindingNames(name) {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.filter(ts.isBindingElement).flatMap((element) => bindingNames(element.name));
}

/** Every name a variable, parameter or function declaration introduces under `node`. */
function declaredNames(node) {
  const declared = new Set();
  walk(node, (n) => {
    const declares = ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isFunctionDeclaration(n);
    if (declares && n.name) bindingNames(n.name).forEach((x) => declared.add(x));
  });
  return declared;
}

/** The names visible in one unit: module constants it does not shadow, plus its own. */
function unitNames(node, inherited) {
  const declared = declaredNames(node);
  const names = emptyNames();
  for (const key of Object.keys(names)) {
    for (const name of inherited[key]) if (!declared.has(name)) names[key].add(name);
  }
  return trackNames(collectAssignments(node), node, names);
}

// ---- loops over a listing ----

function mentions(expr, names) {
  let found = false;
  walk(expr, (n) => {
    if (!ts.isIdentifier(n) || !names.has(n.text)) return;
    const parent = n.parent;
    const isKey = parent && (ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)) && parent.name === n;
    if (!isKey) found = true;
  });
  return found;
}

/** True when a `for (;;)` header reads the length of a listing. */
function countsAListing(loop, names) {
  let found = false;
  for (const part of [loop.initializer, loop.condition]) {
    if (!part) continue;
    walk(part, (n) => {
      if (ts.isPropertyAccessExpression(n) && n.name.text === 'length' && isListing(n.expression, names)) found = true;
    });
  }
  return found;
}

/** `node` as a loop over a listing: `for of`, an indexed `for`, or an iteration callback. */
function listingLoop(node, names) {
  if (ts.isForOfStatement(node) && isListing(node.expression, names)) {
    const init = node.initializer;
    const seeds = ts.isVariableDeclarationList(init)
      ? init.declarations.flatMap((d) => bindingNames(d.name))
      : ts.isIdentifier(init) ? [init.text] : [];
    return { node, body: node.statement, seeds, counters: new Set() };
  }
  if (ts.isForStatement(node) && node.initializer && ts.isVariableDeclarationList(node.initializer) && countsAListing(node, names)) {
    const counters = new Set(node.initializer.declarations.flatMap((d) => bindingNames(d.name)));
    return { node, body: node.statement, seeds: [], counters };
  }
  if (!ts.isCallExpression(node)) return null;
  const callee = unwrap(node.expression);
  const fn = node.arguments[0];
  if (!ts.isPropertyAccessExpression(callee) || !LOOP_CALLBACKS.has(callee.name.text)) return null;
  if (!fn || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) || !isListing(callee.expression, names)) return null;
  const [element, index] = fn.parameters.map((p) => bindingNames(p.name));
  return { node, body: fn.body, seeds: element || [], counters: new Set(index), isCallback: true };
}

function listingLoops(node, names) {
  const loops = [];
  walk(node, (n) => {
    const loop = listingLoop(n, names);
    if (loop) loops.push(loop);
  });
  return loops;
}

/** `listing[counter]`: the current element of an indexed loop. */
function isCounted(expr, loop, names) {
  return ts.isElementAccessExpression(expr) && mentions(expr.argumentExpression, loop.counters) && isListing(expr.expression, names);
}

/** True when `expr` uses the element, or a name derived from it, anywhere. */
function refersToElement(expr, derived, loop, names) {
  let found = mentions(expr, derived);
  walk(expr, (n) => {
    if (isCounted(n, loop, names)) found = true;
  });
  return found;
}

/** True when `expr` NAMES the element: itself, a property of it, or a path ending in it. */
function isElementValue(expr, strict, loop, names) {
  const e = unwrap(expr);
  const is = (x) => isElementValue(x, strict, loop, names);
  if (ts.isIdentifier(e)) return strict.has(e.text);
  if (isCounted(e, loop, names)) return true;
  if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) return is(e.expression);
  if (isPathJoin(e)) return e.arguments.length > 0 && is(e.arguments[e.arguments.length - 1]);
  if (ts.isTemplateExpression(e)) {
    const last = e.templateSpans[e.templateSpans.length - 1];
    return /^\/?$/.test(last.literal.text) && is(last.expression);
  }
  if (ts.isConditionalExpression(e)) return is(e.whenTrue) || is(e.whenFalse);
  if (ts.isBinaryExpression(e) && FALLBACK_TOKENS.has(e.operatorToken.kind)) return is(e.left) || is(e.right);
  return false;
}

/** Names in the loop that derive from the element (`derived`) or stand for it (`strict`). */
function elementNames(loop, names) {
  const derived = new Set(loop.seeds);
  const strict = new Set(loop.seeds);
  const assignments = collectAssignments(loop.body)
    .filter(([target]) => ts.isIdentifier(target) || ts.isObjectBindingPattern(target) || ts.isArrayBindingPattern(target))
    // an accumulator (`n = n + size(d)`) does not stand for the element
    .filter(([target, value]) => !mentions(value, new Set(bindingNames(target))));
  let changed = true;
  const add = (set, name) => {
    if (!set.has(name)) {
      set.add(name);
      changed = true;
    }
  };
  while (changed) {
    changed = false;
    for (const [target, value] of assignments) {
      if (refersToElement(value, derived, loop, names)) bindingNames(target).forEach((x) => add(derived, x));
      if (isElementValue(value, strict, loop, names)) bindingNames(target).forEach((x) => add(strict, x));
    }
  }
  return { derived, strict };
}

/** True when an `if` between the loop and `node` tests the element. */
function isUnderElementTest(node, derived, loop, names) {
  for (let p = node.parent; p && p !== loop.node; p = p.parent) {
    if (ts.isIfStatement(p) && refersToElement(p.expression, derived, loop, names)) return true;
  }
  return false;
}

/** `text = `${text}, ${d}`` grows a string; it keeps no element. */
function isStringBuild({ left, right }) {
  const value = unwrap(right);
  return ts.isTemplateExpression(value) && mentions(value, new Set([left.text]));
}

function scanLoop(loop, names, report) {
  const { derived, strict } = elementNames(loop, names);
  const declared = declaredNames(loop.node);
  const parent = loop.node.parent;
  const label = parent && ts.isLabeledStatement(parent) ? parent.label.text : null;
  const kept = [];
  let stopped = false;
  const visit = (n, nested) => {
    if (ts.isFunctionLike(n)) return;
    if (!loop.isCallback && ts.isReturnStatement(n) && n.expression && refersToElement(n.expression, derived, loop, names)) {
      report('loop-return', n);
    }
    const leaves = !loop.isCallback && ts.isBreakStatement(n) && (n.label ? n.label.text === label : !nested);
    if (leaves && isUnderElementTest(n, derived, loop, names)) {
      stopped = true;
      report('loop-break', n);
    }
    if (ts.isBinaryExpression(n) && ASSIGN_TOKENS.has(n.operatorToken.kind) && ts.isIdentifier(n.left) &&
      !declared.has(n.left.text) && !isStringBuild(n) && isElementValue(n.right, strict, loop, names)) kept.push(n);
    const inner = nested || ts.isIterationStatement(n, false) || ts.isSwitchStatement(n);
    ts.forEachChild(n, (child) => visit(child, inner));
  };
  visit(loop.body, false);
  if (!stopped) kept.forEach((n) => report('loop-assign', n));
}

// ---- picks and matcher calls ----

/** True for `(e) => e.flag` or `(e) => e.isX()`, also negated: a flag, not an identity. */
function isFlagPredicate(fn) {
  if (!fn || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) || fn.parameters.length === 0) return false;
  const param = fn.parameters[0].name;
  if (!ts.isIdentifier(param)) return false;
  let body = fn.body;
  if (ts.isBlock(body)) {
    const [only] = body.statements;
    if (body.statements.length !== 1 || !ts.isReturnStatement(only) || !only.expression) return false;
    body = only.expression;
  }
  body = unwrap(body);
  while (ts.isPrefixUnaryExpression(body) && body.operator === ts.SyntaxKind.ExclamationToken) body = unwrap(body.operand);
  const isTypeTest = ts.isCallExpression(body) && body.arguments.length === 0 && /^is[A-Z]/.test(calleeName(body) || '');
  if (isTypeTest) body = unwrap(body.expression);
  if (!ts.isPropertyAccessExpression(body)) return false;
  while (ts.isPropertyAccessExpression(body)) body = unwrap(body.expression);
  return ts.isIdentifier(body) && body.text === param.text;
}

function isPick(call, names) {
  const callee = unwrap(call.expression);
  if (!ts.isPropertyAccessExpression(callee)) return false;
  const method = callee.name.text;
  const picks = POSITION_PICKS.has(method) ||
    (PREDICATE_PICKS.has(method) && !isFlagPredicate(call.arguments[0]));
  return picks && isListing(callee.expression, names);
}

/** `const [hit] = listing` or `[hit] = listing`: the first element, taken by position. */
function isDestructuredPick(node, names) {
  if (ts.isVariableDeclaration(node) && ts.isArrayBindingPattern(node.name) && node.initializer) {
    return node.name.elements.some((e) => ts.isBindingElement(e) && !e.dotDotDotToken) && isListing(node.initializer, names);
  }
  if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return false;
  if (!ts.isArrayLiteralExpression(node.left)) return false;
  const takesOne = node.left.elements.some((e) => !ts.isSpreadElement(e) && !ts.isOmittedExpression(e));
  return takesOne && isListing(node.right, names);
}

/** Matcher names, plus any local name a variable, destructuring or import gives one. */
function matcherNames(sourceFile) {
  const found = new Set(MATCHERS);
  walk(sourceFile, (n) => {
    if (ts.isBindingElement(n) || ts.isImportSpecifier(n)) {
      if (n.propertyName && MATCHERS.has(n.propertyName.text) && ts.isIdentifier(n.name)) found.add(n.name.text);
    } else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const value = unwrap(n.initializer);
      const source = ts.isPropertyAccessExpression(value) ? value.name : value;
      if (ts.isIdentifier(source) && MATCHERS.has(source.text)) found.add(n.name.text);
    }
  });
  return found;
}

// ---- per file ----

/** The top-level units of a file, each with the symbol its hits are filed under. */
function topLevelUnits(sourceFile) {
  return sourceFile.statements.flatMap((statement) => {
    if (ts.isFunctionDeclaration(statement) && statement.name) {
      return [{ symbol: statement.name.text, node: statement }];
    }
    if (ts.isVariableStatement(statement)) {
      return statement.declarationList.declarations.map((declaration) => ({
        symbol: declaration.name.getText(sourceFile).replace(/\s+/g, ' '),
        node: declaration,
      }));
    }
    if (ts.isClassDeclaration(statement)) {
      const className = statement.name ? statement.name.text : '<class>';
      return statement.members.map((member) => ({
        symbol: `${className}.${member.name ? member.name.getText(sourceFile) : 'constructor'}`,
        node: member,
      }));
    }
    return [{ symbol: '<module>', node: statement }];
  });
}

function scanUnit({ symbol, node }, sourceFile, { matchers, constants }, hits) {
  const names = unitNames(node, constants);
  const report = (kind, n) => {
    const position = n.getStart(sourceFile);
    const found = n.getText(sourceFile).replace(/\s+/g, ' ').slice(0, 110);
    hits.set(`${position}:${kind}`, { position, record: { line: lineOf(sourceFile, position), symbol, kind, found } });
  };
  const loops = listingLoops(node, names);
  const current = new Set();
  for (const loop of loops) {
    walk(loop.node, (n) => {
      if (isCounted(n, loop, names)) current.add(n);
    });
  }
  walk(node, (n) => {
    if (ts.isCallExpression(n)) {
      if (matchers.has(calleeName(n))) report('matcher', n);
      if (isPick(n, names)) report('pick', n);
    }
    if (isDestructuredPick(n, names)) report('pick', n);
    if (ts.isElementAccessExpression(n) && !current.has(n) && isListing(n.expression, names)) report('index', n);
  });
  for (const loop of loops) scanLoop(loop, names, report);
}

function unparsableRecord(sourceFile, diagnostic) {
  return {
    line: lineOf(sourceFile, diagnostic.start),
    symbol: '<module>',
    kind: 'unparsable',
    found: ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '),
  };
}

/** Every hit in one non-owner file, in source order, before exemptions. */
function detect(text, file) {
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  if (sourceFile.parseDiagnostics.length > 0) return [unparsableRecord(sourceFile, sourceFile.parseDiagnostics[0])];
  const file_ = { matchers: matcherNames(sourceFile), constants: moduleNames(sourceFile) };
  const hits = new Map();
  for (const unit of topLevelUnits(sourceFile)) scanUnit(unit, sourceFile, file_, hits);
  return [...hits.values()].sort((a, b) => a.position - b.position).map((hit) => hit.record);
}

function toPosix(relPath) {
  return relPath.replace(/\\/g, '/');
}

function exemptionFor(record, file, exemptions) {
  if (record.kind === 'unparsable') return undefined;
  return exemptions.find((entry) => entry.file === file && entry.symbol === record.symbol && entry.kind === record.kind);
}

function findPhaseResolutionDrift(text, relPath, { exemptions = EXEMPTIONS } = {}) {
  const file = toPosix(relPath);
  if (OWNER_FILES.has(file)) return [];
  return detect(text, file).filter((record) => !exemptionFor(record, file, exemptions));
}

function scanRepo(root, { exemptions = EXEMPTIONS } = {}) {
  const used = new Set();
  let scanned = 0;
  const violations = scanTree({
    root,
    scanDirs: SCAN_DIRS,
    scanExt: SCAN_EXT,
    onFile(rel, text) {
      scanned++;
      const file = toPosix(rel);
      if (OWNER_FILES.has(file)) return [];
      return detect(text, file).flatMap((record) => {
        const exemption = exemptionFor(record, file, exemptions);
        if (!exemption) return [{ file, ...record }];
        used.add(exemption);
        return [];
      });
    },
  });
  if (scanned === 0) {
    return [{ file: 'src', symbol: '<module>', kind: 'nothing-scanned', line: 0, found: 'no source file was found under src/' }];
  }
  const stale = exemptions
    .filter((entry) => !used.has(entry))
    .map((entry) => ({ file: entry.file, symbol: entry.symbol, kind: 'stale-exemption', line: 0, found: 'the exemption matches no hit; remove it' }));
  return violations.concat(stale);
}

function main() {
  const violations = scanRepo(path.join(__dirname, '..'));
  if (violations.length === 0) {
    process.stdout.write('ok phase-resolution-drift: no single-phase lookups outside phase-locator.cts / phase-id.cts\n');
    return;
  }
  process.stderr.write('phase-resolution-drift: phase resolution outside its owner.\n');
  process.stderr.write('Use src/phase-locator.cts (`resolvePhase`, `lookupPhaseInDir`) instead of picking a phase directory here:\n');
  for (const v of violations) {
    process.stderr.write(`  ${sanitizeForReport(v.file)}:${v.line}  ${sanitizeForReport(v.symbol)}  ${v.kind}  ${sanitizeForReport(v.found)}\n`);
  }
  process.exitCode = 1;
}

if (require.main === module) main();

module.exports = { findPhaseResolutionDrift, scanRepo, main, EXEMPTIONS };
