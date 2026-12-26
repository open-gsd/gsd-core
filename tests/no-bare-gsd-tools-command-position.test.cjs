// allow-test-rule: source-text-is-the-product (#2751)
'use strict';

// Regression guard for #2751: agents/*.md and gsd-core/workflows/*.md must not
// instruct an agent to invoke a BARE `gsd-tools <verb> <args>` command. The bare
// word fails with "command not found" on a shim-only install (no `gsd-tools`
// binary on PATH) — every such instruction must use the `gsd_run` resolver the
// same files already define. #725 fixed this only for the Codex install-
// conversion pipeline; the Claude-facing SOURCE shipped the bare calls verbatim
// until #2751 normalized them. #4995 extends this to skills/*/SKILL.md, the
// generated Claude Code plugin-skill mirror of commands/gsd/*.md — see the
// SCAN_DIRS comment below for why it was excluded before and is not anymore.
//
// A pure regex cannot perfectly distinguish an imperative ("Use `gsd-tools query
// commit` to commit") from a descriptive mention ("`gsd-tools query commit`
// returns an envelope") — both contain the same command phrase. So this guard
// scans for `gsd-tools <verb> <arg>` (the operative shape — a verb followed by
// its arguments) and subtracts a documented ALLOWLIST of known descriptive
// mentions that NAME the command without instructing literal invocation. Any
// site NOT in the allowlist is a new operative bare call and fails the gate.
//
// Verb coverage is derived LIVE from the gsd-tools host-command router
// (`gsd-core/bin/gsd-tools.cjs`) by reading the `'verb': routeHandler` / `verb:
// routeHandler` entries. This is deliberate — the original #2751 guard used a
// hand-maintained 6-verb list that silently false-passed `verify-summary` (the
// `verify` branch matched the prefix, then died on the hyphen), and missed
// `windows`, `worktree`, `smart-entry`, and `quick-tasks-append` entirely.
// Deriving the set from the router means a new verb registered there is covered
// here the moment it lands — no second list to keep in sync.
//
// Source-text guard: the deployed contract IS the markdown text the runtime
// loads. Scans FULL file text (the real hits lived in inline prose/table cells,
// not fenced bash blocks).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const ROUTER_PATH = path.join(ROOT, 'gsd-core', 'bin', 'gsd-tools.cjs');
// #3809 widened this from agents/ + workflows/ to include gsd-core/references/,
// which was carrying 37 bare calls the guard simply never looked at.
//
// commands/ is deliberately NOT here, and that is a finding rather than an
// oversight. Its files cannot use the shared launcher the way workflows and agents
// do: tests/graphify-visualization.test.cjs extracts individual Step-3 shell chains
// and runs them standalone, so each fenced block needs its OWN preamble —
// graphify.md carries five on purpose, and collapsing them to one produces
// `gsd_run: command not found` (exit 127). tests/gsd-tools-path-refs.test.cjs
// (#1766) separately pins commands/gsd/workstreams.md to the literal string
// `gsd-tools query workstream.list`. Bringing commands/ under this guard therefore
// needs those two contracts reconciled first; it is not a scan-set widening.
//
// skills/ WAS excluded on the theory that "it is generated from commands/ ...
// so guarding the source guards both, and scanning the mirror would
// double-report every future offender" (#2751/#3809). That theory doesn't
// hold: commands/ was reverted back OUT of this guard's scan set (see above),
// so nothing was guarding the skills/ source, and scripts/gen-plugin-skills.cjs
// performed no bare-command rewrite of its own — 11 sites across 4 files
// (workstreams.md, quick.md, review-backlog.md, config.md) shipped bare
// `gsd-tools` straight into skills/*/SKILL.md unseen (#4995). gen-plugin-skills.cjs
// now rewrites bare gsd-tools -> gsd_run (+ resolver preamble in fenced blocks)
// at generation time, the same way the Codex conversion pipeline (#725) rewrites
// its own generated artifact rather than the shared source, so skills/ is
// included here directly rather than relying on the (never-guarded) source.
const SCAN_DIRS = [
  'agents',
  path.join('gsd-core', 'workflows'),
  path.join('gsd-core', 'references'),
  'skills',
];

