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
// group 1: the install root the include names (`~/.claude`, `__GSD_PI_ENGINE_ROOT__`, …).
const INCLUDE = /^\s*@(\S*)\/gsd-core\/references\/gsd-run-resolver\.md\s*$/;
// group 1: the root of the quoted snippet path. Quoted so an install path with a space stays one argument.
const GUARD = /`source "([^"\n]*)\/gsd-core\/workflows\/_runtime-launcher\.snippet\.sh"`/;
const NOT_THE_MD = /\b(?:never|not) the \.md\b/i;
const NEVER_SOURCE = /never `source`/i;
const WINDOW = 2;

// `$HOME/x` in a quoted shell path is the same place as `~/x` in an include.
const sameRoot = (includeRoot, guardRoot) => guardRoot.replace(/^\$HOME(?=\/|$)/, '~') === includeRoot;

/** The 1-based line numbers of resolver includes that own no guard within WINDOW lines. */
// An HTML comment is not an instruction an agent follows, so guard text inside one does not count; the comment's
// lines stay in place (blanked) so line numbers and the two-line window are unchanged.
const withoutComments = (text) => text.replace(/<!--[\s\S]*?-->/g, (c) => c.replace(/[^\n]/g, ' '));

function unguardedIncludes(text) {
  const lines = text.split('\n');
  const guardLines = withoutComments(text).split('\n');
  const used = new Set();
  const bad = [];
  lines.forEach((line, i) => {
    const include = INCLUDE.exec(line);
    if (!include) return;
    let owned = false;
    for (let j = Math.max(0, i - WINDOW); j <= Math.min(lines.length - 1, i + WINDOW) && !owned; j += 1) {
      const guard = GUARD.exec(guardLines[j]);
      if (used.has(j) || !guard || !NOT_THE_MD.test(guardLines[j]) || !sameRoot(include[1], guard[1])) continue;
      used.add(j);
      owned = true;
    }
    if (!owned) bad.push(i + 1);
  });
  return bad;
}

module.exports = {
  id: 'resolver-include-never-source',
  issue: '#6905',
  check(ctx) {
    ctx.exists(SNIPPET, 'the guard sends agents to source the launcher snippet, so it must ship');
    ctx.doc(RESOLVER)
      .has(NEVER_SOURCE, 'the resolver reference must say never to source it')
      .has(GUARD, 'the resolver reference must name the snippet to source instead, quoted');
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
