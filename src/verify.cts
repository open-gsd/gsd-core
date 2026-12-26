/**
 * Verify — Verification suite, consistency, and health validation
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/verify.cjs collapsed to
 * a TypeScript source of truth, compiled by tsc to a gitignored .cjs at the
 * same require() path. Behaviour preserved byte-for-behaviour; only types are added.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { textEncodingError } from './validate.cjs';
import { tryWithinRootLexical } from './security.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- planning-workspace.cjs is an export= CommonJS module
import planningWorkspace = require('./planning-workspace.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- frontmatter.cjs is an export= CommonJS module
import frontmatterMod = require('./frontmatter.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- state.cjs is an export= CommonJS module
import stateMod = require('./state.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- model-profiles.cjs is an export= CommonJS module
import modelProfilesMod = require('./model-profiles.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- core-utils.cjs is an export= CommonJS module
import coreUtilsMod = require('./core-utils.cjs');
const { findOrphanSummaries } = coreUtilsMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- plan-scan.cjs is an export= CommonJS module (#7392)
import planScanMod = require('./plan-scan.cjs');
import { execGit, execArgvQuarantined, platformReadSync as safeReadFile } from './shell-command-projection.cjs';
import { readOnlyGitEnv } from './read-only-git-env.cjs';
import { tryWithinRoot } from './security.cjs';
import { formatGsdSlash, resolveRuntime } from './runtime-slash.cjs';
import { detectSchemaFiles } from './schema-detect.cjs';
import { extractTaggedBlocks, stripFencedCode, stripInlineCode, stripTaggedBlocks } from './markdown-sectionizer.cjs';
import { scanBaselineNotation, parseCriteriaAllowMarkers } from './criterion-baseline.cjs';
import { replayBaselineCriteria, REPLAY_LIMITS, type ReplayReport } from './criterion-replay.cjs';
import { compileUserPattern, MAX_USER_PATTERN_LEN } from './pattern.cjs';
import { declareGateExit } from './gate-exit.cjs';
import type { GateExitMode } from './gate-exit.cjs';
import { readPlanScanEvidence, readPlanSetEvidence, statEvidence, evidenceFound, evidenceNone, evidenceFromError } from './gate-evidence.cjs';
import type { Evidence } from './gate-evidence.cjs';
import { gateVerdict, gateUnreadable } from './gate-verdict.cjs';
import type { GateVerdict } from './gate-verdict.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- agent-install-check.cjs is an export= CommonJS module
import agentInstallCheck = require('./agent-install-check.cjs');
const { checkAgentsInstalled, checkCodexModelPosture, checkCodexSandboxPosture } = agentInstallCheck;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import ioMod = require('./io.cjs');
const { output, error } = ioMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import phaseLocatorMod = require('./phase-locator.cjs');
const { phaseDirectoryOptions, findPhaseInternal } = phaseLocatorMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
import roadmapParserMod = require('./roadmap-parser.cjs');
const { stripShippedMilestones } = roadmapParserMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- health-diagnostic.cjs is an export= CommonJS module
import healthDiagnosticMod = require('./health-diagnostic.cjs');
const { SEVERITY: HEALTH_SEVERITY, REMEDY_ACTION, REMEDY_RISK, evaluateRules, evaluateConsistencyRules, applyRepairs } = healthDiagnosticMod;
type HealthDiagnostic = healthDiagnosticMod.Diagnostic;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- planning-snapshot.cjs is an export= CommonJS module
import planningSnapshotMod = require('./planning-snapshot.cjs');
const { buildPlanningSnapshot } = planningSnapshotMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- onboard-projection.cjs is an export= CommonJS module
import onboardProjectionMod = require('./onboard-projection.cjs');
const { REQUIRED_CODEBASE_MAP_FILES, codebaseMapInForce } = onboardProjectionMod;
import { realClock } from './clock.cjs';
import { requireProjectContext, type ProjectContext } from './project-context.cjs';

const { planningDir, projectConfigPath, withConfigFileLock, withPlanningLock } = planningWorkspace;
const { extractFrontmatter, parseMustHavesBlock, PLAN_REQUIRED_FIELDS } = frontmatterMod;
const { readStateHeadFreshness } = stateMod;

/**
 * W024 (#2573) threshold — how many commits STATE.md may lag HEAD before
 * `validate.health` mentions it.
 *
 * Deliberately coarse. `state_head` restamps on every state write, so a small
 * count is normal for any active project; firing near zero would make health
 * noisy for healthy projects without telling anyone anything. This is a
 * freshness proxy, not a drift measurement — see readStateHeadFreshness.
 */
const STATE_HEAD_ADVISORY_COMMITS = 20;
const { MODEL_PROFILES } = modelProfilesMod;

// Unused but imported for structural parity
void stripShippedMilestones;
void detectSchemaFiles;

interface SummaryVerification {
  passed: boolean;
  checks: {
    summary_exists: boolean;
    files_created: { checked: number; found: number; missing: string[] };
    commits_exist: boolean;
    self_check: string;
  };
  errors: string[];
}

/**
 * Pure core of `verify-summary` (#2572).
 *
 * Same artifact↔git checks the CLI verb has always run, lifted out of the
 * `output()` wrapper so other verbs can consume the structured
 * `{ passed, checks, errors }` contract directly instead of shelling out and
 * re-parsing JSON. `cmdVerifySummary` is now a thin adapter over this.
 *
 * Never throws and never writes to stdout: a missing SUMMARY, a non-repo, or an
 * unresolvable commit all come back as structured `false`/`missing` values.
 *
 * Caveat for callers surfacing `commits_exist`: the hash pattern is a loose
 * `\b[0-9a-f]{7,40}\b`, so any hex-shaped token in the prose counts as a
 * candidate. That is cheap as an advisory signal and unacceptable as a gate.
 *
 * @param checkFileCount How many extracted candidates to probe. Defaults to 2 —
 *   the value the CLI verb has always used. Pass `Infinity` to probe every
 *   candidate (see `cmdPhaseComplete`, which reports on all of them).
 * @param opts.checkCommits When `false`, the `git cat-file` probes are skipped
 *   entirely and `commits_exist` comes back `false` meaning *not checked*.
 *   Callers that do not surface `commits_exist` should pass `false` so this
 *   stays a pure-filesystem check with no subprocess cost.
 */
function verifySummaryCore(
  ctx: ProjectContext,
  summaryPath: string,
  checkFileCount?: number,
  opts?: { checkCommits?: boolean; worktreeRoot?: string },
): SummaryVerification {
  requireProjectContext(ctx, 'verifySummaryCore');
  const cwd = ctx.projectRoot;
  // #5859: init emits absolute paths (#2376); resolve keeps a relative path cwd-anchored.
  const fullPath = path.resolve(cwd, summaryPath);
  const checkCount = checkFileCount || 2;
  const checkCommits = opts?.checkCommits !== false;

  if (!fs.existsSync(fullPath)) {
    return {
      passed: false,
      checks: {
        summary_exists: false,
        files_created: { checked: 0, found: 0, missing: [] },
        commits_exist: false,
        self_check: 'not_found',
      },
      errors: ['SUMMARY.md not found'],
    };
  }

  const content = fs.readFileSync(fullPath, 'utf-8');
  const errors: string[] = [];

  // `projectRoot` is the root claims are contained against and, historically, resolved against (#2844).
  // #6879 (ADR-4908 §3): a caller holding a ProjectContext also names the checkout it runs in
  // (`opts.worktreeRoot`); a claimed file counts as present when it exists under either root, because the
  // worktree root is the project's own directory only when git answered and the project is the repository
  // top level (outside git, and in a monorepo package, the two differ and claims stay project-relative).
  const projectRoot = path.resolve(cwd);
  const worktreeRoot = opts?.worktreeRoot !== undefined ? path.resolve(opts.worktreeRoot) : projectRoot;

  /**
   * Is `candidate` plausibly a repo-relative file this check should probe?
   *
   * Deliberately narrowing. This is an ADVISORY, so the two error directions are
   * not symmetric: a false positive tells a user their healthy project is
   * missing a file that was never claimed, while a false negative just means one
   * reference goes unprobed. Every rejection below is a noise class confirmed on
   * #2685; when in doubt, skip rather than warn.
   */
  const isProbableProjectFile = (candidate: string): boolean => {
    // Only repo-relative paths — a bare filename is too ambiguous to locate.
    if (!candidate.includes('/')) return false;
    // Home-relative (`~/.gitconfig`, `~user/x`) and variable-prefixed (`$HOME/x`,
    // `${HOME}/x`, `$XDG_CONFIG_HOME/x`) paths name a place outside the project.
    // Node expands neither `~` nor `$VAR`, so the containment guard below would
    // resolve them to `<project>/~/...` and probe a file that was never claimed
    // there (#7024). Skip them like an absolute path outside the project; expanding
    // them would turn this advisory into a probe outside the project.
    if (candidate.startsWith('~') || candidate.startsWith('$')) return false;
    // URLs, protocol-relative links, and any other scheme.
    if (candidate.startsWith('http') || candidate.startsWith('//')) return false;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) return false;
    // Globs name a set, not a file: `src/**/*.cts` is never "missing".
    if (/[*?]/.test(candidate)) return false;
    // Bare hostnames (`docs.example.com/guide.html`). A repo-relative path's
    // first segment is a directory name, which in practice contains a dot only
    // when it is a dotfile directory (`.github/`, `.changeset/`, `.planning/`)
    // — i.e. the dot is at index 0. A dot anywhere later marks a hostname.
    const firstSegment = candidate.split('/')[0] || '';
    if (firstSegment.indexOf('.') > 0) return false;
    // Containment guard: a `../`-bearing reference must not turn this advisory
    // into a filesystem existence probe outside the project. Lexical (ADR-4650
    // decision 6): the candidate is a string pulled from a SUMMARY document and
    // by construction may not exist yet — existence is what gets probed
    // downstream — and this is a pure string-heuristic filter with no other fs
    // access, so a realpath call would also change its cost profile.
    if (tryWithinRootLexical(candidate, projectRoot) === null) return false;
    return true;
  };

  // Pattern 2 excludes `[` and `]` from its path class (#2685 Blocker 1). All
  // three SUMMARY templates prescribe a YAML flow sequence for `key-files`:
  //
  //     key-files:
  //       created: [src/auth/login.ts, src/auth/session.ts]
  //
  // and the label matches `(?:Created|Modified|…):` case-insensitively. Without
  // the bracket exclusion the class captures the literal `[` as part of the
  // first path, yielding `[src/auth/login.ts` — a candidate that can never exist
  // on disk. That fired on healthy projects built from GSD's own shipped
  // template. The exclusion also stops a markdown list in the body from
  // reintroducing the same artifact.
  //
  // Stripping frontmatter first was the other remedy offered on #2685. It is a
  // verified no-op on top of this exclusion — measured identical extraction
  // across all three shipped templates — because the exclusion already makes a
  // flow-sequence line contribute nothing. Consequence worth naming: the
  // `key-files` block, the most authoritative statement of what a phase created,
  // is still not read. Recovering it needs a real frontmatter parse, which is
  // deliberately left as a follow-up rather than smuggled in here.
  const mentionedFiles = new Set<string>();
  // #2844: Pattern 1 matches any backticked path-like token. A SUMMARY body is
  // predominantly about what the phase DID, so a backticked path in prose ("Built
  // `src/kept.ts`", a `- \`src/x.ts\`` list item) is a legitimate claim (#2685
  // pins this). The false-positive class #2844 fixes is a path mentioned as a
  // FUTURE/CONDITIONAL deliverable — "next phase will add `shared/types.ts`",
  // "planned", "would", "to be created" — which is NOT a claim about this phase.
  // Exclude those lines rather than requiring an explicit claim verb (which would
  // drop the legitimate "Built …" / list-item forms #2685 protects).
  const isFutureMention = (line: string): boolean =>
    /\b(?:will(?:\s+(?:add|create|build|land))?(?:[^.])?|(?:next|later|future)\s+phase|planned?|would\s+(?:be|add|create|build)|to\s+be\s+(?:added|created|built)|eventually|not\s+yet)\b/i.test(line);
  const patterns = [
    /`([^`]+\.[a-zA-Z]+)`/g,
    /(?:Created|Modified|Added|Updated|Edited):\s*`?([^\s`[\]]+\.[a-zA-Z]+)`?/gi,
  ];

  for (const pattern of patterns) {
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(content)) !== null) {
      if (!m[1]) continue;
      // #2844: skip a backticked path on a future/conditional line — it names a
      // deliverable this phase did NOT produce, so probing it is a false positive.
      const lineStart = content.lastIndexOf('\n', m.index) + 1;
      const lineEnd = content.indexOf('\n', m.index);
      const line = content.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);
      if (isFutureMention(line)) continue;
      // #6233: one backtick span may name several paths (`src/a.py src/b.py`). Probe
      // each whitespace-separated token as its own candidate, never the joined string
      // (which can never exist). A token must end in a file extension (the capture's own
      // contract), so a shell-ish span (`cd src/foo && node x.cjs`) adds no directory or
      // operator candidates. Trailing `,`/`;` from a list written inside one span is dropped.
      // When no token qualifies, the span is probed whole, as before: a single path whose
      // directory or file name contains a space (`docs/My Notes.md`) must keep being checked.
      const tokens = m[1]
        .split(/\s+/)
        .map((token) => token.replace(/[,;]+$/, ''))
        .filter((token) => /\.[a-zA-Z]+$/.test(token) && isProbableProjectFile(token));
      if (tokens.length === 0) {
        if (isProbableProjectFile(m[1])) mentionedFiles.add(m[1]);
        continue;
      }
      for (const token of tokens) mentionedFiles.add(token);
    }
  }

  const filesToCheck = Array.from(mentionedFiles).slice(0, checkCount);
  const missing: string[] = [];
  for (const file of filesToCheck) {
    if (!fs.existsSync(path.resolve(worktreeRoot, file)) && !fs.existsSync(path.resolve(projectRoot, file))) {
      missing.push(file);
    }
  }

  const commitHashPattern = /\b[0-9a-f]{7,40}\b/g;
  const hashes = checkCommits ? content.match(commitHashPattern) || [] : [];
  let commitsExist = false;
  if (hashes.length > 0) {
    for (const hash of hashes.slice(0, 3)) {
      const result = execGit(['cat-file', '-t', hash], { cwd: worktreeRoot }) as unknown as { exitCode: number; stdout: string };
      if (result.exitCode === 0 && result.stdout.trim() === 'commit') {
        commitsExist = true;
        break;
      }
    }
  }

  let selfCheck = 'not_found';
  const selfCheckPattern = /##\s*(?:Self[- ]?Check|Verification|Quality Check)/i;
  if (selfCheckPattern.test(content)) {
    const passPattern = /(?:all\s+)?(?:pass|✓|✅|complete|succeeded)/i;
    const failPattern = /(?:fail|✗|❌|incomplete|blocked)/i;
    const checkSection = content.slice(content.search(selfCheckPattern));
    if (failPattern.test(checkSection)) {
      selfCheck = 'failed';
    } else if (passPattern.test(checkSection)) {
      selfCheck = 'passed';
    }
  }

  if (missing.length > 0) errors.push('Missing files: ' + missing.join(', '));
  if (!commitsExist && hashes.length > 0)
    errors.push('Referenced commit hashes not found in git history');
  if (selfCheck === 'failed') errors.push('Self-check section indicates failure');

  const checks = {
    summary_exists: true,
    files_created: { checked: filesToCheck.length, found: filesToCheck.length - missing.length, missing },
    commits_exist: commitsExist,
    self_check: selfCheck,
  };

  const passed = missing.length === 0 && selfCheck !== 'failed';
  return { passed, checks, errors };
}

/** CLI adapter over verifySummaryCore — arg guard + output shaping only. */
function cmdVerifySummary(
  ctx: ProjectContext,
  summaryPath: string,
  checkFileCount: number | undefined,
  raw: boolean,
): void {
  requireProjectContext(ctx, 'cmdVerifySummary');
  if (!summaryPath) {
    error('summary-path required');
  }
  const result = verifySummaryCore(ctx, summaryPath, checkFileCount, { worktreeRoot: ctx.worktreeRoot });
  output(result, raw, result.passed ? 'passed' : 'failed');
}

/**
 * Issue #429 — negative-grep comment-text echo gate.
 * A literal that an acceptance criterion negative-greps for (grep -c 'LIT' file == 0, or the
 * negated spellings `! grep -q 'LIT' file` / `if ! grep ...`, #4541) must not also appear verbatim inside an <action> body, or the executor's commit-time
 * verify gate fails on the comment echo rather than a real regression. Conservative:
 * errors only on a confidently-extracted QUOTED literal; ambiguous (bareword) → warning.
 */
/**
 * Decode entity-escaped ampersands (&amp; → &) — #3611. Planners emit
 * <automated> bodies with `&amp;&amp;` as the chain operator (66 occurrences
 * vs 0 literal in the reporting repo), and the executing agent reads the
 * decoded (rendered) form. Every downstream scan — segment split,
 * zero-comparison, literal harvest, echo matching — must operate on the same
 * decoded text or a negative clause (`= 0`) poisons the literals of a
 * POSITIVE clause (-ge 3) joined to it. Shared by both plan-discipline
 * scanners so the two gates cannot drift apart again.
 */
function decodeEntityAmps(s: string): string {
  return s.replace(/&amp;/g, '&');
}

/**
 * Split one shell line into &&/|| segments, QUOTE-AWARE (#3611 adversarial
 * review): an operator inside a quoted literal (`grep -c 'a&&b'`) is part of
 * the pattern, not a chain operator — a quote-blind split destroys the
 * literal and silently disarms the gate for exactly the plans that spell
 * patterns with ampersands. Backslash escapes count inside double quotes
 * (POSIX single quotes have none, and over-staying a single-quoted span can
 * only miss a split, never invent one).
 */
function splitShellSegments(line: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        current += ch + (line[i + 1] ?? '');
        i++;
        continue;
      }
      if (ch === '"') quote = null;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if ((ch === '&' && line[i + 1] === '&') || (ch === '|' && line[i + 1] === '|')) {
      segments.push(current.trim());
      current = '';
      i++;
      continue;
    }
    current += ch;
  }
  segments.push(current.trim());
  return segments.filter((s) => s !== '');
}

// ─── #6602: a gating command piped into tail, head or grep ───────────────────

/**
 * Nesting carried along one line: command/process substitution depth, open
 * backtick span, and how many bare `( … )` groups are open.
 */
interface ShellNest {
  depth: number;
  backtick: boolean;
  group: number;
}

