#!/usr/bin/env node
'use strict';

/**
 * Drift guard for single-phase resolution (#7254, ADR-7241). `src/phase-locator.cts` owns
 * "which directory is phase N" and `src/phase-id.cts` owns the matcher; both are exempt.
 * Elsewhere it reports, per enclosing function, variable or class method: a matcher call
 * (`matcher`); one element taken from a listing of `phases/`, `milestones/*-phases` or an
 * enumeration owner's result (`pick`, `index`); a loop over such a listing that stops on
 * an element (`loop-return`, `loop-break`); and a file with syntax errors (`unparsable`).
 * Out of scope: enumeration, sweeps, and the files inside one phase directory. A `find`
 * whose predicate only reads a property asks about a flag, so it is not reported.
 * Exemptions are for pairings and sweeps that need the matcher. Each names one function
 * with a reason, and one that matches nothing fails.
 * Known limits: only `src/` is scanned; a listing handed to another function is not
 * followed; workflow Markdown is not covered.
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
const CHAIN_METHODS = new Set(['filter', 'map', 'flatMap', 'sort', 'toSorted', 'slice', 'reverse', 'toReversed', 'concat', 'values', 'from']);
const PREDICATE_PICKS = new Set(['find', 'findLast', 'findIndex', 'findLastIndex']);
const POSITION_PICKS = new Set(['at', 'shift', 'pop']);

const EXEMPTIONS = Object.freeze([
  {
    file: 'src/health-diagnostic-rules/roadmap-disk-consistency.cts',
    symbol: 'dirsForPhase',
    reason: 'It pairs every declared phase with its directories.',
  },
  {
    file: 'src/health-diagnostic-rules/state-consistency.cts',
    symbol: 'RULE_W026',
    reason: 'It pairs every declared phase with its directory.',
  },
  {
    file: 'src/milestone.cts',
    symbol: 'cmdMilestoneComplete',
    reason: 'It pairs every declared phase with its directory.',
  },
  {
    file: 'src/roadmap.cts',
    symbol: 'collectAnalyzePhases',
    reason: 'It pairs every declared phase with its directory.',
  },
  {
    file: 'src/roadmap.cts',
    symbol: 'cmdRoadmapAnalyze',
    reason: 'It pairs every declared phase with its directory.',
  },
  {
    file: 'src/phase.cts',
    symbol: 'readerResolvableBracketDirectoryPhaseNumber',
    reason: 'A sweep asks it of each directory whether the reader resolves that directory.',
  },
  {
    file: 'src/phase.cts',
    symbol: 'bracketPhaseOwnSubphases',
    reason: 'It sweeps the directories and asks of each whether the reader resolves it.',
  },
  {
    file: 'src/phase.cts',
    symbol: 'legacySpellingsEntangledWithBracketRemoval',
    reason: 'It sweeps the directories and asks of each whether the reader resolves it.',
  },
  {
    file: 'src/phase.cts',
    symbol: 'legacyOnlyBracketRemovalTarget',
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

function isPhasesRootJoin(call, names) {
  const args = call.arguments;
  if (args.length === 0) return false;
  if (args.length === 1) return isPhasesRoot(args[0], names);
  const last = args[args.length - 1];
  const text = literalText(last);
  if (text !== null && /(^|\/)(phases|milestones)$|-phases$/.test(text)) return true;
  if (ts.isTemplateExpression(last) && last.templateSpans[last.templateSpans.length - 1].literal.text.endsWith('-phases')) return true;
  return isMilestonesDir(args[0], names);
}

function isPhasesRoot(expr, names) {
  const e = unwrap(expr);
  if (!e) return false;
  if (ts.isIdentifier(e)) return e.text === 'phasesDir' || names.roots.has(e.text) || isMilestonesDir(e, names);
  if (ts.isPropertyAccessExpression(e)) return e.name.text === 'phases' || e.name.text === 'phasesDir';
  return isPathJoin(e) && isPhasesRootJoin(e, names);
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
  if (!isPattern || !isListing(init, names)) return [];
  const elements = ts.isObjectBindingPattern(target) ? target.elements : target.properties;
  return Array.from(elements, destructuredPair)
    .filter(([key, bound]) => bound && (key === 'value' || key === 'targets'))
    .map(([, bound]) => [names.lists, bound]);
}

function trackNames(node) {
  const names = { roots: new Set(), milestones: new Set(), lists: new Set() };
  const assignments = collectAssignments(node);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [target, init] of assignments) {
      for (const [set, name] of marksFrom(target, init, names)) {
        if (!set.has(name)) {
          set.add(name);
          changed = true;
        }
      }
    }
  }
  return names;
}

// ---- loops over a listing ----

function bindingNames(name) {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.filter(ts.isBindingElement).flatMap((element) => bindingNames(element.name));
}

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

/** The loop variable and every name in the loop body derived from it. */
function loopElementNames(loop) {
  const init = loop.initializer;
  const names = new Set();
  if (ts.isVariableDeclarationList(init)) {
    for (const declaration of init.declarations) bindingNames(declaration.name).forEach((x) => names.add(x));
  } else if (ts.isIdentifier(init)) {
    names.add(init.text);
  }
  const assignments = collectAssignments(loop.statement)
    .filter(([target]) => ts.isIdentifier(target) || ts.isObjectBindingPattern(target) || ts.isArrayBindingPattern(target));
  let changed = true;
  while (changed) {
    changed = false;
    for (const [target, value] of assignments) {
      if (!mentions(value, names)) continue;
      for (const name of bindingNames(target)) {
        if (!names.has(name)) {
          names.add(name);
          changed = true;
        }
      }
    }
  }
  return names;
}