// Derive the verb set the bare-call guard matches against. Most top-level
// verbs live in the host-command router table (`HOST_COMMAND_ROUTERS`, ~70
// entries, exported by gsd-tools.cjs for exactly this kind of test); this
// reads that real exported object directly so new router verbs are covered
// the moment they land. A handful of verbs are dispatched as FAMILIES (their
// own `command === 'verb'` arm, not a route-table entry): `query` (line
// ~2876), `intel`, `verify`, and `graphify`. These are stable, documented
// families, so they are supplemented explicitly here rather than parsed from
// the help string (whose prose mixes real verbs with English words like
// "for"/"output"/"working", producing noise). If a family verb is ever
// promoted into the route table the union dedupes harmlessly; if a NEW
// family verb is added it must be added here.
//
// Sorted longest-first so a hyphenated verb (`verify-summary`) is preferred over
// its prefix (`verify`) — the exact ordering bug that let `verify-summary` slip
// past a fixed 6-verb list during the first #2751 pass.
const FAMILY_DISPATCHED_VERBS = ['query', 'intel', 'verify', 'graphify'];
function readRouterVerbs() {
  const { HOST_COMMAND_ROUTERS } = require(ROUTER_PATH);
  const verbs = new Set(FAMILY_DISPATCHED_VERBS);
  for (const verb of Object.keys(HOST_COMMAND_ROUTERS)) verbs.add(verb);
  return [...verbs].sort((a, b) => b.length - a.length);
}

const VERBS = readRouterVerbs();

// Operative shape: `gsd-tools <known-verb>` followed by whitespace and a real
// argument (the verb is NOT the close of a code span — there is a real arg
// after it). Restricting to KNOWN verbs (vs any `[a-z-]+` token) avoids
// false-flagging English prose like "gsd-tools through the ...".
const BARE_COMMAND_RE = new RegExp(
  String.raw`(?:^|[^./A-Za-z0-9_-])gsd-tools\s+(` + VERBS.join('|') + String.raw`)\s+[^\s` + '`' + String.raw`]`
);

