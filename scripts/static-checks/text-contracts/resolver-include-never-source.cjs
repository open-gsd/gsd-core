'use strict';

// Subagents turn a bare `@…/references/gsd-run-resolver.md` include into `source …/gsd-run-resolver.md` (#6905): an
// installed agent keeps the include as a literal line, so the agent sees a path, not the block. Sourced as shell, the
// Markdown's code fence runs a bare `bash` that waits on stdin, so the call hangs, and `gsd_run` never reaches the
// caller's shell. So every resolver include in shipped Markdown owns a guard within two lines: the quoted
// `source "<same root>/gsd-core/workflows/_runtime-launcher.snippet.sh"` that does define `gsd_run`, on a line that
// says "never/not the .md". One guard serves one include. The reference itself says never to source it and names the
// snippet, and the snippet ships.

const RESOLVER = 'gsd-core/references/gsd-run-resolver.md';
const SNIPPET = 'gsd-core/workflows/_runtime-launcher.snippet.sh';
// The shipped Markdown roots: agents and their Pi copies, workflows and references, commands, both skill trees and
// capability prompt fragments.
const ROOTS = ['agents', 'capabilities', 'commands/gsd', 'gsd-core', 'pi/package-agents', 'pi/package-skills', 'skills'];
// group 1: the install root the include names (`~/.claude`, `__GSD_PI_ENGINE_ROOT__`, …); undefined for a rootless
// `@gsd-core/…` include, which two workflows already use for other references.
const INCLUDE = /^\s*@(?:(\S*)\/)?gsd-core\/references\/gsd-run-resolver\.md\s*$/;
// group 1: the root of the quoted snippet path, if any. Quoted so an install path with a space stays one argument;
// backticks around it are optional.
const GUARD = /\bsource "(?:([^"\n]*)\/)?gsd-core\/workflows\/_runtime-launcher\.snippet\.sh"/;
const NOT_THE_MD = /\b(?:never|not) the \.md\b/i;
const NEVER_SOURCE = /never `source`/i;
// The reference's first defence: an HTML comment that is not valid shell, so `source` stops at a syntax error there.
const STOP_COMMENT = /^<!--.*\bnever source this file\b.*-->\s*$/i;
const WINDOW = 2;

// A quoted shell path names the same place as an include when, with each `${VAR:-default}` read as its default
// (innermost first, so `${A:-${B:-$HOME/x}}` works) and `$HOME` read as `~`, it is the include's root.
function shellRoot(root) {
  let out = root;
  for (let prev; prev !== out;) {
    prev = out;
    out = out.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*:-([^{}]*)\}/g, '$1');
  }
  return out.replace(/^\$HOME(?=\/|$)/, '~');
}
const sameRoot = (includeRoot = '', guardRoot = '') => shellRoot(guardRoot) === includeRoot;

// An HTML comment is not an instruction an agent follows, so guard text inside one does not count; the comment's
// lines stay in place (blanked) so line numbers and the two-line window are unchanged.
const withoutComments = (text) => text.replace(/<!--[\s\S]*?-->/g, (c) => c.replace(/[^\n]/g, ' '));

/**
 * The 1-based line numbers of resolver includes that own no guard within WINDOW lines.
 * Each include takes its nearest free guard: pairs are matched shortest distance first, and at equal distance a
 * guard after its include (the shipped layout) before one above it. So when one guard of several packed pairs is
 * removed, the include whose guard went is the one reported, not a neighbour whose guard it would otherwise borrow.
 */
function unguardedIncludes(text) {
  const lines = text.split('\n');
  const guardLines = withoutComments(text).split('\n');
  const includes = [];
  const guards = [];
  lines.forEach((line, i) => {
    const include = INCLUDE.exec(line);
    if (include) includes.push({ line: i, root: include[1] });
    const guard = GUARD.exec(guardLines[i]);
    if (guard && NOT_THE_MD.test(guardLines[i])) guards.push({ line: i, root: guard[1] });
  });
  const pairs = [];
  for (const include of includes) {
    for (const guard of guards) {
      const distance = Math.abs(guard.line - include.line);
      if (distance <= WINDOW && sameRoot(include.root, guard.root)) pairs.push({ include, guard, distance, above: guard.line < include.line });
    }
  }
  pairs.sort((a, b) => a.distance - b.distance || a.above - b.above || a.include.line - b.include.line);
  const owned = new Set();
  const used = new Set();
  for (const { include, guard } of pairs) {
    if (owned.has(include) || used.has(guard)) continue;
    owned.add(include);
    used.add(guard);
  }
  return includes.filter((include) => !owned.has(include)).map((include) => include.line + 1);
}

module.exports = {
  id: 'resolver-include-never-source',
  issue: '#6905',
  check(ctx) {
    ctx.exists(SNIPPET, 'the guard sends agents to source the launcher snippet, so it must ship');
    // The prose checks read the reference with its HTML comments blanked: text an agent is not shown does not count.
    ctx.doc(RESOLVER)
      .satisfies((text) => NEVER_SOURCE.test(withoutComments(text)) || 'not said outside an HTML comment',
        'the resolver reference must say never to source it')
      .satisfies((text) => GUARD.test(withoutComments(text)) || 'not named outside an HTML comment',
        'the resolver reference must name the snippet to source instead, quoted')
      .satisfies((text) => {
        const lines = text.split('\n');
        const comment = lines.findIndex((line) => STOP_COMMENT.test(line));
        const fence = lines.findIndex((line) => line.startsWith('```'));
        return (comment !== -1 && (fence === -1 || comment < fence)) || 'no never-source HTML comment before the first code fence';
      }, 'a `source` of the reference must stop at its never-source HTML comment, which must sit above the first code fence');
    // The scan must see an include #6905 was about, so a pattern that matches nothing cannot pass.
    ctx.doc('agents/gsd-executor.md')
      .satisfies((text) => text.split('\n').some((line) => INCLUDE.test(line)) || 'no resolver include found',
        'the executor include the scan is meant to cover must be found');
    for (const root of ROOTS) {
      for (const rel of ctx.list(root, '.md', 'the shipped Markdown is what the resolver-include scan covers')) {
        ctx.doc(rel).satisfies((text) => {
          const bad = unguardedIncludes(text);
          return bad.length === 0 || `unguarded include at line ${bad.join(', ')}`;
        }, 'every resolver include needs its own guard within two lines: the quoted snippet source and "never the .md"');
      }
    }
  },
};