function scanLoop(loop, report) {
  const names = loopElementNames(loop);
  const label = loop.parent && ts.isLabeledStatement(loop.parent) ? loop.parent.label.text : null;
  const visit = (n, nested) => {
    if (ts.isFunctionLike(n)) return;
    if (ts.isReturnStatement(n) && n.expression && mentions(n.expression, names)) report('loop-return', n);
    if (ts.isBreakStatement(n) && (n.label ? n.label.text === label : !nested)) report('loop-break', n);
    const inner = nested || ts.isIterationStatement(n, false) || ts.isSwitchStatement(n);
    ts.forEachChild(n, (child) => visit(child, inner));
  };
  visit(loop.statement, false);
}

// ---- picks and matcher calls ----

/** True for `(e) => e.flag`, also negated: it asks about a flag, not an identity. */
function isPropertyReadPredicate(fn) {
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
  if (!ts.isPropertyAccessExpression(body)) return false;
  while (ts.isPropertyAccessExpression(body)) body = unwrap(body.expression);
  return ts.isIdentifier(body) && body.text === param.text;
}

function isPick(call, names) {
  const callee = unwrap(call.expression);
  if (!ts.isPropertyAccessExpression(callee)) return false;
  const method = callee.name.text;
  const picks = POSITION_PICKS.has(method) ||
    (PREDICATE_PICKS.has(method) && !isPropertyReadPredicate(call.arguments[0]));
  return picks && isListing(callee.expression, names);
}

/** Matcher names, plus any local name a destructuring or import gives one of them. */
function matcherNames(sourceFile) {
  const found = new Set(MATCHERS);
  walk(sourceFile, (n) => {
    if (!ts.isBindingElement(n) && !ts.isImportSpecifier(n)) return;
    if (n.propertyName && MATCHERS.has(n.propertyName.text) && ts.isIdentifier(n.name)) found.add(n.name.text);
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

function scanUnit({ symbol, node }, sourceFile, matchers, hits) {
  const names = trackNames(node);
  const report = (kind, n) => {
    const position = n.getStart(sourceFile);
    const found = n.getText(sourceFile).replace(/\s+/g, ' ').slice(0, 110);
    hits.push({ position, record: { line: lineOf(sourceFile, position), symbol, kind, found } });
  };
  walk(node, (n) => {
    if (ts.isCallExpression(n)) {
      if (matchers.has(calleeName(n))) report('matcher', n);
      if (isPick(n, names)) report('pick', n);
    }
    if (ts.isElementAccessExpression(n) && isListing(n.expression, names)) report('index', n);
    if (ts.isForOfStatement(n) && isListing(n.expression, names)) scanLoop(n, report);
  });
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
  const matchers = matcherNames(sourceFile);
  const hits = [];
  for (const unit of topLevelUnits(sourceFile)) scanUnit(unit, sourceFile, matchers, hits);
  return hits.sort((a, b) => a.position - b.position).map((hit) => hit.record);
}

function toPosix(relPath) {
  return relPath.replace(/\\/g, '/');
}

function exemptionFor(record, file, exemptions) {
  if (record.kind === 'unparsable') return undefined;
  return exemptions.find((entry) => entry.file === file && entry.symbol === record.symbol);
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