// Lines that legitimately embed `gsd-tools <verb> <arg>` but are descriptive, not
// command-position: they NAME the command (in prose / parenthetical examples /
// return-envelope descriptions) rather than instructing an agent to run the bare
// word. Keyed `file:line` so a rewording that moves the mention forces a conscious
// allowlist update rather than silently passing.
//
// Each entry MUST carry a one-line reason; the test prints the allowlist on
// failure so a reviewer can see exactly what is sanctioned.
const PROSE_ALLOWLIST = [
  { file: 'agents/gsd-executor.md', line: 813, reason: 'describes the SDK return envelope of `gsd-tools query commit`; not an instruction to run the bare word (#6388 shifted it from 805 to 803: the state.load block above became a two-line reference to the STATE.md section reads, then to 804: load_project_state gained the line that starts its shell with the prompt\'s workstream line; #4944 moved the requirements gate above; #4649 shifted it from 839: the project-skills block lost its `rules/*.md` line above it; #5861 shifted it from 836: the scoped-path sweep added two lines above it in the Step 7 write fence; #5221 shifted it from 832: the ROADMAP write moved above the STATE writes; #4670 shifted it from 823; #4834 shifted it from 825: the delegation @-include replaced the inline preamble above it; #4763 shifted it from 826: the decision loop gained its --phase line above; #4799 shifted it from 828: Step 0 gained the sequential literal above, the mention is unchanged; #6658 shifted it from 804; #7268 shifted it from 810: the actuals block gained its `basis:` line above it; #7392 shifted it from 811: the record-session fence gained its `Blocked at` line above it; #6905 shifted it from 812: the never-source guard line was added under the resolver include above it)' },
  { file: 'agents/gsd-phase-researcher.md', line: 33, reason: 'package-legitimacy provenance rule names the command as the source of an OK verdict; descriptive' },
  { file: 'agents/gsd-roadmapper.md', line: 715, reason: 'parenthetical "e.g." naming SDK queries a user *could* run; not an agent instruction (#4649 shifted it from 672: the inline project-skills steps were replaced by the shared include above it; #4134 shifted it from 647: the H1 template section added above moved the line, the mention is unchanged; #5859 shifted it from 660: the Step 7 write-targets paragraph and target variables were added above it; #6507 shifted it from 670: the Depends-on machine-read guidance sentence was added above it; #6709 shifted it from 666: the no-numbering-mode prompt line was added above it; #6696 shifted it from 667: the new-milestone and ingest spawn lines and the <modes> block were added above it); #7525 shifted it from 703: the config-get step replaced the line that sent the agent to the config file; #6905 shifted it from 714: the never-source guard line was added under the resolver include above it' },
  { file: 'agents/gsd-intel-updater.md', line: 34, reason: 'cross-platform note names the `gsd-tools intel <subcommand>` CLI surface descriptively ("CLI invocations go through..."); not an agent instruction (#4649 shifted it from 40: the inline project-skills steps were replaced by the shared include above it)' },
  { file: 'gsd-core/workflows/execute-plan.md', line: 431, reason: 'describes the downstream SDK validation step (`validated downstream by ...`); names the mechanism, does not instruct the agent to type it (#7392 shifted it from 435: identify_plan lost its file-listing fence above it;#4834 shifted it from 419: the delegation @-include replaced the inline preamble above it, the mention is unchanged; #4772 shifted it from 420: the init fence gained a --ws parse line above, the mention is unchanged; #5143 shifted it from 421: each shell fence that reads the typed text gained the four-line argument capture block, the mention is unchanged); #5996 shifted it from 425: the #2517 omit-model marker block was added above it; #6388 shifted it from 431: init_context gained the include of the STATE.md section reads above it; #6724 shifted it from 433: init_context\'s init fence gained the MILESTONE_VERSION binding above it; #6658 shifted it from 434: segment_execution gained the coverage self-check line above it); #7525 shifted it from 429: the config-get lines for mode and its gate were added above it; #6905 shifted it from 430: the never-source guard line was added under the resolver include above it' },
  // #4407: .compact.md variant siblings carry the same descriptive prose as
  // their already-allowlisted canonical line above, at a different line
  // number in a different file.
  { file: 'agents/gsd-intel-updater.compact.md', line: 33, reason: 'compact variant of the already-allowlisted gsd-intel-updater.md:34 cross-platform note; same descriptive mention (#4649 shifted it from 32: the one-line project-skills sentence became an include plus an application line above it)' },
  { file: 'agents/gsd-roadmapper.compact.md', line: 402, reason: 'compact variant of the already-allowlisted gsd-roadmapper.md:714 parenthetical; same descriptive mention (#4649 shifted it from 365: the inline project-skills steps were replaced by the shared include above it; #5859 shifted it from 363: the Step 7 write-targets paragraph was added above it; #6507 re-pointed the cross-ref from 670: the canonical mention moved when the Depends-on guidance sentence was added above it; #6696 shifted it from 362: the new-milestone and ingest spawn lines and the <modes> block were added above it); #7525 shifted it from 391: the config-get step replaced the line that sent the agent to the config file; #6905 shifted it from 401: the never-source guard line was added under the resolver include above it' },
  // #4995: skills/*/SKILL.md is generated from commands/gsd/*.md and now
  // scanned directly (see SCAN_DIRS comment above). These 10 sites are
  // descriptive mentions carried over unchanged from their commands/gsd/
  // source -- none instruct an agent to run the bare word; the census in
  // #4995 itself identified 8 of them as prose-only, and this widened guard
  // additionally caught 2 more of the same shape (gsd-config's routing
  // TABLE row and gsd-graphify's MVP-mode parenthetical) that the issue's
  // manual grep methodology did not surface.
  { file: 'skills/gsd-autonomous/SKILL.md', line: 49, reason: 'parenthetical naming init-command examples ("resolved inside the workflow using..."); not an instruction to run the bare word (#4780 shifted it from 44: the standing <arguments> block was added above it, the mention is unchanged)' },
  { file: 'skills/gsd-code-review/SKILL.md', line: 50, reason: 'describes how context files are resolved inside the workflow and delegated via <required_reading>; descriptive, not an instruction (#4780 shifted it from 45: the standing <arguments> block was added above it)' },
  { file: 'skills/gsd-config/SKILL.md', line: 35, reason: 'routing TABLE cell naming which SDK query a flag maps to, one row above the real operative site (already fixed to gsd_run); descriptive reference, not an instruction (#4780 shifted it from 31: the standing <arguments> block was added above it)' },
  { file: 'skills/gsd-execute-phase/SKILL.md', line: 65, reason: 'describes how context files are resolved inside the workflow; descriptive, not an instruction (#4780 shifted it from 58: the standing <arguments> block was added above it; #6451 shifted it from 63: the --force-mvp-gate flag entries were added above it)' },
  { file: 'skills/gsd-graphify/SKILL.md', line: 202, reason: 'parenthetical naming how MVP-mode is resolved ("resolved via..."); descriptive, not an instruction. gsd-graphify keeps its own load-bearing per-block gsd_run definitions (tests/graphify-visualization.test.cjs extracts and runs each block standalone) and is intentionally NOT one of the #4995 BARE_GSD_TOOLS_STEMS rewrite targets' },
  { file: 'skills/gsd-health/SKILL.md', line: 21, reason: 'describes what the workflow calls internally ("calls `gsd-tools query validate.context`"); descriptive, not an instruction (#4780 shifted it from 16: the standing <arguments> block was added above it)' },
  { file: 'skills/gsd-manager/SKILL.md', line: 41, reason: 'parenthetical naming an init-command example; descriptive, not an instruction (#4780 shifted it from 36: the standing <arguments> block was added above it)' },
  { file: 'skills/gsd-next/SKILL.md', line: 21, reason: 'describes what the launcher reads internally ("reads project + workflow state via `gsd-tools smart-entry --json`"); descriptive, not an instruction (#4780 shifted it from 16: the standing <arguments> block was added above it)' },
  { file: 'skills/gsd-quick-batch/SKILL.md', line: 116, reason: 'security note naming which query fields are read; descriptive, not an instruction (#4780 shifted it from 104: the standing <arguments> block and the stdin heredoc fence were added above it)' },
  { file: 'skills/gsd-workstreams/SKILL.md', line: 70, reason: 'describes formatting the JSON output "from gsd-tools query"; descriptive, not an instruction (the 6 real operative sites above it in this same file are the ones #4995 fixed to gsd_run)' },
];