/**
 * Split shell text at top-level `sep` — `;` for commands, `|` for pipeline
 * stages (`|&` included) — QUOTE-AWARE like splitShellSegments. A separator
 * inside a quoted literal, a command or process substitution (`$( … )`,
 * `<( … )`, `>( … )`) or a backtick span belongs to a nested command and is
 * not a boundary. A bare `( … )` group is not nested — its pipeline's status
 * is the group's own — but open groups are counted for the caller. Each piece
 * carries the nesting it starts in and the lowest group depth it reaches, and
 * `nest` is advanced to the end of the text: splitShellSegments cuts at a `&&` inside a substitution, so the caller
 * carries `nest` into the next segment of the same line. An unquoted `||`
 * never reaches here.
 */
function splitTopLevel(text: string, sep: '|' | ';', nest: ShellNest): { text: string; nest: ShellNest; low: number }[] {
  const pieces: { text: string; nest: ShellNest; low: number }[] = [];
  let current = '';
  let start: ShellNest = { ...nest };
  let low = nest.group;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        current += ch + (text[i + 1] ?? '');
        i++;
        continue;
      }
      if (ch === '"') quote = null;
      current += ch;
      continue;
    }
    if (ch === '\\') {
      current += ch + (text[i + 1] ?? '');
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '\u0060') nest.backtick = !nest.backtick;
    else if (ch === '(' && (nest.depth > 0 || /[$<>]/.test(text[i - 1] ?? ''))) nest.depth++;
    else if (ch === '(') nest.group++;
    else if (ch === ')' && nest.depth > 0) nest.depth--;
    else if (ch === ')' && nest.group > 0) {
      nest.group--;
      low = Math.min(low, nest.group);
    }
    else if (ch === sep && nest.depth === 0 && !nest.backtick) {
      pieces.push({ text: current.trim(), nest: start, low });
      current = '';
      if (sep === '|' && text[i + 1] === '&') i++;
      start = { depth: 0, backtick: false, group: nest.group };
      low = nest.group;
      continue;
    }
    current += ch;
  }
  pieces.push({ text: current.trim(), nest: start, low });
  return pieces;
}

/**
 * Drop an unquoted `#` comment from one shell line: a `#` at the start of the
 * line, or after whitespace or `;`.
 */
function stripShellComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote !== null) {
      if (quote === '"' && ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\\') i++;
    else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === '#' && (i === 0 || /[\s;]/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

/**
 * The program one pipeline stage runs: past a leading `(` or `{`, any
 * `NAME=value` assignments and an `env` / `command` prefix; without a leading
 * backslash or quote, and without its directory.
 */
function pipelineStageCommand(stage: string): string {
  const words = stage.replace(/^[\s({]+/, '').split(/\s+/);
  let i = 0;
  while (i < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]) || words[i] === 'env' || words[i] === 'command')) i++;
  const word = (words[i] ?? '').replace(/^[\\'"]+/, '').replace(/[^A-Za-z0-9_.\/+-].*$/, '');
  return word.slice(word.lastIndexOf('/') + 1);
}

/**
 * Whether one command's text switches `pipefail` on (true) or off (false),
 * else null: `set -o pipefail` and its `-eo` / `-euo` / `-o errexit -o
 * pipefail` spellings, `set +o pipefail`, and `shopt -so` / `shopt -uo
 * pipefail`.
 */
function pipefailSwitch(command: string): boolean | null {
  const program = pipelineStageCommand(command);
  if (program === 'set') {
    let on: boolean | null = null;
    for (const m of command.matchAll(/(?:^|\s)([-+])[A-Za-z]*o\s+pipefail\b/g)) on = m[1] === '-';
    return on;
  }
  if (program === 'shopt') {
    if (!/\spipefail\b/.test(command) || !/\s-[A-Za-z]*o/.test(command)) return null;
    if (/\s-[A-Za-z]*s/.test(command)) return true;
    return /\s-[A-Za-z]*u/.test(command) ? false : null;
  }
  return null;
}

// The programs whose status replaces the gating command's.
const PIPED_GATE_FILTERS: ReadonlySet<string> = new Set(['tail', 'head', 'grep']);
// Text filters. A `grep` fed by these alone is not flagged: they are the
// shapes of the per-language `grep -vE '<comment pattern>' f | grep -c token`
// filters (#6884; the legacy `grep -v '^#'` form of #429 included) and of the #968
// region-scoped gate (`sed -n … | grep`, `awk … | grep`; `cat` / `tac` are the
// file-wide producers that scanner names).
const TEXT_FILTER_PRODUCERS: ReadonlySet<string> = new Set(['grep', 'sed', 'awk', 'cat', 'tac']);
// bash's per-stage status array.
const PIPESTATUS_READ_RE = /\$\{?PIPESTATUS\b/;

// ─── #7113: whether a pipeline stage runs `git` ──────────────────────────────

// Substitutions nested deeper than this are not copied out, which bounds the work.
const MAX_SUBSTITUTION_DEPTH = 32;

// All of the text, and each `$( … )`, `<( … )`, `>( … )` and backtick body in it.
function shellTexts(text: string): string[] {
  const texts = [text];
  const open: { start: number; quote: string | null }[] = [];
  let quote: string | null = null;
  let tick = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === '\\') {
      i++;
    } else if (ch === '`') {
      if (tick >= 0) texts.push(text.slice(tick, i));
      tick = tick < 0 ? i + 1 : -1;
    } else if (ch === '(' && (text[i - 1] === '$' || (quote === null && /[<>]/.test(text[i - 1] ?? '')))) {
      open.push({ start: open.length < MAX_SUBSTITUTION_DEPTH ? i + 1 : -1, quote });
      quote = null;
    } else if (quote === '"') {
      if (ch === '"') quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '(') {
      open.push({ start: -1, quote: null });
    } else if (ch === ')') {
      const frame = open.pop();
      if (!frame) continue;
      if (frame.start >= 0) texts.push(text.slice(frame.start, i));
      quote = frame.quote;
    }
  }
  // `splitShellSegments` can cut a substitution at its `&&`, leaving it unclosed.
  for (const frame of open) if (frame.start >= 0) texts.push(text.slice(frame.start));
  return texts;
}

const SHELL_LITERAL_RE = /\\(.)|'([^']*)'|"((?:\\.|[^"\\])*)"/g;
// Data becomes `q%`: an escaped blank, operator or parenthesis, and a quoted literal that is more than one
// plain word. `%` keeps the placeholder from reading as a program name.
function maskShellLiterals(text: string): string {
  return text.replace(SHELL_LITERAL_RE, (match: string, escaped?: string, single?: string, double?: string) => {
    if (escaped !== undefined) return /[\s;&|()]/.test(escaped) ? 'q%' : match;
    const word = single ?? double ?? '';
    return /^[\w./-]*$/.test(word) ? word : 'q%';
  });
}

// Puts a quoted literal that spans lines on one line, less its comment lines, so its command is
// judged whole. A quote that never closes matches nothing: the lines after it are read one by one.
const joinQuotedLines = (block: string): string => block.replace(/\\.|(?<![^\s;])#.*|'[^']*'|"(?:\\.|[^"\\])*"/g,
  (match) => (/^["']/.test(match) ? match.replace(/\n[ \t]*#.*(?=\n)/g, '').replace(/\n/g, '; ') : match));

const GIT_WORD_RE = /\bgit\s+[-a-z]/;
// Programs and keywords that can run a later `git`. A missing one silences a warning `next` gave.
const MAY_RUN_GIT: ReadonlySet<string> = new Set([
  'git', 'env', 'sudo', 'doas', 'nice', 'ionice', 'nohup', 'timeout', 'time', 'xargs', 'stdbuf', 'setsid',
  'command', 'builtin', 'exec', 'eval', 'find', 'watch', 'parallel', 'ssh', 'flock', 'su', 'strace',
  'unbuffer', 'chronic', 'script', 'chroot', 'docker', 'direnv', 'busybox', 'taskset', 'gtimeout', 'fd', 'npx',
  'if', 'then', 'elif', 'else', 'fi', 'while', 'until', 'for', 'do', 'done', 'case', 'esac', 'in',
  'function', 'select', 'coproc', 'uv', 'podman', 'kubectl', 'mise', 'caffeinate', 'runuser',
  'pnpm', 'npm', 'yarn', 'bunx', 'poetry', 'nix', 'cross-env', 'xvfb-run', 'gosu', 'noglob', 'genv',
]);

// Whether a command certainly runs no `git`: past any `!`, `(`, `{` and `NAME=value` words it
// starts with a plain program name outside MAY_RUN_GIT.
function certainlyNotGit(command: string): boolean {
  const word = command.trim().replace(/^(?:[!({]\s*)*(?:[A-Za-z_]\w*\+?=[^\s()<>\u0060]*\s+)*/, '').split(/\s/)[0];
  return /^(?=.*[A-Za-z])[\w./][\w./+-]*$/.test(word) && !MAY_RUN_GIT.has(word.slice(word.lastIndexOf('/') + 1));
}

// Groups and compounds a command closes, less those it opens. An opening word counts at the
// start, past any `!`, `then`, `do`, `else` and `{`.
function groupBalance(command: string): number {
  const [lead] = /^\s*(?:(?:!|then|do|else|\{)\s+)*/.exec(command) as RegExpExecArray;
  const opened = lead.split('{').length + command.split('(').length - 2 +
    Number(/^(?:if|while|until|for|select|case)(?=\s)/.test(command.slice(lead.length)));
  return (command.match(/^\s*(?:\}|fi|done|esac)(?![\w-])|\)/g)?.length ?? 0) - opened;
}

// Whether a pipeline stage other than the last may run `git`. A `git <word>` outside quoted
// literals counts unless its command certainly runs none. Prose outside backticks has no command
// word to read, so there the `git <word>` alone counts.
function gitFeedsPipe(text: string, prose: boolean): boolean {
  if (!text.includes('git')) return false;
  if (!prose) {
    return shellTexts(text).some((body) => {
      // In `{ git log; a | b; } | wc -l` the stage `b; }` closes the group `git log` ran in, so git
      // feeds that pipe; in `git fetch; ls | wc -l` nothing closes. `&&` and `||` read as `;`.
      let [depth, peak] = [0, Infinity];
      const code = maskShellLiterals(body).replace(/&&|\|\||(?<![<>|])&(?!>)/g, ';');
      return splitTopLevel(code, '|', { depth: 0, backtick: false, group: 0 }).slice(0, -1).some((stage) => {
        for (const command of stage.text.match(/(?:[^;\u0060\\]+|\\.|\u0060[^\u0060]*\u0060)+/g) ?? []) {
          peak = GIT_WORD_RE.test(command) && !certainlyNotGit(command) ? -Infinity : Math.max(peak, depth);
          depth += groupBalance(command);
        }
        return peak < depth;
      });
    });
  }
  const spans: string[] = [];
  const outside = text
    .replace(/\u0060([^\u0060]*)\u0060/g, (_, code: string) => {
      spans.push(code);
      return ' q ';
    })
    // An apostrophe after a letter or digit opens no quote.
    .replace(/(?<!\w)'[^'\n]*'|(\w)'/g, (match: string, before?: string) => (before ? `${before} ` : match));
  return spans.some((code) => gitFeedsPipe(code, false)) ||
    shellTexts(outside).some((body) => splitShellSegments(body).some((segment) =>
      maskShellLiterals(segment).split('||').some((list) =>
        list.split('|').slice(0, -1).some((part) => GIT_WORD_RE.test(part)))));
}

/**
 * Whether an `<automated>` body pipes a gating command into `tail`, `head` or
 * `grep` with nothing written to keep that command's status (#6602). The body
 * is read as text, command by command: a `#` comment is dropped, a line ending
 * in `|` continues on the next, and `&&`, `||` and `;` separate commands. A
 * pipeline is flagged when its last stage runs one of the three programs, unless
 *   - an earlier command of the same body is a `pipefail` switch, and the
 *     latest one turns it on (inside a `( … )` group, until it closes), or
 *   - the next command, in the same group, has bash's `$PIPESTATUS` in it, or
 *   - the last stage is `grep` and every stage feeding it is a text filter
 *     (a leading `!` on the pipeline aside), or
 *   - `gitFeedsPipe` holds: a git pipeline has its own R4 message.
 * Nothing is executed and control flow is not followed: a switch written
 * after `&&` or `||` counts like any other.
 */
function hasPipedGate(automated: string): boolean {
  // Shapes the split reads as text include:
  //   - a leading `if`, `then`, `while` or `do` stays in the first stage
  //     (`if grep -v '^#' f | grep -q x; then :; fi` warns);
  //   - a `time`, `sudo`, `nice` or `timeout N` before the last stage's
  //     program is read as the program, and so is the `-i` of `env -i`
  //     (`npm test | sudo tail -5` is quiet);
  //   - `echo "$x" | grep -q y` and `printf … | grep -q y` warn (the allow
  //     marker exits them);
  //   - on one line, a pipeline inside `$( … )`, backticks or a quoted
  //     `sh -c '…'` body is not judged (`out=$(pytest -x | tail -5)` is quiet);
  //   - a `;` inside a last-stage `( … )` group ends the pipeline there
  //     (`npm test | (cat; tail -5)` is quiet).
  const commands: { text: string; nest: ShellNest; low: number }[] = [];
  let pending = '';
  let group = 0; // a `( … )` group can span lines
  for (const raw of automated.split('\n')) {
    const line = pending + stripShellComment(raw);
    const trimmed = line.trimEnd();
    if (trimmed.endsWith('|') || trimmed.endsWith('|&')) {
      pending = trimmed + ' ';
      continue;
    }
    pending = '';
    const nest: ShellNest = { depth: 0, backtick: false, group };
    for (const seg of splitShellSegments(line)) {
      for (const piece of splitTopLevel(seg, ';', nest)) {
        if (piece.text !== '') commands.push(piece);
      }
    }
    group = nest.group;
  }

  // `pipefail` at each depth of open `( … )` groups: a group starts with the
  // setting of the group around it, and loses its own when it closes.
  const pipefail: boolean[] = [false];
  for (let i = 0; i < commands.length; i++) {
    const { text, nest, low } = commands[i];
    pipefail.length = Math.min(pipefail.length, nest.group + 1);
    const pieces = splitTopLevel(text, '|', { ...nest });
    const stages = pieces.map((piece) => piece.text);
    const last = pieces[pieces.length - 1];
    const filter = pipelineStageCommand(stages[stages.length - 1]);
    // A git pipeline has its own R4 message, so it skips the piped-gate check.
    if (stages.length >= 2 && PIPED_GATE_FILTERS.has(filter) && !gitFeedsPipe(text, false)) {
      const feeding = stages.slice(0, -1);
      feeding[0] = feeding[0].replace(/^([\s({]*)!\s+/, '$1');
      const textOnly = filter === 'grep' &&
        feeding.every((stage) => TEXT_FILTER_PRODUCERS.has(pipelineStageCommand(stage)));
      // `$PIPESTATUS` is this pipeline's only while the group it ran in is open.
      const statusRead = i + 1 < commands.length && last.low >= last.nest.group &&
        PIPESTATUS_READ_RE.test(commands[i + 1].text);
      // The setting where the last stage starts, from a group that stayed open
      // since the command began (a group closed in between drops its own).
      const reach = Math.min(last.nest.group, ...pieces.slice(0, -1).map((piece) => piece.low));
      const pipefailOn = pipefail[Math.min(reach, pipefail.length - 1)];
      if (!textOnly && !pipefailOn && !statusRead) return true;
    }
    pipefail.length = Math.min(pipefail.length, low + 1);
    // Only a command on its own is read as a switch. It holds at its depth: the
    // groups open where it starts, plus each `(` it opens before its program.
    const turned = stages.length === 1 ? pipefailSwitch(text) : null;
    if (turned !== null) {
      const depth = nest.group + ((/^[\s({]*/.exec(text) ?? [''])[0].match(/\(/g) ?? []).length;
      while (pipefail.length <= depth) pipefail.push(pipefail[pipefail.length - 1]);
      pipefail[depth] = turned;
    }
  }
  return false;
}

/**
 * The status-test alternation of a negated grep gate (`grep -q 'LIT' f; test $? -ne 0`): the one
 * definition `statusNegatedTest` (the segment test) and `statusNegatedSpanRe` (the span removal)
 * share, so the two cannot drift apart.
 */
const STATUS_NEGATED_ALTERNATION = String.raw`(?:-ne\s+0|-eq\s+1|!=\s*0|==\s*1)`;

function scanNegativeGrepCommentEcho(content: string): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  // Normalize newlines; join backslash line-continuations so a verify command wrapped
  // across lines (grep ... \ <newline> == 0) is still seen as one segment.
  // #3611: decode entity-escaped ampersands (see decodeEntityAmps) so every
  // downstream scan reads the same decoded text the executing agent reads.
  const text = decodeEntityAmps((content || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\\\n/g, ' '));

  // 1. Allowlisted literals: <!-- planner-discipline-allow: LIT -->
  const allow = new Set<string>();
  const allowRe = /<!--\s*planner-discipline-allow:\s*(.+?)\s*-->/g;
  let am: RegExpExecArray | null;
  while ((am = allowRe.exec(text)) !== null) allow.add(am[1]);

  // Zero-equality comparison (the negative grep). The required leading whitespace
  // before the operator distinguishes a shell comparison (`[ $c == 0 ]`, `... == 0`,
  // always spaced) from an assignment (`VAR=0`, never spaced) and naturally excludes
  // `>= 0`, `<= 0`, `!= 0`, `!== 0`, `=== 0`.
  const zeroCmp = (s: string): boolean =>
    /\s==?\s*0\b/.test(s) || /-eq\s+0\b/.test(s) || /\bequals\s+0\b/.test(s);

  // A grep invocation using a count flag (-c / -cF / -Fc / --count), capturing the
  // search pattern (first quoted token, else first bareword) after a run of options.
  // The options run lets `grep -c -F 'LIT'`, `grep -F -c 'LIT'`, `grep -c -e 'LIT'`
  // and `grep --count 'LIT'` all resolve to the LIT pattern.
  const countGrepRe =
    /grep((?:\s+-{1,2}[A-Za-z][A-Za-z-]*)+)\s+(?:'([^']*)'|"([^"]*)"|([^\s'"|>&;]+))/g;
  const optsHaveCount = (opts: string): boolean =>
    /(?:^|\s)-[A-Za-z]*c[A-Za-z]*(?=\s|$)/.test(opts) || /--count\b/.test(opts);
  // `grep -cv 'pat' == 0` counts NON-matching lines, so == 0 there asserts "all lines
  // match" — a POSITIVE gate, not our negative gate. Skip inverted greps.
  const optsHaveInvert = (opts: string): boolean =>
    /(?:^|\s)-[A-Za-z]*v[A-Za-z]*(?=\s|$)/.test(opts) || /--invert-match\b/.test(opts);
  // Bareword sanity: a real grep target, not a stray operator/number/flag.
  const plausibleBare = (s: string): boolean => /[A-Za-z0-9_]/.test(s) && !/^[-=!<>0-9]+$/.test(s);

  // 2. <action> text to scan, with negative-grep COMMAND SPANS removed (only the
  //    command, not the whole line) so a pasted verify command does not self-flag
  //    while a prose echo on the same line is still caught.
  const cmdSpanRe =
    /grep(?:\s+-{1,2}[A-Za-z][A-Za-z-]*)+\s+(?:'[^']*'|"[^"]*"|[^\s'"|>&;]+)[^\n]*?(?:==|-eq|=)\s*0\b/g;
  // #4541: the other spellings of a negative gate — `! grep ...` / `if ! grep ...` (the shell
  // negates the exit status) and `grep ...; test $? -ne 0`. A pasted command in an <action> is
  // likewise not an echo, so these spans are removed from the scanned action text too.
  // The `!` is a command word: it follows a line start, whitespace, `;`, `(` or the `>` closing the
  // `<automated>` tag, and is itself followed by whitespace (so `!=` and `!==` never match).
  const negatedGrepRe =
    /(?:^|[\s;(>])!\s+grep((?:\s+-{1,2}[A-Za-z][A-Za-z-]*)*)\s+(?:'([^']*)'|"([^"]*)"|([^\s'"|>&;]+))/g;
  const negatedSpanRe =
    /(?:^|[\s;(>])!\s+grep(?:\s+-{1,2}[A-Za-z][A-Za-z-]*)*\s+(?:'[^']*'|"[^"]*"|[^\s'"|>&;]+)[^\n;&|<]*/g;
  const statusNegatedTest = new RegExp(String.raw`\$\?\s*${STATUS_NEGATED_ALTERNATION}(?![\w.])`);
  // The span between the grep literal and the status test is bounded (`{0,1000}`), like the other
  // scans in this file, rather than a lazy unanchored run to the end of the line.
  const statusNegatedSpanRe = new RegExp(
    String.raw`grep(?:\s+-{1,2}[A-Za-z][A-Za-z-]*)*\s+(?:'[^']*'|"[^"]*"|[^\s'"|>&;]+)[^\n]{0,1000}?\$\?\s*${STATUS_NEGATED_ALTERNATION}(?![\w.])`,
    'g',
  );
  const anyGrepRe =
    /grep((?:\s+-{1,2}[A-Za-z][A-Za-z-]*)*)\s+(?:'([^']*)'|"([^"]*)"|([^\s'"|>&;]+))/g;
  // Security scan: must see the FULL text up to the first </action> — including a
  // malformed inner <action> — so a grep-echo-0 trick cannot hide behind a
  // deliberately-unclosed tag. Use a bounded to-first-close scan (ReDoS-safe via
  // the {0,20000} cap, #2128), NOT the stop-at-next-open extractTaggedBlocks seam
  // (which would drop the span before an unterminated inner <action>).
  const actionZones: string[] = [];
  const actionRe = /<action>([\s\S]{0,20000}?)<\/action>/g;
  let acm: RegExpExecArray | null;
  while ((acm = actionRe.exec(text)) !== null) actionZones.push(acm[1]);
  const scannableActionText = actionZones
    .map((zone) => zone.replace(cmdSpanRe, ' ').replace(negatedSpanRe, ' ').replace(statusNegatedSpanRe, ' '))
    .join('\n');

  // 3. Per shell SEGMENT (split lines on && / ||) extract count-grep literals and
  //    check echoes. Per-segment splitting keeps a positive gate (`== 1`) from
  //    poisoning a negative gate (`== 0`) sharing the same physical line.
  const seenErr = new Set<string>();
  const seenWarn = new Set<string>();
  const segments = text.split('\n').flatMap(splitShellSegments);
  for (const seg of segments) {
    if (!/grep\b/.test(seg)) continue;
    const countForm = /grep(?:\s+-{1,2}[A-Za-z])/.test(seg) && zeroCmp(seg);
    const statusForm = statusNegatedTest.test(seg);
    const quotedLits: string[] = [];
    const bareLits: string[] = [];
    const harvest = (m: RegExpExecArray): void => {
      if (m[2] !== undefined) quotedLits.push(m[2]);
      else if (m[3] !== undefined) quotedLits.push(m[3]);
      else if (m[4] !== undefined && plausibleBare(m[4])) bareLits.push(m[4]);
    };
    let m: RegExpExecArray | null;
    if (countForm) {
      countGrepRe.lastIndex = 0;
      while ((m = countGrepRe.exec(seg)) !== null) {
        if (!optsHaveCount(m[1]) || optsHaveInvert(m[1])) continue; // need count, not invert (-cv is positive)
        harvest(m);
      }
    }
    // `! grep -q 'LIT' f` / `if ! grep ...`: the negation is the shell's own, so any grep it
    // negates is a negative gate whether or not it counts (an inverted grep is the positive one).
    negatedGrepRe.lastIndex = 0;
    while ((m = negatedGrepRe.exec(seg)) !== null) {
      if (!optsHaveInvert(m[1])) harvest(m);
    }
    // `grep -q 'LIT' f; test $? -ne 0`: the same gate with the status tested on the next command.
    if (statusForm) {
      anyGrepRe.lastIndex = 0;
      while ((m = anyGrepRe.exec(seg)) !== null) {
        if (!optsHaveInvert(m[1])) harvest(m);
      }
    }
    if (quotedLits.length === 0 && bareLits.length === 0) continue;
    for (const quoted of quotedLits) {
      if (!quoted || allow.has(quoted) || seenErr.has(quoted)) continue;
      if (scannableActionText.includes(quoted)) {
        seenErr.add(quoted);
        errors.push(
          `Plan body contains forbidden literal "${quoted}" in an <action> block, but an acceptance criterion negative-greps for it (grep -c ... == 0, or a negated gate such as ! grep -q ...). Rephrase the literal by concept, remove it from the plan body, or add <!-- planner-discipline-allow: ${quoted} --> if it must legitimately appear.`,
        );
      }
    }
    if (quotedLits.length === 0) {
      for (const bare of bareLits) {
        if (allow.has(bare) || seenWarn.has(bare)) continue;
        if (scannableActionText.includes(bare)) {
          seenWarn.add(bare);
          warnings.push(
            `Possible comment-text echo (#429): negative-grep target "${bare}" is unquoted so its literal could not be extracted unambiguously, but it appears in an <action> block. Quote the grep literal and add an allowlist marker if the echo is intended, or rephrase by concept.`,
          );
        }
      }
    }
  }
  return { errors, warnings };
}

/**
 * Issue #968 — file-wide negative-grep sibling conflict detector.
 * A file-wide negative grep gate (! grep -Eq 'PAT' FILE or grep -c 'PAT' FILE == 0)
 * bans a construct across the WHOLE file. When a sibling task in the same plan
 * legitimately requires the same construct in the same file, the two gates are
 * mutually unsatisfiable. This is a WARN-only check (never changes valid:false).
 */
function scanFileWideNegativeGateConflict(content: string): { warnings: string[]; valid: true } {
  const warnings: string[] = [];

  // Normalize newlines; join backslash line-continuations (same as #429).
  // #3611: the SAME entity decode as the #429 scanner — the two gates share
  // the caller and the input; a decode on one side only let an entity-escaped
  // chain poison this detector's harvest exactly the same way.
  const text = decodeEntityAmps((content || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\\\n/g, ' '));

  // Allowlisted patterns: <!-- planner-region-allow: PAT -->
  const allow = new Set<string>();
  const allowRe = /<!--\s*planner-region-allow:\s*(.+?)\s*-->/g;
  let am: RegExpExecArray | null;
  while ((am = allowRe.exec(text)) !== null) allow.add(am[1]);

  // Helper predicates (reused from #429 style).
  // Zero-equality comparison: spaced == 0 or -eq 0.
  const zeroCmp = (s: string): boolean =>
    /\s==?\s*0\b/.test(s) || /-eq\s+0\b/.test(s) || /\bequals\s+0\b/.test(s);

  // grep options include -c / --count
  const optsHaveCount = (opts: string): boolean =>
    /(?:^|\s)-[A-Za-z]*c[A-Za-z]*(?=\s|$)/.test(opts) || /--count\b/.test(opts);

  // grep options include -v / --invert-match (inverted count is NOT a negative gate)
  const optsHaveInvert = (opts: string): boolean =>
    /(?:^|\s)-[A-Za-z]*v[A-Za-z]*(?=\s|$)/.test(opts) || /--invert-match\b/.test(opts);

  // A bareword that is a plausible grep pattern (not a stray flag/number).
  const plausibleBare = (s: string): boolean => /[A-Za-z0-9_]/.test(s) && !/^[-=!<>0-9]+$/.test(s);

  // Regex to extract grep arguments: opts run then PAT (quoted or bare).
  const grepArgRe =
    /grep((?:\s+-{1,2}[A-Za-z][A-Za-z-]*)+)\s+(?:'([^']*)'|"([^"]*)"|([^\s'"|>&;$()\[\]]+))/g;

  // FIX 1 (ReDoS): Linear-time "does reqText satisfy the grep pattern" — no RegExp execution.
  // Never calls new RegExp, so no catastrophic backtracking is possible.
  //
  // Handles literal patterns and `.`/`.*/`.+`/`\s`-style wildcard gaps and `^`/`$` anchors.
  // Patterns using character classes (`[…]`), alternation (`a|b`), or other regex constructs
  // fall back to a conservative literal-substring check, so the detector may NOT warn on those
  // (false-negative is the safe direction for a warn-only advisory).
  const patternRequiredIn = (pat: string, reqText: string): boolean => {
    const hay = (reqText || '').slice(0, 8000); // bound the haystack
    if (!pat) return false;
    // Strip ERE anchors — position constraints don't change whether the construct is required.
    pat = pat.replace(/^\^/, '').replace(/\$$/, '');
    if (!pat) return false;
    // Pure literal (no regex metacharacters): direct substring.
    if (!/[.*+?^${}()|[\]\\]/.test(pat)) return hay.includes(pat);
    const SENT = ' ';
    // Replace simple wildcard gaps (\s* \w+ .* .+ .? bare .) with a sentinel.
    let work = pat
      .replace(/\\[sSwWdD][*+?]?/g, SENT)
      .replace(/\.[*+?]/g, SENT)
      .replace(/\./g, SENT);
    work = work.replace(/\\(.)/g, '$1'); // de-escape \( \. etc → literal char
    const joined = work.split(SENT).join('');
    // Unhandled regex constructs remain → safe literal-substring fallback on the raw pattern.
    if (/[*+?^${}()|[\]]/.test(joined)) return hay.includes(pat);
    const frags = work.split(SENT).filter(Boolean);
    if (!frags.length) return false; // all-wildcard pattern → no meaningful requirement
    let pos = 0;
    for (const f of frags) {
      const idx = hay.indexOf(f, pos);
      if (idx === -1) return false;
      pos = idx + f.length;
    }
    return true;
  };

  // FIX 2 (file basename over-match): exact normalized match; basename fallback ONLY for
  // unqualified gate files (no path separator).
  const normPath = (p: string): string => p.replace(/^\.\//, '').trim();

  // File-wide discriminator: a token AFTER PAT that looks like a path.
  // Paths have /, a file extension, or match a known task <files> entry.
  // Globs (containing *) are excluded (unresolvable — no warn).
  const looksLikePath = (token: string): boolean =>
    !token.includes('*') &&
    (token.includes('/') || /\.[a-zA-Z]{1,6}$/.test(token));

  // FIX 5 (hasLeadingNot): collapse to one command-boundary-anchored regex.
  // Negation at a command boundary: start of segment, or after ; & | ( newline / then / do.

  // FIX 4 (isRegionScoped tightened): return true ONLY when grep is downstream of a
  // sed line-range or awk range producer. Other pipe sources (cat, tac, etc.) are file-wide.
  const isRegionScoped = (seg: string): boolean => {
    if (!seg.includes('|')) return false;
    const before = seg.slice(0, seg.lastIndexOf('|'));
    // sed -n line/range extraction, e.g. sed -n '12,40p' FILE  or  sed -n '/a/,/b/p' FILE
    if (/\bsed\s+-n\b/.test(before)) return true;
    // awk range pattern, e.g. awk '/start/,/end/' FILE
    if (/\bawk\b[^|]*\/[^/]*\/\s*,\s*\/[^/]*\//.test(before)) return true;
    return false;
  };

  // Parse all <task> blocks.
  interface TaskInfo {
    name: string;
    files: string[];   // entries from <files>
    gateText: string;  // <verify>+<automated>+<acceptance_criteria> text
    reqText: string;   // <action>+<acceptance_criteria> text (requirement side)
  }
  const tasks: TaskInfo[] = [];
  for (const tc of extractTaggedBlocks(text, 'task', true)) {
    // Extract task name.
    const namem = extractTaggedBlocks(tc, 'name');
    const name = namem.length ? namem[0].trim() : 'unnamed';
    // Extract <files> entries.
    const filesArr = extractTaggedBlocks(tc, 'files');
    const filesText = filesArr.length ? filesArr[0] : '';
    const files = filesText.split(/[,\s]+/).map(s => s.trim()).filter(Boolean);
    // Gate text: <verify>/<automated>/<acceptance_criteria>.
    const gateFragments: string[] = [];
    for (const tag of ['verify', 'automated', 'acceptance_criteria']) gateFragments.push(...extractTaggedBlocks(tc, tag));
    // Requirement text: <action>/<acceptance_criteria>.
    const reqFragments: string[] = [];
    for (const tag of ['action', 'acceptance_criteria']) reqFragments.push(...extractTaggedBlocks(tc, tag));
    // Strip XML tags from gate text so segments containing embedded
    // XML closing tags (e.g. <automated>cmd</automated> nested inside <verify>)
    // don't bleed into the file-path token extraction.
    const rawGateText = gateFragments.join('\n');
    const gateText = rawGateText.replace(/<[^>]+>/g, ' ');
    tasks.push({
      name,
      files,
      gateText,
      reqText: reqFragments.join('\n'),
    });
  }

  if (tasks.length < 2) return { warnings, valid: true };

  // FIX 3 (extensionless known files): build a normalized set of ALL tasks' <files> entries
  // so that extensionless filenames like Dockerfile are also recognized as valid file tokens.
  const knownFiles = new Set<string>();
  for (const t of tasks) {
    for (const f of t.files) knownFiles.add(normPath(f));
  }

  // Extended looksLikePath: accepts known <files> entries even without an extension.
  const isFileLike = (token: string): boolean => {
    if (token.includes('*')) return false; // exclude globs
    if (looksLikePath(token)) return true;
    return knownFiles.has(normPath(token));
  };

  // Dedup key: (taskAIdx, taskBIdx, pat, file)
  const seen = new Set<string>();

  // For each task A, scan gate text for file-wide negative grep bans.
  for (let ai = 0; ai < tasks.length; ai++) {
    const taskA = tasks[ai];

    // Split gate text into shell segments (quote-aware, shared with #429 — #3611).
    const segments = taskA.gateText.split('\n').flatMap(splitShellSegments);

    for (const seg of segments) {
      if (!/grep/.test(seg)) continue;

      // FIX 5: Negation at a command boundary: start of segment, or after ; & | ( newline / then / do.
      // Also handles ! negating an entire pipeline (e.g. ! cat FILE | grep ...).
      const hasLeadingNot =
        // Direct ! grep: negation immediately before grep keyword
        /(?:^|[\n;&|(]|\bthen\b|\bdo\b)\s*!\s*grep/.test(seg) ||
        // Pipeline negation: ! at command boundary, grep appears in pipeline after |
        (/(?:^|[\n;&|(]|\bthen\b|\bdo\b)\s*!\s*\w/.test(seg) && /\|\s*grep\b/.test(seg));

      const hasCountZero = zeroCmp(seg);

      // Extract grep invocation and check for count.
      grepArgRe.lastIndex = 0;
      let pat: string | null = null;
      let file: string | null = null;
      let isBan = false;

      // FIX 4 helper: given a segment and the grep match end position, find the
      // file argument. First try the token immediately after PAT; if none qualifies,
      // try a cat/tac producer or < FILE redirect from the full segment.
      const resolveFileArg = (segment: string, afterPatStr: string): string | null => {
        // Primary: token immediately after PAT in the grep command
        const fileM = afterPatStr.match(/^\s+([^\s'"|>&;$()\[\]]+)/);
        const rawFile = fileM ? fileM[1] : null;
        if (rawFile && isFileLike(rawFile)) return rawFile;
        // FIX 4: For NON-region segments, also look for cat/tac producer or < FILE redirect
        const catM = segment.match(/\b(?:cat|tac)\s+([^\s'"|>&;()]+)/);
        if (catM && isFileLike(catM[1])) return catM[1];
        const redirM = segment.match(/<\s*([^\s'"|>&;()]+)/);
        if (redirM && isFileLike(redirM[1])) return redirM[1];
        return null;
      };

      // If leading !, it might be a count or a direct !grep
      if (hasLeadingNot && !hasCountZero) {
        // Direct ! grep PAT FILE form: grep opts PAT FILE
        // Extract PAT and FILE from the grep invocation
        grepArgRe.lastIndex = 0;
        let gm: RegExpExecArray | null;
        while ((gm = grepArgRe.exec(seg)) !== null) {
          const opts = gm[1];
          if (optsHaveInvert(opts)) continue; // -v form: not a ban
          // PAT
          const rawPat = gm[2] !== undefined ? gm[2] :
                         gm[3] !== undefined ? gm[3] :
                         gm[4] !== undefined && plausibleBare(gm[4]) ? gm[4] : null;
          if (!rawPat) continue;
          // FILE: next non-option token after PAT (or cat/tac/redirect in segment)
          const afterPat = seg.slice((gm.index || 0) + gm[0].length);
          const rawFile = resolveFileArg(seg, afterPat);
          if (rawFile) {
            pat = rawPat;
            file = rawFile;
            isBan = true;
          }
        }
      }

      if (!isBan && hasCountZero) {
        // count grep form: grep -c PAT FILE == 0 or [ $(grep -c PAT FILE) -eq 0 ]
        grepArgRe.lastIndex = 0;
        let gm: RegExpExecArray | null;
        while ((gm = grepArgRe.exec(seg)) !== null) {
          const opts = gm[1];
          if (!optsHaveCount(opts) || optsHaveInvert(opts)) continue;
          const rawPat = gm[2] !== undefined ? gm[2] :
                         gm[3] !== undefined ? gm[3] :
                         gm[4] !== undefined && plausibleBare(gm[4]) ? gm[4] : null;
          if (!rawPat) continue;
          const afterPat = seg.slice((gm.index || 0) + gm[0].length);
          const rawFile = resolveFileArg(seg, afterPat);
          if (rawFile) {
            pat = rawPat;
            file = rawFile;
            isBan = true;
          }
        }
      }

      if (!isBan || !pat || !file) continue;
      if (allow.has(pat)) continue;
      // Skip if region-scoped (grep downstream of a sed/awk pipe — region extracted)
      if (isRegionScoped(seg)) continue;

      // For each other task B: check if B's <files> includes FILE AND B's reqText contains PAT
      for (let bi = 0; bi < tasks.length; bi++) {
        if (bi === ai) continue;
        const taskB = tasks[bi];

        // FIX 2: Exact normalized match; basename fallback ONLY for unqualified gate files.
        const gateFile = normPath(file);
        const bMatchesFile = taskB.files.some((bf) => {
          const nbf = normPath(bf);
          if (nbf === gateFile) return true;
          // basename fallback only when the gate file is an unqualified bare filename (no dir separator)
          if (!gateFile.includes('/') && path.basename(nbf) === gateFile) return true;
          return false;
        });
        if (!bMatchesFile) continue;

        // FIX 1: Use linear-time patternRequiredIn instead of new RegExp (ReDoS-safe).
        const bRequiresPat = patternRequiredIn(pat, taskB.reqText);
        if (!bRequiresPat) continue;

        const dedupeKey = `${ai}:${bi}:${pat}:${file}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        warnings.push(
          `Region-scope conflict (#968): task "${taskA.name}" negative-greps "${pat}" file-wide on ${file}, ` +
          `but sibling task "${taskB.name}" requires it in the same file. ` +
          `A file-wide ban is unsatisfiable when a sibling needs the construct elsewhere — ` +
          `region-scope task "${taskA.name}"'s gate (sed -n/awk range then grep) or use an AST/test check. ` +
          `See planner-antipatterns.md "Region-Scoped Negative Gates", or add ` +
          `<!-- planner-region-allow: ${pat} --> if intentional.`,
        );
      }
    }
  }

  // This detector is warn-only: it never sets valid=false.
  return { warnings, valid: true as const };
}

// ─── #7276: a per-file `grep -c` compared with a number ──────────────────────

const GREP_WORD_RE = /(?<![\w-])[ef]?grep(?=\s)/g;
/** One shell word; an unquoted operator, parenthesis or backtick ends it. */
const SHELL_WORD_RE = /(?:\\.|'[^']*'|"(?:\\.|[^"\\])*"|[^\s'"\\|;&()<>\u0060])+/y;
const NUMBER_COMPARISON_RE =
  /(?:[=!]=|[<>]=?|=)\s*["'\u0060]?\d+(?!\w|[.-]\w)|-(?:eq|ne|gt|ge|lt|le)\s+["'\u0060]?(?:\d+|\$)/y;
/** What prose puts between a command and the value it states: "returns", "must be at least". */
const VERB_RE = /(?:(?:must|should)\s+)?(?:returns?|prints?|outputs?|reports?|equals?|is|be)\s+(?:(?:exactly|at\s+(?:least|most))\s+)?/y;
/**
 * A number stated without an operator. It must end the clause: "returns 0 for
 * every file", "returns 3 lines" and "prints 0, 1 or 2" state something else.
 */
const STATED_NUMBER_RE = /["'\u0060]?\d+["'\u0060]?(?:\s+match(?:es)?)?\s*(?:$|,(?!\s*\d|[^.;\u0060]*\b(?:per|each|every)\b)|[.;](?:\s|$)|[\])[#&|}<])/y;
const REDIRECT_RE = /(?:\d*|&)(?:>>?|<)&?\s*(?=[^\s()<>])/y;
/** The end of a command substitution or inline-code span (which may be bold), after an optional `|| true`. */
const COUNT_CLOSE_RE = /(?:\|\|\s*(?:true|:|echo\s+["']?0["']?)\s*)?([)\u0060])["']?(?:\*\*)?\s*/y;
/** `git grep -c` names the file even when it searches only one. */
const GIT_COMMAND_RE = /\bgit(?:\s+(?:-[Cc]\s+\S+|-[pP]|--[\w-]+(?:=\S*)?))*\s+$/;
/** A word that shows an unquoted command has ended and its sentence goes on. */
const CLAUSE_BREAK_RE = /[^./][,:.]$|^(?:and|or|but|then|so|when|while|with|exits?|status)$/i;
/** A file name, not a word of the sentence: a path, or a name such as Makefile or LICENSE. */
const FILE_NAME_RE = /[./$~]|^(?:[A-Z][a-z]+file|[A-Z]{2,})$/;
/** A shell comment or a `[HEAD=… EXPECT…]` baseline (#4309): what follows is not an argument. */
const ARGUMENTS_END_RE = /^(?:#|\[HEAD=)/;
const REVERSED_COMPARISON_RE = /\d["']?\s+(?:=\s+["']?\$\(|(?:[=!]=|-(?:eq|ne|gt|ge|lt|le))\s+["']?(?:\$\(|\u0060))\s*$/;
// eslint-disable-next-line local/named-args-spec-from-registry -- #7276: the arguments of a grep in a plan, not of a gsd-tools verb
const GREP_LONG_WITH_VALUE: ReadonlySet<string> = new Set([
  '--regexp', '--file', '--include', '--exclude', '--exclude-dir', '--exclude-from', '--max-count',
  '--after-context', '--before-context', '--context', '--binary-files', '--directories', '--devices', '--label',
]);

/** The arguments of one `grep`, read from `start` up to a comparison or the first operator. */
interface GrepArguments {
  end: number;
  count: boolean;
  recursive: boolean;
  noFilename: boolean;
  files: string[];
  compared: boolean;
}

/** What a sticky regex matches at `at`, or an empty string. */
function matchAt(re: RegExp, line: string, at: number): string {
  re.lastIndex = at;
  return re.exec(line)?.[0] ?? '';
}

/* eslint-disable local/named-args-spec-from-registry -- #7276: the arguments of a grep in a plan, not of a gsd-tools verb */
function readGrepArguments(line: string, start: number): GrepArguments {
  const args: GrepArguments = { end: start, count: false, recursive: false, noFilename: false, files: [], compared: false };
  let patternSeen = false;
  let optionsDone = false;
  let skipValue = false;
  for (;;) {
    while (/\s/.test(line[args.end] ?? '')) args.end++;
    if (!skipValue && matchAt(NUMBER_COMPARISON_RE, line, args.end) !== '') {
      args.compared = true;
      return args;
    }
    const redirect = matchAt(REDIRECT_RE, line, args.end);
    const word = matchAt(SHELL_WORD_RE, line, args.end + redirect.length);
    if (word === '' || ARGUMENTS_END_RE.test(word)) return args;
    args.end += redirect.length + word.length;
    if (redirect !== '') continue;
    if (skipValue) {
      skipValue = false;
    } else if (!optionsDone && word === '--') {
      optionsDone = true;
    } else if (!optionsDone && word.startsWith('--')) {
      const name = word.split('=')[0];
      if (name === '--count') args.count = true;
      if (name === '--recursive' || name === '--dereference-recursive') args.recursive = true;
      if (name === '--no-filename') args.noFilename = true;
      if (name === '--regexp' || name === '--file') patternSeen = true;
      skipValue = name === word && GREP_LONG_WITH_VALUE.has(name);
    } else if (!optionsDone && /^-[A-Za-z]/.test(word)) {
      // A flag that takes a value ends the cluster: the rest of the word, or the next word, is its value.
      const [, flags, valueFlag, value] = /^-([^efmABCdD]*)([efmABCdD]?)(.*)$/s.exec(word) as RegExpExecArray;
      if (flags.includes('c')) args.count = true;
      if (/[rR]/.test(flags)) args.recursive = true;
      if (flags.includes('h')) args.noFilename = true;
      if (valueFlag === 'e' || valueFlag === 'f') patternSeen = true;
      skipValue = valueFlag !== '' && value === '';
    } else if (!patternSeen) {
      patternSeen = true;
    } else {
      args.files.push(word);
    }
  }
}
/* eslint-enable local/named-args-spec-from-registry */

/**
 * Whether a line compares the raw output of `grep -c` with a number although
 * the grep is recursive or names several files (#7276). Quiet by design: a
 * count reduced to one number first (`grep -rc … | awk …`), a glob (how many
 * files it matches is not in the text), `-h` on one named file, and a count
 * captured in a variable that a later command compares.
 *
 * `isCommand` says that the whole line is shell. In prose only a backtick span
 * or a `$(` marks code. Outside them the words after `grep` may belong to the
 * sentence: a word that starts a new clause clears the line, and without `-r`
 * every word must look like a file name.
 */
function comparesPerFileCount(line: string, isCommand: boolean): boolean {
  GREP_WORD_RE.lastIndex = 0;
  let grep: RegExpExecArray | null;
  let end = 0;
  let inBackticks = false;
  while ((grep = GREP_WORD_RE.exec(line)) !== null) {
    const before = line.slice(end, grep.index);
    if ((before.match(/\u0060+/g) ?? []).length % 2 === 1) inBackticks = !inBackticks;
    const args = readGrepArguments(line, grep.index + grep[0].length);
    const { count, noFilename, files } = args;
    const recursive = args.recursive || GIT_COMMAND_RE.test(before);
    end = args.end;
    GREP_WORD_RE.lastIndex = end;
    if (!count || !(recursive || files.length > 1)) continue;
    if (noFilename && files.length === 1 && /\.\w+["']?$/.test(files[0])) continue;
    if (!isCommand && !inBackticks && !/\$\([^()\u0060]*$/.test(before)) {
      if (files.some((file) => CLAUSE_BREAK_RE.test(file))) continue;
      if (!recursive && !files.every((file) => FILE_NAME_RE.test(file))) continue;
    }
    if (args.compared) return true;
    COUNT_CLOSE_RE.lastIndex = end;
    const close = COUNT_CLOSE_RE.exec(line);
    // Outside a span, a backtick opens the next one: "grep -c x a.ts returns `0`".
    if (close === null || (close[1] === '\u0060' && !inBackticks)) continue;
    const afterClose = end + close[0].length;
    const verb = matchAt(VERB_RE, line, afterClose);
    const value = afterClose + verb.length;
    if (matchAt(NUMBER_COMPARISON_RE, line, line[value] === '\u0060' ? value + 1 : value) !== '') return true;
    if (verb !== '' && matchAt(STATED_NUMBER_RE, line, value) !== '') return true;
    if (REVERSED_COMPARISON_RE.test(before.replace(GIT_COMMAND_RE, ''))) return true;
  }
  return false;
}

/**
 * Issue #4024 — quantitative-criteria trap-shape scanner, the third plan-discipline
 * gate in this family (after #429's comment-echo gate and #968's file-wide
 * negative-gate conflict detector). #429/#968 judge `grep -c … == 0` shapes; this
 * scanner judges the OTHER quantitative criterion shapes that are provably traps
 * at HEAD, so a plan whose criteria are unsatisfiable-or-vacuous before any
 * executor touches them no longer passes `verify plan-structure` clean.
 *
 * Scope: criteria text only — `<acceptance_criteria>`, `<automated>`, and
 * `<verify>` blocks. Prose elsewhere in the plan (e.g. an explanatory
 * `<action>`) is not judged (fail-open; see the negative-space section of the
 * #4024 diagnosis).
 *
 * Ban list, each rule with a corrected arm asserted in tests (a rule that fires
 * on its own fix is a refusal, not a rule):
 *   R1 (error) exact count out of `grep -c` with N ≥ 2 — `grep -c` counts LINES,
 *       not matches. Hedged counts (`>=`, "at least"), `== 0` (the #429/#968
 *       family) and the `== 1` presence idiom stay clean.
 *       #7276: also any number compared with a `grep -c` that is recursive,
 *       names several files or is a `git grep` (comparesPerFileCount) — it
 *       prints one `file:count` line per file, so the comparison does not test
 *       the count.
 *   R2 (error) bulk observed-failing claims — "all N tests … observed failing" /
 *       "tests N through M … each … observed failing". A test asserting a
 *       non-change cannot go red before the change exists. Per-test
 *       "discriminates" wording and subset claims stay clean.
 *   R3 (error) `$VAR` unquoted in command position — zsh does not word-split an
 *       unquoted expansion, the command exits 127, and any arm reading its
 *       status passes vacuously.
 *   R4 (warn)  a fallible command (`git …`) in a non-final pipeline stage — the
 *       pipeline reports the LAST stage's status, so the failure is swallowed.
 *       Warn-only: the shape is ambiguous unless the criterion reads the status.
 *       #6602: in `<automated>`, also a command piped into `tail`, `head` or
 *       `grep` (hasPipedGate) — quiet when `pipefail` is on, when the next
 *       command reads bash's `PIPESTATUS`, or when the `grep` is the assertion.
 *   R5 (error) `wc` output compared by string equality (`… | wc -l | grep -x 0`)
 *       — BSD `wc` pads its output, so the comparison never matches.
 *   R6 (error) `git diff`/`git log` with a relative `HEAD~N` anchor — it names
 *       whatever commit happened to land (another session's). Bare `git diff`
 *       with no range is a WARNING: a committed change produces no output and
 *       the check passes, but an uncommitted-tree check is a legitimate idiom.
 *
 * Legitimate exit: `<!-- plan-criteria-allow: R# - reason -->` (house style of
 * `planner-discipline-allow`); the reason must be non-empty. Fail open: no
 * criteria zones → no findings; every parse is text-only, nothing executes.
 */
function scanQuantitativeCriteria(content: string): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];

  // Criteria zones: <acceptance_criteria>, <automated>, <verify>. A <verify>
  // block contains its <automated> child, so the same segment may be harvested
  // twice — dedupe findings by message below.
  const zones: { text: string; prose: boolean; automated: boolean }[] = [];
  for (const tag of ['acceptance_criteria', 'automated', 'verify'] as const) {
    for (const block of extractTaggedBlocks(content || '', tag)) {
      zones.push({ text: block, prose: tag === 'acceptance_criteria', automated: tag === 'automated' });
    }
  }
  if (zones.length === 0) return { errors, warnings };

  // Allow markers may sit anywhere in the plan (same as the sibling scanners).
  // The reason must be non-empty: `R1 - -->` is not an auditable exit.
  // #4309: the marker parser is shared with the baseline-notation scanner
  // (it also honors B1/B2; this scanner only ever asks about R ids).
  const allow = parseCriteriaAllowMarkers(content || '');

  const record = (bucket: string[], rule: string, message: string, seen: Set<string>): void => {
    if (allow.has(rule) || seen.has(message)) return;
    seen.add(message);
    bucket.push(message);
  };

  // A count-grep invocation (grep with -c / --count), per the #429 idiom.
  const countGrepRe =
    /grep((?:\s+-{1,2}[A-Za-z][A-Za-z-]*)+)\s+(?:'[^']*'|"[^"]*"|[^\s|>&;]+)/g;
  const optsHaveCount = (opts: string): boolean =>
    /(?:^|\s)-[A-Za-z]*c[A-Za-z]*(?=\s|$)/.test(opts) || /--count\b/.test(opts);
  const hasCountGrep = (s: string): boolean => {
    countGrepRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = countGrepRe.exec(s)) !== null) {
      if (optsHaveCount(m[1])) return true;
    }
    return false;
  };

  const seenErr = new Set<string>();
  const seenWarn = new Set<string>();

  for (const zone of zones) {
    // Same normalization as the sibling scanners (#3611): newline join,
    // backslash continuation join, entity-amp decode.
    const text = decodeEntityAmps(zone.text
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .replace(/\\\n/g, ' '));

    // R2 — bulk observed-failing prose (acceptance_criteria only). The gap
    // [^\n.]{0,120} keeps the subject and the claim adjacent within one
    // sentence, so the corrected arm (a subset claim, or "each test
    // discriminates") never fires.
    if (zone.prose) {
      const bulkRedRes = [
        /\ball\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+tests\b[^\n.]{0,120}?observed\s+fail/i,
        /\btests\s+\d+\s+through\s+\d+\b[^\n.]{0,120}?observed\s+fail/i,
      ];
      for (const re of bulkRedRes) {
        if (re.test(text)) {
          record(
            errors,
            'R2',
            '[plan-criteria R2] A bulk "all N tests / tests N through M were observed failing" criterion is ' +
              'unsatisfiable whenever any of the N tests asserts a non-change, which cannot go red before the ' +
              'change exists. Say "each test discriminates" (fails before the change, passes after), and attach a ' +
              'mutation record for any test that cannot be seen red.',
            seenErr,
          );
        }
      }
    }

    for (const seg of text.split('\n').flatMap(splitShellSegments)) {
      // R1 — exact count out of `grep -c` (N ≥ 2). Spaced `==`/`-eq` (the
      // #429 zeroCmp idiom, excluding assignments and >=/<=/!=), or the prose
      // "returns exactly N".
      if (hasCountGrep(seg) && !comparesPerFileCount(seg, zone.automated)) {
        const exact: number[] = [];
        let m: RegExpExecArray | null;
        const shellCmp = /\s==?\s*(\d+)\b/g;
        while ((m = shellCmp.exec(seg)) !== null) exact.push(parseInt(m[1], 10));
        const eqCmp = /-eq\s+(\d+)\b/g;
        while ((m = eqCmp.exec(seg)) !== null) exact.push(parseInt(m[1], 10));
        const proseCmp = /\breturns?\s+exactly\s+(\d+)\b/gi;
        while ((m = proseCmp.exec(seg)) !== null) exact.push(parseInt(m[1], 10));
        if (exact.some((n) => n >= 2)) {
          record(
            errors,
            'R1',
            '[plan-criteria R1] An exact count out of `grep -c` is a trap: `grep -c` counts LINES, not matches, ' +
              'so the criterion can be false at HEAD before any executor touches it. Use `>= 1`, `== 0`, or ' +
              '`grep -n` and read the line numbers.',
            seenErr,
          );
        }
      }

      // R3 — unquoted $VAR in command position (zsh does not word-split; the
      // command exits 127 and any arm reading its status passes vacuously).
      // The anchor tolerates a markdown list bullet and/or an inline-code
      // backtick before the command — criteria are prose lines like
      // "- `$NOKEY npx tsx x.ts` exits 0" — but nothing else: the expansion
      // must still be the FIRST token of the command itself.
      if (/^(?:[-*]\s*)?\u0060?\$[A-Z_][A-Z0-9_]*\s/.test(seg)) {
        record(
          errors,
          'R3',
          '[plan-criteria R3] `$VAR` unquoted in command position does not word-split under zsh — the shell ' +
            'looks for a command literally named by the whole expansion and exits 127, so any arm reading its ' +
            'status passes vacuously. Write the prefix inline or use a shell function.',
          seenErr,
        );
      }

      // R5 — `wc` output compared by string equality: BSD `wc` pads its output
      // (seven spaces then the number), so `grep -x 0` can never match.
      if (/\bwc\b/.test(seg) && /\bgrep\s+(?:-{1,2}[A-Za-z]*x[A-Za-z]*|--line-regexp)\s+['"]?\d+['"]?/.test(seg)) {
        record(
          errors,
          'R5',
          '[plan-criteria R5] `wc` output compared by string equality is unsatisfiable on BSD `wc`, which pads ' +
            'its output before the number. Compare numerically: `test "$n" -eq 0`, or `tr -d \' \'` first.',
          seenErr,
        );
      }

      // R6 — relative HEAD~N anchors name whatever commit happened to land;
      // a bare `git diff` with no range makes a committed change invisible.
      if (/\bgit\s+(?:diff|log)\b[^\n|;&]*\bHEAD~\d+/.test(seg)) {
        record(
          errors,
          'R6',
          '[plan-criteria R6] `git diff`/`git log` with a relative `HEAD~N` anchor names whatever commit ' +
            'happened to land last — in a repository with parallel sessions that is another session\'s commit. ' +
            'Pin an explicit range: `<sha>^..<sha>`.',
          seenErr,
        );
      } else {
        // The argument span ends at the closing backtick of an inline-code
        // span ("`git diff` shows ..."), at a redirection, or at a chain
        // operator — trailing prose must never read as diff arguments.
        const bareDiff = /\bgit\s+diff\b([^\u0060\n|;&<>]*)/.exec(seg);
        if (bareDiff) {
          const rest = bareDiff[1].trim();
          // Bare or flags-only (no rev, range, or path): ambiguous between an
          // uncommitted-tree check (legitimate) and a committed-change check
          // (vacuously clean) — warn, never error.
          if (rest === '' || /^-{1,2}[A-Za-z-]+$/.test(rest)) {
            record(
              warnings,
              'R6',
              '[plan-criteria R6] Bare `git diff` with no revision range produces no output for a COMMITTED ' +
                'change, so the criterion passes vacuously. Pin an explicit range (`<sha>^..<sha>`) unless the ' +
                'check is intentionally about the uncommitted tree.',
              seenWarn,
            );
          }
        }
      }
    }

    // R1 (#7276) — a per-file count compared with a number. Judged by line:
    // splitShellSegments cuts at the `||` of `$(grep -rc … || true)`.
    if (text.split('\n').some((line) => comparesPerFileCount(line, zone.automated))) {
      record(
        errors,
        'R1',
        '[plan-criteria R1] `grep -c` with `-r` or several files, or as `git grep`, prints one `file:count` line ' +
          'per file, not a number, so comparing its output with a number does not test the count. For "absent ' +
          'under this path" use `test -e path && ! grep -rq \'PATTERN\' path`; for "count under this path" use ' +
          '`test -e path && test "$(grep -r \'PATTERN\' path | wc -l)" -ge N`. Without the `test -e`, a path that ' +
          'does not exist reads as no match; several paths need one `test -e` each.',
        seenErr,
      );
    }

    // R4 — a pipeline reports its LAST stage's status, so an earlier `git` failure is swallowed.
    // Warn-only (#7113). The `<automated>` blocks of a `<verify>` are their own zone.
    const gitText = zone.automated || zone.prose ? text : stripTaggedBlocks(text, 'automated', false, true);
    if ((zone.automated ? joinQuotedLines(gitText) : gitText).split('\n').some((line) => gitFeedsPipe(line, !zone.automated))) {
      record(
        warnings,
        'R4',
        '[plan-criteria R4] A fallible `git` in a non-final pipeline stage is swallowed — the pipeline reports ' +
          'the last stage\'s status, so a broken command reads as clean. Capture the status first.',
        seenWarn,
      );
    }

    // R4 (#6602) — a gating command piped into `tail`, `head` or `grep`: the
    // check reports that program's status. Judged in `<automated>` only (a
    // prose criterion is read, not run for its status).
    if (zone.automated && hasPipedGate(text)) {
      record(
        warnings,
        'R4',
        '[plan-criteria R4] A gating command piped into `tail`, `head` or `grep` reports that program\'s ' +
          'status, so a failing command reads as clean. Capture the output first and filter the capture ' +
          '(`out=$(cmd) && tail -n 20 <<<"$out"`; bash or zsh), or, where the filter only trims output, run ' +
          'the command unpiped and have it print less. `set -o pipefail` before the pipeline also makes a failing ' +
          'command fail the check when the last stage reads all of its input (`tail`, `grep -c`). This warning ' +
          'is not raised once `pipefail` is on, but with `head`, `grep -q` or `grep -m`, which stop reading ' +
          'early, a passing command can exit 141, and under `!` a failing one can pass.',
        seenWarn,
      );
    }
  }

  return { errors, warnings };
}

// ─── Plan-task structure validation (#2444) ──────────────────────────────────

/**
 * Per-task structural information extracted from a PLAN.md `<tasks>` block.
 * Captures the task's `type` attribute (so `checkpoint:*` tasks validate
 * against their type-specific canonical field set per
 * `gsd-core/references/checkpoints.md`) plus presence flags for every tag the
 * validator cares about. Pure data — no I/O.
 */
interface PlanTaskInfo {
  name: string;
  /** Lowercased `type` attribute value, or '' when the opening tag has no type. */
  type: string;
  hasName: boolean;
  // auto-task fields
  hasFiles: boolean;
  hasAction: boolean;
  hasVerify: boolean;
  hasDone: boolean;
  // checkpoint:human-verify fields
  hasWhatBuilt: boolean;
  hasHowToVerify: boolean;
  // checkpoint:decision fields
  hasDecision: boolean;
  hasOptions: boolean;
  /** `auto_select` attribute value from the opening `<task>` tag, or null if absent (#4095). */
  autoSelect: string | null;
  /** `id` attribute of every `<option id="…">` found inside `<options>…</options>`, in document order (#4095). */
  optionIds: string[];
  // checkpoint:human-action fields
  hasInstructions: boolean;
  hasVerification: boolean;
  // cross-checkpoint common
  hasResumeSignal: boolean;
  /** Task child tags that do not open and close in balance inside `<task>` (#6961). */
  unbalancedTags: string[];
}

const TASK_CHILD_TAG_SET = new Set<string>([
  'name',
  'files',
  'read_first',
  'action',
  'acceptance_criteria',
  'verify',
  'automated',
  'fails_when',
  'done',
  'what-built',
  'how-to-verify',
  'decision',
  'options',
  'instructions',
  'verification',
  'resume-signal',
]);
const TASK_CHILD_TAG_RE = /<(\/?)([a-z][a-z0-9_-]*)(?:\s[^>]{0,1000})?>/g;

function findUnbalancedTaskChildTags(body: string): string[] {
  const fenced = stripFencedCode(body);
  const noFences = fenced.unterminatedFence ? body : fenced.text;
  const stripped = stripInlineCode(noFences);
  const depth = new Map<string, number>();
  const unbalanced = new Set<string>();

  TASK_CHILD_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TASK_CHILD_TAG_RE.exec(stripped)) !== null) {
    const [full, slash, tag] = match;
    if (!TASK_CHILD_TAG_SET.has(tag)) continue;
    if (slash === '' && full.endsWith('/>')) continue;
    if (slash === '/') {
      const prev = depth.get(tag) ?? 0;
      if (prev <= 0) {
        unbalanced.add(tag);
      } else {
        depth.set(tag, prev - 1);
      }
    } else {
      depth.set(tag, (depth.get(tag) ?? 0) + 1);
    }
  }
  for (const [tag, count] of depth.entries()) {
    if (count !== 0) unbalanced.add(tag);
  }
  return [...unbalanced];
}

/**
 * Single pass over `<task ...>…</task>` blocks. The body pattern is
 * ReDoS-safe stop-at-next-open (mirrors `taggedBlockPattern` in
 * markdown-sectionizer.cts): bounded attributes (`[^>]{0,1000}`) and a body
 * boundary that terminates at the NEXT `<task[\s>]` opening, so a document
 * full of unclosed `<task>` openings scans linearly. Captures both the
 * attribute string (group 1, so the `type=` selector is not lost the way it is
 * with `extractTaggedBlocks`) and the body (group 2).
 */
const PLAN_TASK_BLOCK_RE = /<task(\s[^>]{0,1000})?>((?:(?!<task[\s>])[\s\S])*?)<\/task>/g;

/**
 * Extract one `PlanTaskInfo` per `<task …>…</task>` block in `content`.
 *
 * Why a dedicated regex instead of `extractTaggedBlocks('task', true)`:
 * `extractTaggedBlocks` discards the opening tag, so the task's `type=`
 * attribute (which selects the validation branch) is lost. This helper
 * captures both the attribute string and the body in one pass, then reuses
 * `extractTaggedBlocks` on the body for sub-element extraction.
 */
function extractPlanTaskInfos(content: string): PlanTaskInfo[] {
  const infos: PlanTaskInfo[] = [];
  if (typeof content !== 'string' || content.length === 0) return infos;

  PLAN_TASK_BLOCK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PLAN_TASK_BLOCK_RE.exec(content)) !== null) {
    const attrs = match[1] ?? '';
    const body = match[2] ?? '';

    const typeMatch = attrs.match(/\btype\s*=\s*["']?([\w:-]+)/i);
    const type = typeMatch ? typeMatch[1].toLowerCase() : '';

    const nameArr = extractTaggedBlocks(body, 'name');
    const hasName = nameArr.length > 0;
    const name = hasName ? nameArr[0].trim() : '';

    // `(?:^|\s)` (not `\b`) so a hyphenated attribute ending in `auto_select`
    // can never be mistaken for the real attribute — the same defensive
    // anchor as extractOptionIds' `id` match below (#4095).
    const autoSelectMatch = attrs.match(/(?:^|\s)auto_select\s*=\s*["']([^"']*)["']/);
    const autoSelect = autoSelectMatch ? autoSelectMatch[1] : null;

    const optionsArr = extractTaggedBlocks(body, 'options');
    const optionIds = optionsArr.length > 0 ? extractOptionIds(optionsArr[0]) : [];

    infos.push({
      name,
      type,
      hasName,
      // #3193: child-tag presence uses /<tag[\s>]/ (attribute-tolerant) so an
      // opener like <verify type="auto"> still counts as present, matching how
      // the parent <task type="…"> is read by PLAN_TASK_BLOCK_RE. The [\s>]
      // terminator (not \b) keeps <verify> from satisfying <verification> and
      // prevents a hyphenated sibling like <verify-mode> from masking <verify>.
      hasFiles: /<files[\s>]/.test(body),
      hasAction: /<action[\s>]/.test(body),
      hasVerify: /<verify[\s>]/.test(body),
      hasDone: /<done[\s>]/.test(body),
      hasWhatBuilt: /<what-built[\s>]/.test(body),
      hasHowToVerify: /<how-to-verify[\s>]/.test(body),
      hasDecision: /<decision[\s>]/.test(body),
      hasOptions: /<options[\s>]/.test(body),
      autoSelect,
      optionIds,
      hasInstructions: /<instructions[\s>]/.test(body),
      hasVerification: /<verification[\s>]/.test(body),
      hasResumeSignal: /<resume-signal[\s>]/.test(body),
      unbalancedTags: findUnbalancedTaskChildTags(body),
    });

    // Guard against zero-length matches looping forever.
    if (match.index === PLAN_TASK_BLOCK_RE.lastIndex) {
      PLAN_TASK_BLOCK_RE.lastIndex++;
    }
  }
  return infos;
}

/**
 * Extract the `id` attribute of every `<option id="…">` opening tag found in
 * `optionsBody` (the inner text of one `<options>…</options>` block), in
 * document order. Bounded attribute scan (`[^>]{0,500}`), mirroring the same
 * ReDoS-safe idiom `extractPlanTaskInfos` uses for the `<task type="…">`
 * attribute string — this file's established pattern for reading an
 * attribute value without a general XML parser (#4095).
 */
function extractOptionIds(optionsBody: string): string[] {
  const ids: string[] = [];
  if (typeof optionsBody !== 'string' || optionsBody.length === 0) return ids;

  const OPTION_OPEN_RE = /<option(\s[^>]{0,500})?>/g;
  let match: RegExpExecArray | null;
  while ((match = OPTION_OPEN_RE.exec(optionsBody)) !== null) {
    const attrs = match[1] ?? '';
    // `(?:^|\s)` (not `\b`) so a decoy attribute like `data-id="…"` inside
    // the same opening tag cannot be mistaken for the real `id` — `\b`
    // matches at the `-`→`i` boundary too, which `.match()`'s
    // first-hit-wins semantics would then silently prefer (#4095).
    const idMatch = attrs.match(/(?:^|\s)id\s*=\s*["']([^"']{1,200})["']/);
    if (idMatch) ids.push(idMatch[1]);

    if (match.index === OPTION_OPEN_RE.lastIndex) {
      OPTION_OPEN_RE.lastIndex++;
    }
  }
  return ids;
}

function isCheckpointType(type: string): boolean {
  return type.startsWith('checkpoint:');
}

/**
 * Validate one plan task's structure against its type-specific canonical field
 * set (per `gsd-core/references/checkpoints.md`):
 *   - `checkpoint:human-verify` requires `<what-built>` / `<how-to-verify>` /
 *      `<resume-signal>` (the "checkpoint triple").
 *   - `checkpoint:decision` requires `<decision>` / `<options>` /
 *      `<resume-signal>`.
 *   - `checkpoint:human-action` requires `<action>` / `<instructions>` /
 *      `<verification>` / `<resume-signal>`.
 *   - Unknown `checkpoint:*` subtypes require only the universal
 *      `<resume-signal>` (forward-compat — newer checkpoint types registered
 *      in the reference don't need a verifier change to pass structure
 *      validation).
 *   - All other types (`auto`, `tracer`, `manual`, bare `<task>`, …) keep the
 *      historical `<action>` / `<verify>` / `<done>` / `<files>` requirements.
 */
function validatePlanTaskStructure(task: PlanTaskInfo): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const taskName = task.hasName ? task.name : 'unnamed';

  if (!task.hasName) {
    errors.push('Task missing <name> element');
  }

  for (const tag of task.unbalancedTags) {
    errors.push(`Task '${taskName}' has unbalanced <${tag}> tag`);
  }

  if (isCheckpointType(task.type)) {
    if (!task.hasResumeSignal) {
      errors.push(`Task '${taskName}' missing <resume-signal>`);
    }
    switch (task.type) {
      case 'checkpoint:human-verify':
        if (!task.hasWhatBuilt) errors.push(`Task '${taskName}' missing <what-built>`);
        if (!task.hasHowToVerify) errors.push(`Task '${taskName}' missing <how-to-verify>`);
        break;
      case 'checkpoint:decision':
        if (!task.hasDecision) errors.push(`Task '${taskName}' missing <decision>`);
        if (!task.hasOptions) errors.push(`Task '${taskName}' missing <options>`);
        if (task.autoSelect !== null) {
          if (task.autoSelect.length === 0) {
            errors.push(`Task '${taskName}' auto_select is empty — name an <option id="…">`);
          } else if (task.hasOptions && !task.optionIds.includes(task.autoSelect)) {
            errors.push(
              `Task '${taskName}' auto_select="${task.autoSelect}" does not match any `
                + `<option id="…"> (available: ${task.optionIds.join(', ') || 'none'})`,
            );
          }
        }
        break;
      case 'checkpoint:human-action':
        if (!task.hasAction) errors.push(`Task '${taskName}' missing <action>`);
        if (!task.hasInstructions) errors.push(`Task '${taskName}' missing <instructions>`);
        if (!task.hasVerification) errors.push(`Task '${taskName}' missing <verification>`);
        break;
      default:
        // Unknown checkpoint:* subtype: <resume-signal> is the only universal
        // requirement (forward-compat).
        break;
    }
  } else {
    if (!task.hasAction) errors.push(`Task '${taskName}' missing <action>`);
    if (!task.hasVerify) warnings.push(`Task '${taskName}' missing <verify>`);
    if (!task.hasDone) warnings.push(`Task '${taskName}' missing <done>`);
    if (!task.hasFiles) warnings.push(`Task '${taskName}' missing <files>`);
  }

  return { errors, warnings };
}

// ─── Gate verb exit status (#5170, ADR-5057 §4) ──────────────────────────────────────────────────
//
// A verb that returns a verdict is evaluated by callers that branch on the exit status: exit 0 and
// exit 1 are verdicts (the JSON on stdout is authoritative), any other status means the verb could
// not look. Each verb builds a real GateVerdict and declares its exit from `gateExitOutcome` — no
// verb picks its own code.

/**
 * A verb's target file as evidence. An absent file is `none`; an EMPTY file is `found ''` (a plan
 * that exists but is empty is not "File not found"); any other failure is `unreadable`.
 */
function readVerbFile(fullPath: string): Evidence<string> {
  try {
    const content = safeReadFile(fullPath);
    return content === null ? evidenceNone<string>() : evidenceFound(content);
  } catch (err) {
    return evidenceFromError<string>(err, fullPath);
  }
}

/** Print a verb's verdict payload, then declare its exit. Declared after output(), which rewrites the pending-outcome cell. */
function emitVerbVerdict(verdict: GateVerdict, mode: GateExitMode, raw: boolean, rawLabel?: string): void {
  output(verdict.payload, raw, rawLabel);
  declareGateExit(verdict, mode);
}

/** A verb whose result is valid/invalid: invalid is a negative verdict (exit 1 in status mode). */
function validityVerdict(valid: boolean, payload: Record<string, unknown>): GateVerdict {
  return gateVerdict(valid ? 'pass' : 'block', !valid, payload);
}

/**
 * The "could not evaluate" verdict for a verb's target file that is not `found` (outcome `unreadable`,
 * exit UNAVAILABLE — an absent file and an unreadable one alike). The caller emits it through
 * `emitVerbVerdict` on its own return path, so every path out of a verb visibly declares its exit.
 */
function unreadableFileVerdict(evidence: Exclude<Evidence<string>, { kind: 'found' }>, displayPath: string): GateVerdict {
  const payload: Record<string, unknown> = evidence.kind === 'none'
    ? { error: 'File not found', path: displayPath }
    : { error: 'File unreadable', path: displayPath, read_error: evidence.reason };
  return gateUnreadable(false, payload);
}

/**
 * Issue #4927 — a PLAN.md can be cut off by a tool that still reported the write
 * as successful (runtimes cap tool-call output; a ~450-line plan stopped inside
 * an XML tag). The planner and the plan checker both run `verify plan-structure`
 * on every plan, so this is where a silent partial write is caught, independent
 * of what the write call returned.
 *
 * Three signals, each a strong sign of a partial file and none of them a shape a
 * finished plan carries:
 *   - the incremental-write sentinel (`<!-- gsd:write-continue -->`) left behind
 *     (the planner's large-file fallback never removed it);
 *   - `<tasks>` opened and never closed;
 *   - the file ends inside a tag (`...</ta`). Prose such as `a < b` does not
 *     match: a tag needs a name character straight after the `<` or `</`.
 */
function scanPlanTruncation(content: string): string[] {
  const errors: string[] = [];
  const text = content || '';
  if (/<!--\s*gsd:write-continue\s*-->/.test(text)) {
    errors.push(
      'Plan appears truncated: the incremental-write sentinel `<!-- gsd:write-continue -->` is still present — '
      + 'the last section was never written. Finish the write (or re-write the plan) before treating it as complete.',
    );
  }
  if (/<tasks>/.test(text) && !/<\/tasks>/.test(text)) {
    errors.push(
      'Plan appears truncated: `<tasks>` is opened but `</tasks>` never appears — the file was cut off before the task list ended.',
    );
  }
  const trimmed = text.replace(/\s+$/, '');
  const lastLt = trimmed.lastIndexOf('<');
  if (lastLt !== -1 && trimmed.indexOf('>', lastLt) === -1 && /^<\/?[A-Za-z_!][^<>]{0,200}$/.test(trimmed.slice(lastLt))) {
    errors.push(
      `Plan appears truncated: the file ends inside a tag (\`${trimmed.slice(lastLt).slice(0, 40)}\`) — the write stopped mid-payload.`,
    );
  }
  return errors;
}

function cmdVerifyPlanStructure(ctx: ProjectContext, filePath: string, raw: boolean, opts: { replay?: boolean } = {}): void {
  requireProjectContext(ctx, 'cmdVerifyPlanStructure');
  if (!filePath) {
    error('file path required');
  }
  if (filePath.includes('\0')) { error('file path contains null bytes'); }
  const fullPath = path.isAbsolute(filePath) ? filePath : path.join(ctx.projectRoot, filePath);
  const read = readVerbFile(fullPath);
  if (read.kind !== 'found') {
    emitVerbVerdict(unreadableFileVerdict(read, filePath), 'status', raw);
    return;
  }
  const content = read.value;

  // #2701: fail loud on NUL/binary corruption before structure checks. A
  // structurally intact-but-NUL-corrupted plan otherwise passes as valid and is
  // silently skipped by recursive/binary-skipping searchers downstream.
  const encErr = textEncodingError(content, filePath);
  if (encErr) {
    emitVerbVerdict(validityVerdict(false, { valid: false, errors: [encErr] }), 'status', raw);
    return;
  }

  const fm = extractFrontmatter(content, fullPath);
  const errors: string[] = [];
  const warnings: string[] = [];

  // #4927: a plan the write tool reported as written but that ends mid-payload.
  errors.push(...scanPlanTruncation(content));

  for (const field of PLAN_REQUIRED_FIELDS) {
    if (fm[field] === undefined) errors.push(`Missing required frontmatter field: ${field}`);
  }

  const extractedTasks = extractPlanTaskInfos(content);
  const tasks: Record<string, unknown>[] = [];
  for (const task of extractedTasks) {
    const verdict = validatePlanTaskStructure(task);
    errors.push(...verdict.errors);
    warnings.push(...verdict.warnings);
    tasks.push({
      name: task.hasName ? task.name : 'unnamed',
      type: task.type,
      hasFiles: task.hasFiles,
      hasAction: task.hasAction,
      hasVerify: task.hasVerify,
      hasDone: task.hasDone,
    });
  }

  if (tasks.length === 0) warnings.push('No <task> elements found');

  if (
    fm['wave'] &&
    parseInt(fm['wave'] as string) > 1 &&
    (!fm['depends_on'] ||
      (Array.isArray(fm['depends_on']) && (fm['depends_on'] as unknown[]).length === 0))
  ) {
    warnings.push('Wave > 1 but depends_on is empty');
  }

  const hasCheckpoints = /<task\s+type=["']?checkpoint/.test(content);
  // eslint-disable-next-line @typescript-eslint/no-base-to-string -- FrontmatterValue comparison
  if (hasCheckpoints && fm['autonomous'] !== 'false' && String(fm['autonomous']) !== 'false') {
    errors.push('Has checkpoint tasks but autonomous is not false');
  }

  // #6302 (ADR-3711 D1/D4): a plan naming a foreign executor must be one that executor can run to the
  // end. A spawned process cannot raise a checkpoint back to the host, and `agent_hint` names a host
  // subagent where `executor_runtime` names a foreign process, so the two never share a plan.
  // Independent of `workflow.cross_runtime_execution`: the refusal is about the plan, not the gate.
  const declaredExecutorRuntime = typeof fm['executor_runtime'] === 'string' ? fm['executor_runtime'].trim() : '';
  if (declaredExecutorRuntime !== '') {
    // The value later becomes a registry lookup key and part of a spawned command's identity (ADR-3711 D2),
    // so it is held to a bare id: the segment rule of `execute.models.<runtime>`, and never a leading dash
    // (a flag-shaped value is the hazard resolveOrchestratorExec's own leading-dash guards exist for).
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(declaredExecutorRuntime)) {
      errors.push('executor_runtime must be a runtime id (letters, digits, underscore and dash only, not starting with a dash)');
    }
    // eslint-disable-next-line @typescript-eslint/no-base-to-string -- FrontmatterValue comparison
    if (hasCheckpoints || String(fm['autonomous']) === 'false') {
      errors.push('executor_runtime cannot be set on a plan with checkpoint tasks or autonomous: false — a foreign executor cannot raise a checkpoint back to the host');
    }
    const declaredAgentHint = typeof fm['agent_hint'] === 'string' ? fm['agent_hint'].trim() : '';
    if (declaredAgentHint !== '') {
      errors.push('executor_runtime and agent_hint cannot both be set — agent_hint names a host subagent, executor_runtime names a foreign process');
    }
  }

  // #1951: a decision rated one-way is supposed to be confirmed before it is
  // walked through. Warn (never error — <reversibility> stays additive) when a
  // one-way rating has no checkpoint:decision anywhere ahead of it in the plan,
  // which is the planner emitting the rating but skipping the gate.
  const decisionCheckpointOffsets: number[] = [];
  for (const m of content.matchAll(/<task\s+type=["']?checkpoint:decision/g)) {
    if (m.index !== undefined) decisionCheckpointOffsets.push(m.index);
  }
  for (const m of content.matchAll(/<reversibility\s[^>]*rating=["']?one-way/g)) {
    const at = m.index;
    if (at === undefined) continue;
    if (!decisionCheckpointOffsets.some((offset) => offset < at)) {
      warnings.push(
        'Task rated <reversibility rating="one-way"> has no preceding checkpoint:decision — '
          + 'a one-way door must be confirmed before the agent walks through it (unless the decision is already settled '
          + 'in CONTEXT.md, an ingested ADR, or an answered checkpoint)',
      );
    }
  }

  const echoScan = scanNegativeGrepCommentEcho(content);
  errors.push(...echoScan.errors);
  warnings.push(...echoScan.warnings);

  const conflictScan = scanFileWideNegativeGateConflict(content);
  warnings.push(...conflictScan.warnings);

  // #4024: quantitative-criteria trap shapes (exact grep -c counts, bulk
  // observed-failing claims, $VAR command position, swallowed pipeline
  // stages, wc string-equality, relative git anchors).
  const quantScan = scanQuantitativeCriteria(content);
  errors.push(...quantScan.errors);
  warnings.push(...quantScan.warnings);

  // #4309: criterion baseline notation (B1 non-discriminating, B2 legacy
  // comment). Parse failures are statuses only and never change validity.
  const baselineScan = scanBaselineNotation(content);
  errors.push(...baselineScan.errors);
  warnings.push(...baselineScan.warnings);

  // #4310: opt-in replay (ADR-4310). Advisory: mismatches are warnings, statuses never change validity.
  let replayReport: ReplayReport | null = null;
  if (opts.replay === true) {
    // #6879 (ADR-4908 §3): the replayed commands read code, so they and the HEAD they report belong to the
    // checkout the process runs in, not to the root that holds `.planning`.
    // Only while git answered: outside git, or when git degrades, the context's worktreeRoot is the start
    // directory (possibly a subdirectory), so the project root keeps the replay where it ran before.
    const projectDir = path.resolve(ctx.provenance.reason === 'ok' ? ctx.worktreeRoot : ctx.projectRoot);
    const head = execGit(['rev-parse', 'HEAD'], { cwd: projectDir, timeout: 5000 });
    const headSha = head.exitCode === 0 && /^[0-9a-f]{40}$/.test(head.stdout) ? head.stdout : null;
    const replayEnv = { ...process.env, ...readOnlyGitEnv(), GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_PAGER: 'cat', PAGER: 'cat' };
    // Fail closed: an operand that exists but cannot be shown to resolve inside the project is refused.
    const isInsideRoot = (candidate: string): boolean => {
      const st = statEvidence(path.resolve(projectDir, candidate));
      return st.kind === 'none' || (st.kind === 'found' && tryWithinRoot(candidate, projectDir) !== null);
    };
    replayReport = replayBaselineCriteria(content, {
      isInsideRoot,
      run: (argv, { timeoutMs }) => execArgvQuarantined(argv[0], argv.slice(1), {
        cwd: projectDir,
        env: replayEnv,
        timeout: timeoutMs,
        maxBuffer: REPLAY_LIMITS.OUTPUT_CAP_BYTES,
      }),
      now: () => Date.now(),
      headSha,
    });
    warnings.push(...replayReport.warnings);
  }

  emitVerbVerdict(
    validityVerdict(errors.length === 0, {
      valid: errors.length === 0,
      errors,
      warnings,
      task_count: tasks.length,
      tasks,
      frontmatter_fields: Object.keys(fm),
      // #4309: appended keys (additive payload).
      baseline_notation_count: baselineScan.notationCount,
      baseline_findings: baselineScan.findings,
      baseline_statuses: baselineScan.statuses,
      ...(replayReport === null ? {} : {
        replay: {
          head_sha: replayReport.head_sha,
          results: replayReport.results,
          mismatch_count: replayReport.mismatch_count,
          statuses: replayReport.statuses,
        },
      }),
    }),
    'status',
    raw,
    errors.length === 0 ? 'valid' : 'invalid',
  );
}

function cmdVerifyPhaseCompleteness(ctx: ProjectContext, phase: string, raw: boolean): void {
  requireProjectContext(ctx, 'cmdVerifyPhaseCompleteness');
  const cwd = ctx.projectRoot;
  if (!phase) {
    error('phase required');
  }
  const rootCtx = ctx;
  const phaseInfoRaw = findPhaseInternal(rootCtx, phase, undefined, phaseDirectoryOptions(rootCtx));
  if (!phaseInfoRaw || !(phaseInfoRaw as unknown as Record<string, unknown>)['found']) {
    // An unresolvable phase is "could not look" (#5170): there is no phase to evaluate.
    emitVerbVerdict(gateUnreadable(false, { error: 'Phase not found', phase }), 'status', raw);
    return;
  }
  const phaseInfo = phaseInfoRaw as unknown as Record<string, unknown>;

  const errors: string[] = [];
  const warnings: string[] = [];
  const phaseDir = path.join(cwd, phaseInfo['directory'] as string);

  // #3183 (lint-plan-count-drift / ADR-3180 Decision 2): source plans/
  // summaries and their pairing from the single owner (scanPhasePlans +
  // planCompletion/findOrphanSummaries) instead of a bespoke
  // root-only `-PLAN.md`/`-SUMMARY.md` filter and exact-suffix-stem
  // Set-diff. The prior pairing missed bare PLAN.md/SUMMARY.md, nested
  // (#3139 layout) plans, and any of the canonical pairing's other
  // recognized naming forms — producing false "Plans without summaries" /
  // "Summaries without plans" for names it could not recognize as paired
  // (the same failure class #1988/#2648 fixed for the owner's own callers).
  // Only SCOPE.COMPLETE is a real answer: an existing nested plans/ that could not be read (TRUNCATED)
  // would hand the check a short plan set and report the unseen plans as nothing (#5170).
  const scan = readPlanScanEvidence(phaseDir);
  if (scan.kind === 'unreadable') {
    emitVerbVerdict(gateUnreadable(false, { error: 'Cannot read phase directory' }), 'status', raw);
    return;
  }
  const { planFiles, summaryFiles } = scan.value;

  // #7392: a `status: blocked` SUMMARY is not a completion record; the error says which it is.
  const { incompletePlans, blockedPlans } = planScanMod.planCompletion(phaseDir, planFiles, summaryFiles);
  const blocked = new Set(blockedPlans);
  const unsummarized = incompletePlans.filter((plan) => !blocked.has(plan));
  if (unsummarized.length > 0) {
    errors.push(`Plans without summaries: ${unsummarized.map(planScanMod.printableName).join(', ')}`);
  }
  if (blockedPlans.length > 0) {
    errors.push(
      `Plans not complete, their SUMMARY says status: blocked: ${blockedPlans.map(planScanMod.printableName).join(', ')}. ` +
        'Run each plan again, or retire it with `status: superseded` in its PLAN frontmatter.',
    );
  }

  const orphanSummaries = findOrphanSummaries(planFiles, summaryFiles);
  if (orphanSummaries.length > 0) {
    warnings.push(`Summaries without plans: ${orphanSummaries.map(planScanMod.printableName).join(', ')}`);
  }

  emitVerbVerdict(
    validityVerdict(errors.length === 0, {
      complete: errors.length === 0,
      phase: phaseInfo['phase_number'],
      plan_count: planFiles.length,
      // Every SUMMARY file the scan lists, blocked ones included: not a count of completed plans.
      summary_count: summaryFiles.length,
      incomplete_plans: incompletePlans,
      orphan_summaries: orphanSummaries,
      errors,
      warnings,
    }),
    'status',
    raw,
    errors.length === 0 ? 'complete' : 'incomplete',
  );
}

// #4678: citations may carry a trailing line suffix (":42", ":1-20") that
// describes a location inside the file, not part of the path itself.
function stripLineSuffix(ref: string): string {
  return ref.replace(/:\d+(?:-\d+)?$/, '');
}

function cmdVerifyReferences(ctx: ProjectContext, filePath: string, raw: boolean): void {
  requireProjectContext(ctx, 'cmdVerifyReferences');
  const cwd = ctx.projectRoot;
  if (!filePath) {
    error('file path required');
  }
  const fullPath = path.isAbsolute(filePath) ? filePath : path.join(cwd, filePath);
  const read = readVerbFile(fullPath);
  if (read.kind !== 'found') {
    emitVerbVerdict(unreadableFileVerdict(read, filePath), 'status', raw);
    return;
  }
  const content = read.value;

  const found: string[] = [];
  const missing: string[] = [];
  // A reference whose path could not be examined (EACCES on a parent ...) is neither found nor missing.
  const unexaminable: { ref: string; reason: string }[] = [];
  const probeRef = (cleanRef: string, resolved: string): void => {
    const probe = statEvidence(resolved);
    if (probe.kind === 'found') found.push(cleanRef);
    else if (probe.kind === 'none') missing.push(cleanRef);
    else unexaminable.push({ ref: cleanRef, reason: probe.reason });
  };

  const atRefs = content.match(/@([^\s\n,)]+\/[^\s\n,)]+)/g) || [];
  for (const ref of atRefs) {
    const cleanRef = ref.slice(1);
    const fsRef = stripLineSuffix(cleanRef);
    const resolved = fsRef.startsWith('~/')
      ? path.join(process.env['HOME'] || '', fsRef.slice(2))
      : path.join(cwd, fsRef);
    probeRef(cleanRef, resolved);
  }

  const backtickRefs = content.match(/`([^`]+\/[^`]+\.[a-zA-Z]{1,10}(?::\d+(?:-\d+)?)?)`/g) || [];
  for (const ref of backtickRefs) {
    const cleanRef = ref.slice(1, -1);
    if (cleanRef.startsWith('http') || cleanRef.includes('${') || cleanRef.includes('{{')) continue;
    if (found.includes(cleanRef) || missing.includes(cleanRef) || unexaminable.some((u) => u.ref === cleanRef)) continue;
    probeRef(cleanRef, path.join(cwd, stripLineSuffix(cleanRef)));
  }

  // Unexaminable references only matter when they could flip the verdict: with a reference already
  // missing the verdict is negative whatever they are; with none missing, "valid" cannot be claimed.
  if (missing.length === 0 && unexaminable.length > 0) {
    emitVerbVerdict(
      gateUnreadable(false, { error: 'Could not examine references', path: filePath, unreadable: unexaminable }),
      'status',
      raw,
    );
    return;
  }

  emitVerbVerdict(
    validityVerdict(missing.length === 0, {
      valid: missing.length === 0,
      found: found.length,
      missing,
      total: found.length + missing.length,
    }),
    'status',
    raw,
    missing.length === 0 ? 'valid' : 'invalid',
  );
}

function cmdVerifyCommits(ctx: ProjectContext, hashes: string[], raw: boolean): void {
  requireProjectContext(ctx, 'cmdVerifyCommits');
  if (!hashes || hashes.length === 0) {
    error('At least one commit hash required');
  }

  // #6879 (ADR-4908 §3): git runs in the checkout the process runs in.
  const cwd = ctx.worktreeRoot;
  // A directory that is not a git work tree cannot answer "is this a commit": could not look, not "invalid".
  const inWorkTree = execGit(['rev-parse', '--is-inside-work-tree'], { cwd }) as unknown as { exitCode: number };
  if (inWorkTree.exitCode !== 0) {
    emitVerbVerdict(gateUnreadable(false, { error: 'Not a git repository' }), 'status', raw);
    return;
  }

  const valid: string[] = [];
  const invalid: string[] = [];
  for (const hash of hashes) {
    const result = execGit(['cat-file', '-t', hash], { cwd }) as unknown as { exitCode: number; stdout: string };
    if (result.exitCode === 0 && result.stdout.trim() === 'commit') {
      valid.push(hash);
    } else {
      invalid.push(hash);
    }
  }

  emitVerbVerdict(
    validityVerdict(invalid.length === 0, {
      all_valid: invalid.length === 0,
      valid,
      invalid,
      total: hashes.length,
    }),
    'status',
    raw,
    invalid.length === 0 ? 'valid' : 'invalid',
  );
}

function cmdVerifyArtifacts(ctx: ProjectContext, planFilePath: string, raw: boolean): void {
  requireProjectContext(ctx, 'cmdVerifyArtifacts');
  const cwd = ctx.projectRoot;
  if (!planFilePath) {
    error('plan file path required');
  }
  const fullPath = path.isAbsolute(planFilePath) ? planFilePath : path.join(cwd, planFilePath);
  // #5170: no plan to read is "could not look" (UNAVAILABLE), never a pass. A plan that exists but is
  // empty WAS read: it has no artifacts block, which is a genuinely empty scope (below).
  const read = readVerbFile(fullPath);
  if (read.kind !== 'found') {
    emitVerbVerdict(unreadableFileVerdict(read, planFilePath), 'status', raw);
    return;
  }
  const content = read.value;

  const artifacts = parseMustHavesBlock(content, 'artifacts') as Record<string, unknown>[];
  if (artifacts.length === 0) {
    // The plan was read and declares nothing to verify: NO_INPUT (ran, zero units in scope, genuinely).
    emitVerbVerdict(
      gateVerdict('empty', false, { error: 'No must_haves.artifacts found in frontmatter', path: planFilePath }),
      'status',
      raw,
    );
    return;
  }

  const results: Record<string, unknown>[] = [];
  for (const artifact of artifacts) {
    if (typeof artifact === 'string') continue;
    const artPath = artifact['path'] as string | undefined;
    if (!artPath) continue;

    const artFullPath = path.join(cwd, artPath);
    // Typed evidence, not `fs.existsSync`: a path that cannot be examined (EACCES on a parent) is an
    // unreadable entry, not a missing one.
    const artStat = statEvidence(artFullPath);
    const exists = artStat.kind === 'found';
    const check: Record<string, unknown> = { path: artPath, exists, issues: [], passed: false };

    // #4685: one artifact's I/O problem is that artifact's failure, never the
    // whole plan's. `safeReadFile` rethrows every errno except ENOENT, so before
    // this an unreadable entry — a directory most commonly, but equally an EACCES
    // file or a dangling mount — threw out of the loop and the command reported
    // NOTHING: not the offending entry, and not the plan's other, perfectly good
    // artifacts either. A check that disappears is worse than a check that fails,
    // because a failure is visible.
    //
    // #5170: the stat and the read are typed evidence (`statEvidence` / `readVerbFile`), so no `try`
    // is needed: an artifact that could not be examined or read is that artifact's failure, recorded
    // with its errno (an operator seeing EACCES acts differently from one seeing EIO) and left
    // `passed: false` — never a pass, so the verdict is negative (exit 1).
    if (exists) {
      // A directory is reported as its own kind of failure, distinct from
      // `File not found`: the path resolved, it simply is not the thing an
      // artifact entry can be checked against. Verifying a directory (matching
      // `contains:`/`min_lines:`/`exports:` across the files inside it) is a
      // feature decision, deliberately not made here.
      if (artStat.kind === 'found' && artStat.value.isDirectory()) {
        (check['issues'] as string[]).push('Not a file: path is a directory');
      } else {
        // `safeReadFile` returns null on ENOENT, and `|| ''` would turn that
        // into an empty file — which an entry carrying only `path`/`provides`
        // would then PASS, having checked nothing. `statSync` just succeeded, so
        // `none` here means the artifact went away mid-check. Report that rather
        // than inheriting a pass from it.
        const artRead = readVerbFile(artFullPath);
        if (artRead.kind !== 'found') {
          (check['issues'] as string[]).push(artRead.kind === 'none' ? 'Unreadable: disappeared during check' : `Unreadable: ${artRead.reason}`);
          results.push(check);
          continue;
        }
        const fileContent = artRead.value;
        const lineCount = fileContent.split('\n').length;

        if (artifact['min_lines'] && lineCount < (artifact['min_lines'] as number)) {
          (check['issues'] as string[]).push(`Only ${lineCount} lines, need ${artifact['min_lines'] as number}`);
        }
        if (artifact['contains'] && !fileContent.includes(artifact['contains'] as string)) {
          (check['issues'] as string[]).push(`Missing pattern: ${artifact['contains'] as string}`);
        }
        if (artifact['exports']) {
          const exports = Array.isArray(artifact['exports'])
            ? artifact['exports']
            : [artifact['exports']];
          for (const exp of exports) {
            if (!fileContent.includes(exp as string)) (check['issues'] as string[]).push(`Missing export: ${exp as string}`);
          }
        }
        check['passed'] = (check['issues'] as string[]).length === 0;
      }
    } else if (artStat.kind === 'unreadable') {
      (check['issues'] as string[]).push(`Unreadable: ${artStat.reason}`);
    } else {
      (check['issues'] as string[]).push('File not found');
    }

    results.push(check);
  }

  const passed = results.filter((r) => r['passed']).length;
  // Positive-evidence floor (#3956): a non-empty artifacts block whose items are
  // all bare strings / path-less objects is item-by-item skipped, leaving results
  // empty; `passed === results.length` would then be `0 === 0` → a vacuous GREEN
  // over zero checks. Require at least one checked artifact, mirroring the
  // no-vacuous-pass rule at src/uat-predicate.cts. The fully-empty block is still
  // caught earlier by the `artifacts.length === 0` guard and returns its error.
  const allPassed = results.length > 0 && passed === results.length;
  // #5170: the exit status follows the verdict — a negative verdict is exit 1 (JSON unchanged).
  emitVerbVerdict(
    validityVerdict(allPassed, {
      all_passed: allPassed,
      passed,
      total: results.length,
      artifacts: results,
    }),
    'status',
    raw,
    allPassed ? 'valid' : 'invalid',
  );
}

/**
 * Returns a Set of file paths (relative to cwd) that are promised by plans in
 * the same phase directory at a wave number >= minWave.
 *
 * Used by cmdVerifyKeyLinks to avoid hard-failing a missing `from:` file that
 * is a planned future artifact (fix #1202).
 */
function collectPromisedFilesAtOrAfterWave(phaseDir: string, minWave: number): { files: Set<string>; unreadable: string | null } {
  const promised = new Set<string>();
  // #5170: a plan set the scan did not fully see (an existing nested plans/ that could not be read), or
  // a plan that cannot be read, is "could not look" — it may be the plan that promises the file — and
  // is reported to the caller, never treated as "no plan promises it".
  let unreadable: string | null = null;
  const planSet = readPlanSetEvidence(phaseDir);
  if (planSet.kind === 'unreadable') return { files: promised, unreadable: planSet.reason };
  for (const planFile of planSet.value) {
    const planFullPath = path.join(phaseDir, planFile);
    const planRead = readVerbFile(planFullPath);
    if (planRead.kind === 'unreadable') {
      unreadable = unreadable ?? planRead.reason;
      continue;
    }
    if (planRead.kind === 'none' || !planRead.value) continue;
    const planContent = planRead.value;
    const fm = extractFrontmatter(planContent, planFullPath);
    const waveRaw = fm['wave'];
    const wave = typeof waveRaw === 'string' ? parseInt(waveRaw, 10) : (typeof waveRaw === 'number' ? waveRaw : NaN);
    if (isNaN(wave) || wave < minWave) continue;
    const filesModified = fm['files_modified'];
    if (!filesModified) continue;
    const files: unknown[] = Array.isArray(filesModified)
      ? filesModified
      : (typeof filesModified === 'string' ? [filesModified] : []);
    for (const f of files) {
      if (typeof f === 'string' && f.trim()) promised.add(f.trim());
    }
  }
  return { files: promised, unreadable };
}

function cmdVerifyKeyLinks(ctx: ProjectContext, planFilePath: string, raw: boolean): void {
  requireProjectContext(ctx, 'cmdVerifyKeyLinks');
  const cwd = ctx.projectRoot;
  if (!planFilePath) {
    error('plan file path required');
  }
  const fullPath = path.isAbsolute(planFilePath) ? planFilePath : path.join(cwd, planFilePath);
  const read = readVerbFile(fullPath);
  if (read.kind !== 'found') {
    emitVerbVerdict(unreadableFileVerdict(read, planFilePath), 'status', raw);
    return;
  }
  const content = read.value;

  const keyLinks = parseMustHavesBlock(content, 'key_links') as Record<string, unknown>[];
  if (keyLinks.length === 0) {
    // The plan was read and declares no key links: NO_INPUT, the same genuinely-empty scope as `verify artifacts`.
    emitVerbVerdict(
      gateVerdict('empty', false, { error: 'No must_haves.key_links found in frontmatter', path: planFilePath }),
      'status',
      raw,
    );
    return;
  }

  // Derive the current plan's wave number and phase directory for wave-aware
  // missing-file handling (fix #1202).
  const currentFm = extractFrontmatter(content, fullPath);
  const currentWaveRaw = currentFm['wave'];
  const currentWave = typeof currentWaveRaw === 'string'
    ? parseInt(currentWaveRaw, 10)
    : (typeof currentWaveRaw === 'number' ? currentWaveRaw : 1);
  const phaseDir = path.dirname(fullPath);

  // Collect files promised by plans at wave >= currentWave (lazy: computed once
  // the first time a missing source is encountered).
  let promisedFiles: { files: Set<string>; unreadable: string | null } | null = null;
  function getPromisedFiles(): { files: Set<string>; unreadable: string | null } {
    if (promisedFiles === null) {
      promisedFiles = collectPromisedFilesAtOrAfterWave(phaseDir, isNaN(currentWave) ? 1 : currentWave);
    }
    return promisedFiles;
  }

  const results: Record<string, unknown>[] = [];
  let pendingCount = 0;
  for (const link of keyLinks) {
    if (typeof link === 'string') continue;
    const check: Record<string, unknown> = {
      from: link['from'],
      to: link['to'],
      via: link['via'] || '',
      verified: false,
      detail: '',
    };

    const fromRaw = link['from'];
    const fromPath = typeof fromRaw === 'string' ? fromRaw : '';
    let sourceContent: string | null = null;
    if (fromPath !== '') {
      // An empty/missing `from:` is a malformed plan, not a path-confinement
      // violation — validatePath's traversal check (and path_rejected) only
      // applies to a non-empty path that actually resolves outside the
      // project. Leave sourceContent as null so the existing not-found /
      // pending classification below runs unchanged. Note this guard is
      // narrower than it may look: `from: "."` is a non-empty string, so it
      // still reaches tryWithinRoot and safeReadFile below, and DOES read the
      // cwd directory (yielding "Source read failed: EISDIR") — this branch
      // only short-circuits the true empty-string case.
      const fromContained = tryWithinRoot(fromPath, cwd);
      if (fromContained === null) {
        // Do not echo result.error — it embeds absolute host paths.
        check['path_rejected'] = 'from';
        check['detail'] = 'Source path rejected — resolves outside the project directory';
        results.push(check);
        continue;
      }
      // Report the errno only — never the message or path (untrusted `from:` can trigger
      // EISDIR/EACCES). A single bad link must not abort the whole command.
      const sourceRead = readVerbFile(fromContained);
      if (sourceRead.kind === 'unreadable') {
        check['detail'] = `Source read failed: ${sourceRead.reason}`;
        results.push(check);
        continue;
      }
      sourceContent = sourceRead.kind === 'found' ? sourceRead.value : null;
    }
    if (!sourceContent) {
      // Check if the missing file is promised by a plan at the same or later wave.
      const promised = getPromisedFiles();
      const isPromised = fromPath.trim() !== '' && promised.files.has(fromPath.trim());
      if (isPromised) {
        check['pending'] = true;
        check['detail'] = 'Source file not yet created — declared in files_modified of a same-or-later-wave plan';
        pendingCount++;
      } else if (promised.unreadable !== null) {
        // The plans that could declare this file could not all be read: it is not known to be missing,
        // and the link is not verified — a failed link, never a pending or passing one.
        check['detail'] = `Source file not found, and the plans that could declare it could not be read: ${promised.unreadable}`;
      } else {
        check['detail'] = 'Source file not found (from: must be a relative file path; describe components/endpoints in via:)';
      }
    } else if (link['pattern']) {
      const pat = compileUserPattern(link['pattern']);
      if (pat.neutralized !== null) {
        // A neutralized pattern was refused and never compiled — that is NOT
        // the check the plan author wrote, so it must never report verified
        // regardless of what an unrelated fallback might otherwise have
        // matched (#3477 regression: pattern "(" previously neutralized to a
        // literal-escaped match that matched nearly any source file,
        // producing a false verified: true / all_verified: true). The engine
        // itself now guarantees `test()` returns false for a refused
        // pattern; this explicit branch exists to produce the good message.
        // The match-and-report path below is skipped entirely rather than
        // run and then overwritten, which used to leave a misleading
        // "Pattern found in source" detail alongside the neutralization note.
        check['pattern_neutralized'] = pat.neutralized;
        let reason: string;
        switch (pat.neutralized) {
          case 'empty':
            reason = 'pattern is not a usable string — no match attempted';
            break;
          case 'too-long':
            reason = `pattern exceeded ${MAX_USER_PATTERN_LEN} chars — not evaluated`;
            break;
          case 'unsupported':
            reason = 'pattern is not valid RE2 syntax — backreferences and look-around are not supported';
            break;
        }
        check['detail'] = `Pattern not verified (${reason})`;
      } else {
        if (pat.test(sourceContent)) {
          check['verified'] = true;
          check['detail'] = 'Pattern found in source';
        } else {
          const toRaw = link['to'];
          const toPath = typeof toRaw === 'string' ? toRaw : '';
          let targetContent: string | null = null;
          let targetUnreadable: string | null = null;
          if (toPath !== '') {
            // An empty/missing `to:` is a malformed plan, not a
            // path-confinement violation — only a non-empty path that
            // actually resolves outside the project is path_rejected.
            const toContained = tryWithinRoot(toPath, cwd);
            if (toContained === null) {
              // Do not read a rejected `to:` — treat as no target content
              // and do not echo result.error, which embeds absolute host
              // paths.
              check['path_rejected'] = 'to';
              check['detail'] = `Pattern "${link['pattern'] as string}" not found in source; target path rejected — resolves outside the project directory`;
            } else {
              // Report the errno only — never the message, which for an untrusted `to:` like "../.."
              // (EISDIR) would embed an absolute filesystem path.
              const targetRead = readVerbFile(toContained);
              if (targetRead.kind === 'unreadable') targetUnreadable = targetRead.reason;
              else if (targetRead.kind === 'found') targetContent = targetRead.value;
            }
          }
          if (targetUnreadable !== null) {
            check['detail'] = `Pattern check failed: ${targetUnreadable}`;
          } else if (targetContent && pat.test(targetContent)) {
            check['verified'] = true;
            check['detail'] = 'Pattern found in target';
          } else if (!check['path_rejected']) {
            check['detail'] = `Pattern "${link['pattern'] as string}" not found in source or target`;
          }
        }
      }
    } else {
      if (sourceContent.includes((link['to'] as string) || '')) {
        check['verified'] = true;
        check['detail'] = 'Target referenced in source';
      } else {
        check['detail'] = 'Target not referenced in source';
      }
    }

    results.push(check);
  }

  const verified = results.filter((r) => r['verified']).length;
  // A pending link (from: file promised by a same-or-later-wave plan) is not a
  // hard failure — it should not count against the all_verified gate (#1202).
  const hardFailed = results.filter((r) => !r['verified'] && !r['pending']).length;
  // Positive-evidence floor (#3956): an all-bare-string key_links block skips
  // every item (only `typeof link === 'string'` items are continue-skipped
  // above), leaving results empty; `hardFailed === 0` would then be a vacuous
  // GREEN over zero checks. Require at least one checked link. (A `from:`-less
  // object is NOT skipped, unlike a path-less object on the artifacts side — it
  // falls through to a `verified: false` result and hard-fails, so it was never
  // part of the vacuous-pass surface; only the all-bare-string case is.) A
  // pending link IS pushed to results (with pending: true), so an all-pending
  // block still satisfies results.length > 0 and its #1202 non-hard-failing
  // semantics are unchanged — the floor only rejects the zero-result case.
  const allVerified = results.length > 0 && hardFailed === 0;
  emitVerbVerdict(
    validityVerdict(allVerified, {
      all_verified: allVerified,
      verified,
      pending: pendingCount,
      total: results.length,
      links: results,
    }),
    'status',
    raw,
    allVerified ? 'valid' : 'invalid',
  );
}

interface IssueEntry {
  code: string;
  message: string;
  fix: string;
  repairable: boolean;
}

/**
 * Wrapper-level fix-text table for `cmdValidateHealth`'s migrated
 * `HealthDiagnostic` -> `IssueEntry` mapping (Phase 11, #3309). Rules cannot
 * call `slash()` (forbidden ambient I/O, §8.1 rule 1) so every REPAIRABLE
 * (non-ADVISE) diagnostic's `fix` text — which the pre-migration code always
 * built via `${slash('health')} --repair|--backfill ...` — is reconstructed
 * HERE instead, keyed by `remedy.action`. Each real repair action maps 1:1
 * back to exactly one pre-migration code (confirmed: no `REMEDY_ACTION`
 * other than `ADVISE` is used by more than one rule in the migrated table),
 * so this table reproduces the original `fix` text byte-for-byte, including
 * its `slash()` calls, without the RULE ever needing to know about `slash`.
 * Source line refs are the exact pre-migration `addIssue(...)` call each
 * text was copied from:
 *   - createConfig      — verify.cts:1782 (W003)
 *   - resetConfig        — verify.cts:1830 (E005)
 *   - regenerateState     — verify.cts:1702 (E004)
 *   - addNyquistKey       — verify.cts:1847 (W008)
 *   - addAiIntegrationPhaseKey — verify.cts:1857 (W016)
 *   - backfillMilestones  — verify.cts:2326 (W018)
 * ADVISE diagnostics do NOT go through this table — their `fix` is
 * `diagnostic.remedy.args.command` directly (already a complete, final
 * string baked in by the rule, confirmed via
 * `src/health-diagnostic-rules/root-existence.cts`/`config-validation.cts`).
 */
function repairFixText(slash: (name: string) => string, action: string): string {
  switch (action) {
    case REMEDY_ACTION.CREATE_CONFIG:
      return `Run ${slash('health')} --repair to create with defaults`;
    case REMEDY_ACTION.RESET_CONFIG:
      return `Run ${slash('health')} --repair to reset to defaults`;
    case REMEDY_ACTION.REGENERATE_STATE:
      return `Run ${slash('health')} --repair to regenerate`;
    case REMEDY_ACTION.ADD_NYQUIST_KEY:
    case REMEDY_ACTION.ADD_AI_INTEGRATION_PHASE_KEY:
      return `Run ${slash('health')} --repair to add key`;
    case REMEDY_ACTION.BACKFILL_MILESTONES:
      return `Run ${slash('health')} --backfill to synthesize missing entries from archive snapshots`;
    case REMEDY_ACTION.REPAIR_VERIFICATION_STATUS:
      return `Run ${slash('health')} --repair to rewrite the legacy status (original kept as legacy_status)`;
    default:
      return '';
  }
}

/**
 * Map one `HealthDiagnostic` (rule-table shape) back onto the legacy
 * `IssueEntry` shape `cmdValidateHealth` has always returned (design doc,
 * "Output-shape preservation" section).
 *
 * `repairable` for a DESTRUCTIVE-risk remedy (regenerateState/resetConfig)
 * is `false` here — NOT the pre-migration `true` those two codes always
 * carried. This is a deliberate, disclosed decision (see this batch's
 * dispatch report): the design doc's own "`--repair` behavior change"
 * section establishes that `--repair` never actually applies a DESTRUCTIVE
 * remedy post-migration, so marking it `repairable: true` would mislead a
 * caller that uses this field to decide whether re-running with `--repair`
 * will fix anything. `repairable` now means "an automatic repair will
 * actually run", not merely "a remedy exists to describe" — the more
 * conservative of the two readings the brief identified, chosen because the
 * question was genuinely ambiguous and this reading cannot itself cause a
 * caller to skip a fix that would have worked.
 */
function diagnosticToIssueEntry(diagnostic: HealthDiagnostic, slash: (name: string) => string): IssueEntry {
  const { code, remedy } = diagnostic;
  // Rule text names a command as `{cmd:<name>}`; the runtime's form is filled in here (#6054).
  const named = (text: string): string => text.replace(/\{cmd:([a-z0-9-]{1,64})\}/g, (_token, name: string) => slash(name));
  const message = named(diagnostic.message);
  if (remedy.action === REMEDY_ACTION.ADVISE) {
    return { code, message, fix: named(remedy.args['command'] as string), repairable: false };
  }
  return {
    code,
    message,
    fix: repairFixText(slash, remedy.action),
    repairable: remedy.risk !== REMEDY_RISK.DESTRUCTIVE,
  };
}

function cmdValidateConsistency(ctx: ProjectContext, raw: boolean): void {
  requireProjectContext(ctx, 'cmdValidateConsistency');
  const cwd = ctx.projectRoot;
  const planBase = planningDir(ctx);
  const roadmapPath = path.join(planBase, 'ROADMAP.md');
  const errors: string[] = [];
  const warnings: IssueEntry[] = [];

  // Pre-check, stays OUTSIDE the rule table — same shape as `validate.health`'s
  // E001/E010/I010 (design doc, "Which rules run where"). `.planning/` cannot
  // build a `PlanningSnapshot` worth evaluating without a ROADMAP.md to read.
  if (!fs.existsSync(roadmapPath)) {
    errors.push('ROADMAP.md not found');
    output({ passed: false, errors, warnings }, raw, 'failed');
    return;
  }

  // ─── Rule-table evaluation (Phase 12, #3310) ───────────────────────────────
  // Replaces this function's entire hand-rolled disk-vs-roadmap /
  // numbering-gap / orphan-summary / wave-missing scan — see the design
  // doc's "Which rules run where" section. `evaluateConsistencyRules` runs
  // W006/W007 (the SAME `Rule` objects `validate.health` evaluates, reused
  // verbatim — not a second, independently-drifting copy) plus the four new
  // C001-C004 rules, against the same `PlanningSnapshot` `validate.health`
  // builds.
  const snapshot = buildPlanningSnapshot(ctx);
  const diagnostics = evaluateConsistencyRules(snapshot);

  // Every current C0NN/W006/W007 diagnostic is `SEVERITY.WARNING` (confirmed
  // by direct read of `consistency.cts`/`roadmap-disk-consistency.cts`) —
  // matching the pre-migration shape, where only the ROADMAP-missing
  // pre-check above ever populated `errors`. Bucketed defensively by
  // severity anyway, mirroring `cmdValidateHealth`'s own pattern, so a
  // future ERROR-severity rule added to `CONSISTENCY_RULES` lands in the
  // right bucket without another migration.
  const _slashRuntime = resolveRuntime(cwd);
  const slash = (name: string) => formatGsdSlash(name, _slashRuntime) as string;
  for (const diagnostic of diagnostics) {
    const entry = diagnosticToIssueEntry(diagnostic, slash);
    if (diagnostic.severity === HEALTH_SEVERITY.ERROR) errors.push(entry.message);
    else warnings.push(entry);
  }

  const passed = errors.length === 0;
  output({ passed, errors, warnings, warning_count: warnings.length }, raw, passed ? 'passed' : 'failed');
}

function cmdValidateHealth(
  ctx: ProjectContext,
  options: Record<string, unknown>,
  raw: boolean,
): Record<string, unknown> | undefined {
  requireProjectContext(ctx, 'cmdValidateHealth');
  const cwd = ctx.projectRoot;
  const resolved = path.resolve(cwd);
  if (resolved === os.homedir()) {
    output(
      {
        status: 'error',
        errors: [
          {
            code: 'E010',
            message: `CWD is home directory (${resolved}) — health check would read the wrong .planning/ directory. Run from your project root instead.`,
            fix: 'cd into your project directory and retry',
          },
        ],
        warnings: [],
        info: [{ code: 'I010', message: `Resolved CWD: ${resolved}` }],
        repairable_count: 0,
      },
      raw,
    );
    return;
  }

  // rootBase resolves to the PROJECT-scoped planning root (`.planning[/<project>]`
  // — PROJECT.md, config.json live here; #3749). Workstream-free by construction:
  // planningDir(cwd, null) honors GSD_PROJECT and suppresses GSD_WORKSTREAM.
  const rootBase = planningDir(ctx, null);
  const _slashRuntime = resolveRuntime(cwd);
  const slash = (name: string) => formatGsdSlash(name, _slashRuntime) as string;

  // Second (and last) pre-check that stays OUTSIDE the rule table entirely
  // (design doc, "Two guards that stay OUTSIDE the rule table entirely" —
  // this one must run BEFORE any snapshot is built, since a flat
  // `evaluateRules` pass over an entirely-absent `.planning/` would produce
  // spurious per-rule clutter no one asked for, not a clean E001-only
  // report).
  if (!fs.existsSync(rootBase)) {
    const errors: IssueEntry[] = [
      {
        code: 'E001',
        message: '.planning/ directory not found',
        fix: `Run ${slash('new-project')} to initialize`,
        repairable: false,
      },
    ];
    output({ status: 'broken', errors, warnings: [], info: [], repairable_count: 0 }, raw);
    return;
  }

  // ─── Rule-table evaluation (Phase 11, #3309) ───────────────────────────────
  // Replaces the entire hand-rolled addIssue/switch accumulation this
  // function used to run inline (verify.cts, pre-migration) — see the
  // design doc's "Output-shape preservation" section for the exact
  // Diagnostic -> IssueEntry mapping contract this reproduces.
  const snapshot = buildPlanningSnapshot(ctx, { repoRoot: ctx.repoRoot });
  const diagnostics = evaluateRules(snapshot);
  // #5118: an out-of-set verification report status is carried by the
  // snapshot (`verificationStatusError`) and reported as the W030 finding — a
  // diagnostics surface survives the defect it diagnoses, so this run exits 0.

  const errors: IssueEntry[] = [];
  const warnings: IssueEntry[] = [];
  const info: IssueEntry[] = [];
  for (const diagnostic of diagnostics) {
    const entry = diagnosticToIssueEntry(diagnostic, slash);
    if (diagnostic.severity === HEALTH_SEVERITY.ERROR) errors.push(entry);
    else if (diagnostic.severity === HEALTH_SEVERITY.WARNING) warnings.push(entry);
    else info.push(entry);
  }

  // W024 (#2573): STATE.md commit-age freshness — kept OUTSIDE the rule
  // table, exactly like E001/E010/I010 above. NOT a preservation nicety: the
  // committed `RULE_W024` (`src/health-diagnostic-rules/state-consistency.cts`)
  // is a documented PERMANENT no-op (`check` always returns `[]`) because
  // `readStateHeadFreshness`'s `git log` shell-out is ambient I/O a
  // `Rule.check(snapshot)` may never perform (§8.1 rule 1) and no
  // `PlanningSnapshot` field carries a commits-behind count. Migrating
  // `cmdValidateHealth` onto the rule table as designed would silently
  // regress `tests/health-validation.test.cjs`'s "W024 — STATE.md commit-age
  // freshness advisory" suite (7 currently-passing tests exercising the REAL
  // git-based check end-to-end) — found while wiring this function to the
  // rule table, fixed inline per this repo's no-defer policy rather than
  // silently accepting the loss. `cmdValidateHealth` itself (unlike a Rule)
  // is licensed to perform its own bounded I/O — the same license
  // `applyRepairs` already relies on (see `health-diagnostic.cts`'s header
  // comment) — so this reproduces the exact pre-migration check
  // (`verify.cts`, W024) verbatim, advisory-only: it only ever appends to
  // `warnings`, never touches `status`/`errors`/the repair set.
  {
    const wsBase = planningDir(ctx);
    const statePath = path.join(wsBase, 'STATE.md');
    if (fs.existsSync(statePath)) {
      try {
        const stateContent = fs.readFileSync(statePath, 'utf-8');
        const fm = extractFrontmatter(stateContent) as Record<string, unknown>;
        const freshness = readStateHeadFreshness(ctx, fm['state_head']);
        if (
          freshness.commits_behind !== null &&
          freshness.commits_behind >= STATE_HEAD_ADVISORY_COMMITS
        ) {
          warnings.push({
            code: 'W024',
            message: `STATE.md was written ${freshness.commits_behind} commits ago (at ${freshness.state_head}) — treat its contents as approximate`,
            fix: 'Re-read the current phase artifacts before relying on STATE.md, or run a GSD command that refreshes it',
            repairable: false,
          });
        }
      } catch {
        /* intentionally empty — W024 is advisory */
      }
    }
  }

  // ─── Perform repairs if requested ─────────────────────────────────────────
  // `applyRepairs` internally no-ops (produces zero `details` rows, no
  // filesystem writes) when both `repair` and `backfill` are falsy, so this
  // call is unconditional — mirroring the original's own
  // `if (options['repair'] && repairs.length > 0)` gate without needing to
  // duplicate that condition here. `backfill` is threaded through as its own
  // boolean (not folded into `repair`), which is what makes `--backfill`
  // alone now actually trigger `backfillMilestones` — the disclosed latent-
  // bug fix from `verify.cts:2504`'s previously-unreachable inner gate (see
  // design doc "Known limits").
  const repairResult = applyRepairs(ctx, diagnostics, Boolean(options['repair']), Boolean(options['backfill']));
  // The legacy `repairs_performed` shape never carried a `code` field —
  // strip it before it reaches JSON output.
  const repairActions = repairResult.details.map(({ code: _code, ...rest }) => rest);

  let status: string;
  if (errors.length > 0) {
    status = 'broken';
  } else if (warnings.length > 0) {
    status = 'degraded';
  } else {
    status = 'healthy';
  }

  const repairableCount =
    errors.filter((e) => e.repairable).length + warnings.filter((w) => w.repairable).length;

  const result: Record<string, unknown> = {
    status,
    errors,
    warnings,
    info,
    repairable_count: repairableCount,
    repairs_performed: repairActions.length > 0 ? repairActions : undefined,
  };
  output(result, raw);
  return result;
}

function cmdValidateAgents(ctx: ProjectContext, raw: boolean): void {
  requireProjectContext(ctx, 'cmdValidateAgents');
  const cwd = ctx.projectRoot;
  const runtime = resolveRuntime(cwd);
  const agentStatus = checkAgentsInstalled(runtime, cwd);
  const expected = Object.keys(MODEL_PROFILES);
  // #3242 ADR-2313 D6 — additive: validates posture (never an Anthropic-flavored
  // model or an orphaned reasoning-effort pin in a Codex agent .toml), not just
  // presence. checkAgentsInstalled above is untouched.
  const codexPosture = checkCodexModelPosture(runtime, cwd);
  // #3897 rung 3 (ADR-3473 §8.3 criterion 3) — sibling posture check, additive
  // alongside codex_posture (never nested inside it, never replacing it): a
  // TOML's `sandbox_mode` disagreeing with its role's derived expectation is a
  // different defect class than an Anthropic-flavored model. Same short-circuits,
  // same read-only posture as checkCodexModelPosture above; checkAgentsInstalled
  // and codex_posture are both left untouched.
  //
  // Failure semantics: matches the checkCodexModelPosture precedent exactly.
  // Neither posture check makes `validate agents` exit non-zero on its own —
  // both are report-only fields inspected by the caller (or a human) via the
  // JSON payload. A `validate` verb whose two posture checks disagreed on
  // fatality would be its own defect (#3897 dispatch note); this keeps them
  // consistent rather than inventing new exit-code behavior for only one of
  // the two siblings.
  const sandboxPosture = checkCodexSandboxPosture(runtime, cwd);

  output(
    {
      agents_dir: agentStatus.agents_dir,
      agents_found: agentStatus.agents_installed,
      // #5236: `agents_found` is null when the check could not run (an unresolvable runtime id); the reason says why.
      ...(agentStatus.agents_check_reason === undefined ? {} : { agents_check_reason: agentStatus.agents_check_reason }),
      installed: agentStatus.installed_agents,
      missing: agentStatus.missing_agents,
      incomplete: agentStatus.incomplete_agents,
      expected,
      codex_posture: codexPosture,
      sandbox_posture: sandboxPosture,
    },
    raw,
  );
}

/**
 * Stamp `last_mapped_commit` (plus `last_mapped_at`) into the frontmatter of
 * every codebase-map document that exists on disk, using the current HEAD sha.
 *
 * #3418: `drift.cjs` shipped a correct `writeMappedCommit` with no production
 * caller, so no full `/gsd:map-codebase` run ever wrote the machine-readable
 * baseline that the codebase-drift gate (`gate-codebase-drift.cts`) reads. The stamp lives in CODE rather
 * than in a prose instruction to the mapper agent on purpose: an agent that
 * decides its work is already done skips a prose step silently, which is the
 * exact class of failure the stamp exists to detect.
 *
 * Only documents that already exist are stamped -- a `--fast` map produces four
 * of the seven, and this must not conjure the missing three as frontmatter-only
 * stubs that would then satisfy the seven-file completeness probe. `only`
 * (`--files a.md,b.md`) narrows further, for a caller that refreshed a subset.
 *
 * Non-blocking by contract, like every other drift surface: any failure emits
 * `skipped` with a reason and exits 0.
 */
function cmdStampCodebaseMap(ctx: ProjectContext, raw: boolean, only?: string[]): void {
  requireProjectContext(ctx, 'cmdStampCodebaseMap');
  // #6879 (ADR-4908 §3): the map documents live under the project root; the stamped HEAD is the checkout's.
  const gitCwd = ctx.worktreeRoot;
  // Non-hoisted: load-order matters for circular dep guard
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- drift.cjs is an export= CommonJS module
  const drift = require('./drift.cjs') as Record<string, unknown>;

  const emit = (payload: unknown) => output(payload, raw);

  // Set once a folder has been looked for: every answer from then on names it.
  let at: { codebase_dir?: string } = {};
  const skip = (reason: string) => ({
    stamped: [],
    commit: null,
    stamped_at: null,
    skipped: true,
    reason,
    ...at,
  });

  try {
    // Probed outside the lock on purpose: taking the lock creates `.planning/`
    // if absent, and a stamp against a project that has no codebase map at all
    // must not conjure the directory. The per-document existence check inside
    // the lock is the one that matters -- a map deleted after this probe lands
    // on `no-codebase-map` there rather than being recreated as stubs.
    const { dir: codebaseDir, shown, inProject } = codebaseMapInForce(ctx, only ?? []);
    at = { codebase_dir: shown };
    if (!fs.existsSync(codebaseDir)) {
      emit(skip('no-codebase-dir'));
      return;
    }

    // `--files` restricts the stamp to the documents a caller actually
    // refreshed. The execute-phase auto-remap path rewrites STRUCTURE.md and
    // ARCHITECTURE.md only; stamping the other five at HEAD there would claim a
    // currency they do not have. Membership is checked against the closed
    // seven-document set, so an unknown name is a fail-loud non-answer rather
    // than a path this function tries to resolve. An empty value is refused
    // rather than read as "no filter": a caller that meant to narrow the scope
    // must not silently widen it to all seven.
    let candidates = REQUIRED_CODEBASE_MAP_FILES;
    if (only) {
      if (only.length === 0) {
        emit(skip('empty-codebase-map-file-filter'));
        return;
      }
      const unknown = only.filter((file) => !candidates.includes(file));
      if (unknown.length > 0) {
        emit(skip('unknown-codebase-map-file: ' + unknown.join(',')));
        return;
      }
      candidates = candidates.filter((file) => only.includes(file));
    }

    // Everything the stamp reads is read under the lock it writes under, the
    // same lock the rest of the .planning/ writers take. Two stampers can run
    // at once (the full map-codebase run and the execute-phase auto-remap);
    // one that resolved HEAD or listed the present documents before waiting on
    // the lock would write its now-stale sha over the newer one, or recreate a
    // document deleted while it waited as a frontmatter-only stub.
    // The project's map is shared by its workstreams, so it is written under the project folder's lock.
    const locked = (write: () => unknown): unknown => inProject
      ? withConfigFileLock(projectConfigPath(ctx, null), write)
      : withPlanningLock(ctx, write);
    const result = locked(() => {
      const revProbe = execGit(['rev-parse', 'HEAD'], { cwd: gitCwd }) as unknown as { exitCode: number; stdout: string };
      if (revProbe.exitCode !== 0) return skip('not-a-git-repo');
      const commit = revProbe.stdout.trim();
      if (!/^[0-9a-f]{7,40}$/.test(commit)) return skip('unreadable-head');

      const present = candidates.filter((file) =>
        fs.existsSync(path.join(codebaseDir, file)),
      );
      if (present.length === 0) return skip('no-codebase-map');

      // Host-local calendar day, matching the `**Analysis Date:**` line the
      // mapper agent writes -- the two freshness markers must not disagree by
      // a timezone.
      const stampedAt = realClock.localToday();
      const write = drift['writeMappedCommit'] as (f: string, sha: string, iso: string) => void;

      const stamped: string[] = [];
      const failed: { file: string; reason: string }[] = [];
      for (const file of present) {
        try {
          write(path.join(codebaseDir, file), commit, stampedAt);
          stamped.push(file);
        } catch (err) {
          // One unwritable document must not cost the stamp on the other six.
          failed.push({ file, reason: err instanceof Error ? err.message : String(err) });
        }
      }

      return { stamped, failed, commit, stamped_at: stampedAt, skipped: false, reason: null, ...at };
    });

    emit(result);
  } catch (err) {
    emit(skip('exception: ' + (err instanceof Error ? err.message : String(err))));
  }
}

export = {
  scanNegativeGrepCommentEcho,
  scanFileWideNegativeGateConflict,
  scanQuantitativeCriteria,
  cmdVerifySummary,
  verifySummaryCore,
  cmdVerifyPlanStructure,
  cmdVerifyPhaseCompleteness,
  cmdVerifyReferences,
  cmdVerifyCommits,
  cmdVerifyArtifacts,
  cmdVerifyKeyLinks,
  cmdValidateConsistency,
  cmdValidateHealth,
  cmdValidateAgents,
  cmdStampCodebaseMap,
  STATE_HEAD_ADVISORY_COMMITS,
  TASK_CHILD_TAG_SET,
  findUnbalancedTaskChildTags,
};