// Resolver-snippet definition lines / probes that must never be flagged. A line
// is a resolver/probe definition when it assigns the shim name, probes PATH, or
// assigns GSD_TOOLS / defines the gsd_run function — NOT merely when it contains
// the substring `gsd-tools.cjs` (which would blanket-exempt any prose that
// happens to name the file).
const EXCLUSION_RE = /_GSD_SHIM_NAME\s*=|command -v gsd-tools|\bGSD_TOOLS\s*=|gsd_run\s*\(\)\s*\{/;

function collectMdFiles(dir) {
  const results = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return results; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectMdFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      results.push(full);
    }
  }
  return results;
}

function findBareCommandPositionCalls() {
  const offenders = [];
  for (const scanDir of SCAN_DIRS) {
    const abs = path.join(ROOT, scanDir);
    for (const file of collectMdFiles(abs)) {
      // Normalize to forward slashes so the file:line PROSE_ALLOWLIST keys match
      // identically on every OS — path.relative() returns backslash separators on
      // Windows, which would defeat the allowlist lookup and false-flag the 6
      // descriptive mentions (#2751 Windows CI failure).
      const rel = path.relative(ROOT, file).split(path.sep).join('/');
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (EXCLUSION_RE.test(line)) continue;
        const match = line.match(BARE_COMMAND_RE);
        if (!match) continue;
        const loc = `${rel}:${i + 1}`;
        const allowed = PROSE_ALLOWLIST.find((a) => a.file === rel && a.line === i + 1);
        if (allowed) continue;
        offenders.push({ loc, verb: match[1], text: line.trim() });
      }
    }
  }
  return offenders;
}

test('verb set was derived from the router (guards against a silent extraction regression)', () => {
  // If the router is refactored so the `routeHandler` pattern no longer matches,
  // VERBS would be empty and the bare-call guard below would false-pass
  // everything. Sanity-bound it: a healthy router exposes many host verbs.
  assert.ok(
    VERBS.length > 40,
    `Expected to derive >40 verbs from ${path.relative(ROOT, ROUTER_PATH)}, got ${VERBS.length}. ` +
      'If the router table changed shape, update readRouterVerbs() so the guard keeps coverage.'
  );
  // Longest-first ordering is what lets verify-summary win over verify.
  const sample = ['verify-summary', 'verify', 'query', 'intel', 'graphify', 'windows', 'worktree', 'smart-entry', 'commit', 'check'];
  for (const v of sample) {
    assert.ok(VERBS.includes(v), `expected verb '${v}' in derived set (router/family drift?)`);
  }
});

test('no command-position bare gsd-tools <verb> survives in agents/, workflows/, references/, or skills/ (#2751, #4995)', () => {
  const offenders = findBareCommandPositionCalls();
  assert.strictEqual(
    offenders.length,
    0,
    'Bare `gsd-tools <verb> <args>` command-position calls must use the `gsd_run` ' +
      'resolver (they fail with "command not found" on a shim-only install — #2751, #4995). ' +
      `Found ${offenders.length} offender(s):\n` +
      offenders.map((o) => `  ${o.loc} [${o.verb}] ${o.text}`).join('\n') +
      '\n\nIf a hit is a descriptive prose mention (not an instruction to run the bare ' +
      'word), add it to PROSE_ALLOWLIST in this test with a reason.'
  );
});

test('every PROSE_ALLOWLIST entry still matches a real gsd-tools mention (no stale allowlist entries)', () => {
  // An allowlist entry that no longer matches anything is stale — it was either
  // fixed (remove it) or the line moved (update it). Either way it must not linger.
  const stale = [];
  for (const entry of PROSE_ALLOWLIST) {
    const file = path.join(ROOT, entry.file);
    let lines;
    try { lines = fs.readFileSync(file, 'utf8').split(/\r?\n/); } catch (e) {
      stale.push({ ...entry, problem: 'file missing' });
      continue;
    }
    const line = lines[entry.line - 1];
    if (!line || !BARE_COMMAND_RE.test(line) || EXCLUSION_RE.test(line)) {
      stale.push({ ...entry, problem: 'line no longer matches a bare gsd-tools mention', actual: line ? line.trim() : '(line absent)' });
    }
  }
  assert.strictEqual(
    stale.length,
    0,
    'PROSE_ALLOWLIST has stale entries (the mentioned line no longer carries a bare ' +
      '`gsd-tools <verb> <arg>` mention). Remove or update them:\n' +
      stale.map((s) => `  ${s.file}:${s.line} — ${s.problem}${s.actual ? ` (actual: ${s.actual.slice(0, 80)})` : ''}`).join('\n')
  );
});
