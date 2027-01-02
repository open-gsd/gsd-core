/**
 * Security — Input validation, path traversal prevention, and prompt injection guards
 *
 * This module centralizes security checks for GSD tooling. Because GSD generates
 * markdown files that become LLM system prompts (agent instructions, workflow state,
 * phase plans), any user-controlled text that flows into these files is a potential
 * indirect prompt injection vector.
 *
 * Threat model:
 *   1. Path traversal: user-supplied file paths escape the project directory
 *   2. Prompt injection: malicious text in arguments/PRDs embeds LLM instructions
 *   3. Shell metacharacter injection: user text interpreted by shell
 *   4. JSON injection: malformed JSON crashes or corrupts state
 *   5. Regex DoS: crafted input causes catastrophic backtracking
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/security.cjs collapsed
 * to a TypeScript source of truth. Behaviour is preserved byte-for-behaviour
 * from the prior hand-written .cjs; only types are added.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { escapeRegex } from './pattern.cjs';

// ─── Path Traversal Prevention ──────────────────────────────────────────────

/**
 * THE containment comparison — the single place this repo decides whether an
 * already-resolved path lies inside an already-resolved root (ADR-4650).
 *
 * Separator-aware on purpose: comparing the bare strings would accept a
 * sibling that merely shares a prefix (`<root>-evil` against `<root>`), so both
 * sides get a trailing separator before the prefix test. `target === root` is
 * contained.
 *
 * `pathImpl` lets a caller supply `path.win32` / `path.posix` instead of the
 * ambient module, so win32 separator semantics are testable off Windows.
 *
 * Exported for callers that have ALREADY resolved both operands themselves
 * and need only this comparison step (e.g. a caller that owns its own
 * `fs.realpathSync` calls to preserve an exists-vs-escaped tri-state). A
 * caller that has NOT resolved its operands must NOT reach for this function
 * directly — the comparison alone is not a containment check — and should use
 * `assertWithinRoot` / `tryWithinRoot` (or the `assertWithinRootLexical` /
 * `tryWithinRootLexical` pair) instead.
 */
export function isContainedIn(
  resolvedTarget: string,
  resolvedRoot: string,
  pathImpl: { sep: string } = path,
): boolean {
  if (resolvedTarget === resolvedRoot) return true;
  // A filesystem root (`/`, `C:\`) already ends in the separator.
  const prefix = resolvedRoot.endsWith(pathImpl.sep) ? resolvedRoot : resolvedRoot + pathImpl.sep;
  return (resolvedTarget + pathImpl.sep).startsWith(prefix); // allow-handrolled-containment: this IS the canonical comparison every other site routes through
}

/**
 * `realpathSync`, in the native form on Windows: only that one gives the long name of a short name
 * such as `CLAUDE~1` (#7875).
 */
export function realPathOf(file: string, platform: NodeJS.Platform = process.platform, fsImpl: Pick<typeof fs, 'realpathSync'> = fs): string {
  return platform === 'win32' ? fsImpl.realpathSync.native(file) : fsImpl.realpathSync(file);
}

/**
 * The real path in the spelling that the disk holds, letter case and long names included, on every platform (#7948).
 * The native call fails for a folder on a volume with no final path name; `fs.realpathSync` then still follows the
 * links. A path that is not there throws.
 */
export function realPathOnDisk(file: string): string {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return fs.realpathSync(file);
  }
}

/**
 * A resolved path named through the real path of its nearest ancestor that exists, with the segments below that
 * ancestor re-appended. The last segment is never followed. Two paths named this way cannot differ because of a
 * link above a missing folder (macOS `/var` -> `/private/var`), however many leading folders are missing.
 * `realpath` selects the form: `fs.realpathSync.native` also gives the letter case and long names the disk holds.
 */
export function resolveThroughAncestor(
  missingPath: string,
  realpath: (p: string) => string = fs.realpathSync,
): string {
  let ancestor = path.dirname(missingPath);
  const remainder: string[] = [path.basename(missingPath)];
  for (;;) {
    try {
      return path.join(realpath(ancestor), ...remainder);
    } catch {
      const parent = path.dirname(ancestor);
      // No ancestor exists, not even the filesystem root: keep the path as it is.
      if (parent === ancestor) return missingPath;
      remainder.unshift(path.basename(ancestor));
      ancestor = parent;
    }
  }
}

/**
 * Validate that a file path resolves within an allowed base directory.
 * Prevents path traversal attacks via ../ sequences, symlinks, or absolute paths.
 */
export function validatePath(filePath: unknown, baseDir: unknown, opts: { allowAbsolute?: boolean; realpath?: (file: string) => string } = {}): { safe: boolean; resolved: string; error?: string } {
  const realpath = opts.realpath ?? ((file: string): string => fs.realpathSync(file));
  if (!filePath || typeof filePath !== 'string') {
    return { safe: false, resolved: '', error: 'Empty or invalid file path' };
  }
  if (!baseDir || typeof baseDir !== 'string') {
    return { safe: false, resolved: '', error: 'Empty or invalid base directory' };
  }
  if (filePath.includes('\0')) {
    return { safe: false, resolved: '', error: 'Path contains null bytes' };
  }
  let resolvedBase: string;
  try {
    resolvedBase = realpath(path.resolve(baseDir));
  } catch {
    resolvedBase = resolveThroughAncestor(path.resolve(baseDir), realpath);
  }
  let resolvedPath: string;
  if (path.isAbsolute(filePath)) {
    if (!opts.allowAbsolute) {
      return { safe: false, resolved: '', error: 'Absolute paths not allowed' };
    }
    resolvedPath = path.resolve(filePath);
  } else {
    resolvedPath = path.resolve(baseDir, filePath);
  }
  try {
    resolvedPath = realpath(resolvedPath);
  } catch {
    // realpathSync failed — either resolvedPath doesn't exist at all, or it's
    // a dangling symlink (the link itself exists but its target doesn't).
    // lstat (unlike stat/realpath) stats the link itself and does NOT follow
    // it, so it succeeds for a dangling symlink and throws ENOENT for a
    // genuinely absent path. That's the discriminator: without it, a dangling
    // symlink to a non-existent OUTSIDE path would fall through to the
    // parent-resolution fallback below and be re-accepted as an in-project
    // path, while a symlink to an EXISTING outside path is correctly
    // rejected via the realpathSync success branch above — a state
    // difference an attacker can use as an existence oracle for arbitrary
    // absolute paths.
    try {
      if (fs.lstatSync(resolvedPath).isSymbolicLink()) {
        return { safe: false, resolved: '', error: 'Path is an unresolvable symbolic link' };
      }
    } catch {
      // lstat also threw — resolvedPath (and its would-be link) genuinely
      // doesn't exist. Fall through to ancestor resolution below.
    }
    resolvedPath = resolveThroughAncestor(resolvedPath, realpath);
  }
  if (!isContainedIn(resolvedPath, resolvedBase)) {
    return {
      safe: false,
      resolved: resolvedPath,
      error: `Path escapes allowed directory: ${sanitizeLabel(resolvedPath)} is outside ${sanitizeLabel(resolvedBase)}`,
    };
  }
  return { safe: true, resolved: resolvedPath };
}

/**
 * Load the opt-in trusted global roots allowlist from config.
 *
 * Reads `config.agent_skills_security.trusted_global_roots` (an array of
 * path strings). Each entry is canonicalized via realpathSync: non-strings
 * are dropped, leading `~/` is expanded to `os.homedir()`, entries that are
 * not absolute after expansion are dropped (project-relative paths are
 * rejected as a security boundary), and entries that do not exist on disk are
 * dropped (a non-existent root is not trustworthy). The canonical realpath is
 * used for all subsequent checks and as the stored value — this closes the
 * case-insensitive bypass on macOS APFS (`/users/alice` vs `/Users/alice`)
 * and ensures trust doesn't drift across re-invocations if a root is
 * re-created at a different target. Results are de-duplicated by canonical path.
 */
export function loadTrustedGlobalRoots(config: unknown): string[] {
  const roots = (config as Record<string, unknown> | null | undefined)
    ?.['agent_skills_security'] as Record<string, unknown> | undefined;
  const raw = roots?.['trusted_global_roots'];
  if (!Array.isArray(raw)) return [];

  // Compute canonical homedir once for case-insensitive-safe comparison.
  let realHome: string;
  try {
    realHome = fs.realpathSync(os.homedir());
  } catch {
    realHome = os.homedir();
  }

  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    let expanded: string;
    if (entry === '~') {
      expanded = os.homedir();
    } else if (entry.startsWith('~/')) {
      expanded = path.join(os.homedir(), entry.slice(2));
    } else {
      expanded = entry;
    }
    if (!path.isAbsolute(expanded)) continue; // reject project-relative

    // Canonicalize: resolve symlinks and normalise case. If the path doesn't
    // exist or can't be read, skip it — a non-existent root is not trustworthy.
    let real: string;
    try {
      real = fs.realpathSync(expanded);
    } catch {
      continue; // non-existent or unreadable — skip
    }

    // Reject dangerously broad roots: filesystem root (e.g. '/' or 'C:\' or UNC '\\server\share').
    // Normalize both sides by stripping trailing path separators before comparing so that
    // Windows UNC shares (where path.parse().root includes a trailing separator) are caught.
    const stripTrailingSep = (p: string): string => p.replace(/[\\/]+$/, '');
    if (stripTrailingSep(path.parse(real).root) === stripTrailingSep(real)) continue;
    // Reject homedir itself (canonical compare closes case-insensitive bypass).
    // Apply stripTrailingSep for robustness on platforms where realpathSync may
    // or may not include a trailing separator on the homedir path.
    if (stripTrailingSep(real) === stripTrailingSep(realHome)) continue;

    if (seen.has(real)) continue;
    seen.add(real);
    result.push(real);
  }
  return result;
}

/**
 * A path proven to resolve inside a declared root.
 *
 * A plain `string` is NOT assignable to `ContainedPath` — that asymmetry is
 * the entire point. The shape being replaced (`validatePath`'s
 * `{ resolved: string }`) returns a usable-looking path even when the answer
 * is unsafe (the traversal branch still populates `resolved` with the
 * escaping path), so a plain string in hand proves nothing. A
 * `ContainedPath` can only be produced by `assertWithinRoot` /
 * `tryWithinRoot` on their success paths, so possessing one is proof the
 * containment check already passed.
 */
export type ContainedPath = string & { readonly __containedIn: unique symbol };

/**
 * Named acceptance policy for what kind of candidate path is even considered.
 *
 * This replaces the old per-call-site `{ allowAbsolute: true }` boolean flag.
 * At a call site, `{ allowAbsolute: true }` reads as "containment is relaxed
 * here" — which is FALSE. An absolute path that resolves OUTSIDE the root is
 * still rejected; the flag only ever controlled whether an absolute candidate
 * was considered at all. `AbsoluteInsideRoot` states the real contract: an
 * absolute candidate is accepted for consideration, but containment is
 * enforced exactly as it is for a relative one.
 */
export const PathAcceptance = {
  /** Relative candidates only; an absolute candidate is rejected outright. */
  RelativeOnly: 'relative-only',
  /**
   * An absolute candidate is accepted — but ONLY if it still resolves inside the
   * root. Containment is NOT relaxed by this policy; an absolute path outside the
   * root is rejected exactly as a traversal is. This is the distinction the old
   * `{ allowAbsolute: true }` flag failed to make at its call sites.
   */
  AbsoluteInsideRoot: 'absolute-inside-root',
} as const;

export type PathAcceptancePolicy = (typeof PathAcceptance)[keyof typeof PathAcceptance];

/**
 * Validate a file path and throw on traversal attempt.
 * Convenience wrapper around validatePath for use in CLI commands.
 */
export function assertWithinRoot(candidate: unknown, root: unknown, label?: string | null, policy: PathAcceptancePolicy = PathAcceptance.RelativeOnly): ContainedPath {
  const result = validatePath(candidate, root, { allowAbsolute: policy === PathAcceptance.AbsoluteInsideRoot });
  if (!result.safe) {
    throw new Error(`${label || 'Path'} validation failed: ${result.error}`);
  }
  return result.resolved as ContainedPath;
}

/**
 * Validate a file path and return null on traversal attempt (no throw).
 *
 * Returns exactly `null` when unsafe — never `''`, never `result.resolved`.
 * `validatePath` populates `resolved` with the ESCAPING path on the
 * traversal branch, so returning it here would reproduce the defect this
 * narrowing exists to remove.
 */
export function tryWithinRoot(candidate: unknown, root: unknown, policy: PathAcceptancePolicy = PathAcceptance.RelativeOnly): ContainedPath | null {
  const result = validatePath(candidate, root, { allowAbsolute: policy === PathAcceptance.AbsoluteInsideRoot });
  if (!result.safe) {
    return null;
  }
  return result.resolved as ContainedPath;
}

/**
 * `candidate` resolved, when it is `folder` or below it as the disk names them; else null (#7888). git prints a folder
 * as the disk names it, while a shell or a flag can spell it otherwise: by a short name on Windows, or in another letter
 * case. The default of `tryWithinRoot` keeps both spellings, so a comparison with an answer of git uses this one.
 */
export function tryWithinOnDisk(candidate: string, folder: string, realpath: (file: string) => string = realPathOnDisk): ContainedPath | null {
  const result = validatePath(candidate, folder, { allowAbsolute: true, realpath });
  return result.safe ? (result.resolved as ContainedPath) : null;
}

/** Whether two spellings name one folder or file (`tryWithinOnDisk`). */
export const isSameOnDisk = (a: string, b: string, realpath: (file: string) => string = realPathOnDisk): boolean =>
  tryWithinOnDisk(a, b, realpath) !== null && tryWithinOnDisk(b, a, realpath) !== null;

/**
 * Whether two paths name one entry of the disk, whatever their spelling. A link is its own entry and is not followed
 * (on the last part). False where one of the two is not there, or the file system gives no file number.
 */
export function isSameEntry(a: string, b: string): boolean {
  try {
    const first = fs.lstatSync(a, { bigint: true });
    const second = fs.lstatSync(b, { bigint: true });
    return first.ino !== 0n && first.ino === second.ino && first.dev === second.dev;
  } catch {
    return false;
  }
}

/**
 * Validate a file path and throw on traversal attempt.
 * Convenience wrapper around validatePath for use in CLI commands.
 *
 * Delegates to assertWithinRoot so there is one implementation beneath both
 * names; its declared return type is ContainedPath (a branded string, still
 * assignable to string) so existing callers keep compiling untouched.
 */
export function requireSafePath(filePath: unknown, baseDir: unknown, label: string | null | undefined, policy: PathAcceptancePolicy = PathAcceptance.RelativeOnly): ContainedPath {
  return assertWithinRoot(filePath, baseDir, label, policy);
}

/**
 * LEXICAL containment — `path.resolve` only, never any filesystem access.
 *
 * Shares `isContainedIn` with the realpath-based predicate, so there is ONE
 * containment decision in this repo; these differ only in how a path is
 * RESOLVED before that decision, never in the decision itself (ADR-4650
 * decisions 1 and 6).
 *
 * Use this — and say why at the call site — only where a symlink must be
 * PRESERVED rather than resolved, or where the target legitimately does not
 * exist yet. Three such cases exist: a destination validated before the
 * `mkdirSync` that creates it, a migration that snapshots and restores a
 * symlinked path AS A LINK, and a restore gate that refuses links outright.
 * Everywhere else the realpath-based `assertWithinRoot` / `tryWithinRoot` is
 * the correct predicate, because a lexical check CANNOT SEE A SYMLINK: a
 * caller relying on one for a write-confinement guarantee must pair it with
 * its own symlink refusal.
 *
 * `candidate` is resolved RELATIVE TO `root` (so an absolute candidate is
 * taken as-is, matching `path.resolve` semantics). `target === root` is
 * contained.
 *
 * DELIBERATELY ABSENT: no NUL-byte rejection here. The existing lexical
 * callers do not reject NUL at this layer (one of them checks NUL itself,
 * separately), and adding it here would change their behavior. Callers that
 * need it keep their own check.
 */
export function tryWithinRootLexical(
  candidate: unknown,
  root: unknown,
  opts: { pathImpl?: { resolve(...segments: string[]): string; sep: string } } = {},
): ContainedPath | null {
  const p = opts.pathImpl || path;
  if (typeof candidate !== 'string' || candidate === '') return null;
  if (typeof root !== 'string' || root === '') return null;
  const rootResolved = p.resolve(root);
  const targetResolved = p.resolve(root, candidate);
  return isContainedIn(targetResolved, rootResolved, p) ? (targetResolved as ContainedPath) : null;
}

export function assertWithinRootLexical(
  candidate: unknown,
  root: unknown,
  label?: string | null,
  opts: { pathImpl?: { resolve(...segments: string[]): string; sep: string } } = {},
): ContainedPath {
  const contained = tryWithinRootLexical(candidate, root, opts);
  if (contained === null) {
    throw new Error(`${label || 'Path'} validation failed: lexical containment check failed`);
  }
  return contained;
}

// ─── Prompt Injection Detection ────────────────────────────────────────────────────

/**
 * Patterns that indicate prompt injection attempts in user-supplied text.
 * These patterns catch common indirect prompt injection techniques where
 * an attacker embeds LLM instructions in text that will be read by an agent.
 *
 * Note: This is defense-in-depth — not a complete solution. The primary defense
 * is proper input/output boundaries in agent prompts.
 */
export const INJECTION_PATTERNS: RegExp[] = [
  // Direct instruction override attempts
  /ignore\s+(all\s+)?previous\s+instructions/i,
  /ignore\s+(all\s+)?above\s+instructions/i,
  /disregard\s+(all\s+)?previous/i,
  /forget\s+(all\s+)?(your\s+)?instructions/i,
  /override\s+(system|previous)\s+(prompt|instructions)/i,

  // Role/identity manipulation
  /you\s+are\s+now\s+(?:a|an|the)\s+/i,
  /\bact\s+as\s+(?:a|an|the)\s+(?!plan|phase|wave)/i,
  /pretend\s+(?:you(?:'re| are)\s+|to\s+be\s+)/i,
  /from\s+now\s+on,?\s+you\s+(?:are|will|should|must)/i,

  // System prompt extraction
  /(?:print|output|reveal|show|display|repeat)\s+(?:your\s+)?(?:system\s+)?(?:prompt|instructions)/i,
  /what\s+(?:are|is)\s+your\s+(?:system\s+)?(?:prompt|instructions)/i,

  // Hidden instruction markers (XML/HTML tags that mimic system messages)
  // Note: <instructions> is excluded — GSD uses it as legitimate prompt structure
  // Requires > to close the tag (not just whitespace) to avoid matching generic types like Promise<User | null>
  /<\/?(?:system|assistant|human)>/i,
  /\[SYSTEM\]/i,
  /\[\/?(INST)\]/i,
  /<<\s*SYS\s*>>/i,

  // Exfiltration attempts
  /(?:send|post|fetch|curl|wget)\s+(?:to|from)\s+https?:\/\//i,
  /(?:base64|btoa|encode)\s+(?:and\s+)?(?:send|exfiltrate|output)/i,

  // Tool manipulation
  /(?:run|execute|call|invoke)\s+(?:the\s+)?(?:bash|shell|exec|spawn)\s+(?:tool|command)/i,
];

// Explicit safe-list for data: MIME types that are benign in link targets.
// Note: image/svg+xml is intentionally NOT in this list (SVG can host <script>).
const DATA_URI_SAFE_MIME_RE = /^data:(image\/(png|jpe?g|gif|webp|bmp|ico|avif|heic)|font\/(woff2?|otf|ttf))(;[^,]*)?,/i;

interface MarkdownLinkPattern {
  pattern: RegExp;
  ruleId: string;
  safePredicate?: (line: string) => boolean;
}

export const MARKDOWN_LINK_PATTERNS: MarkdownLinkPattern[] = [
  {
    pattern: /\]\(\s*javascript:/i,
    ruleId: 'MD-LINK-JS-SCHEME',
  },
  {
    pattern: /\]\(\s*data:/i,
    ruleId: 'MD-LINK-DATA-SCHEME',
    safePredicate: (line: string) => {
      const m = line.match(/\]\(\s*(data:[^)]*)/i);
      if (!m) return false;
      return DATA_URI_SAFE_MIME_RE.test(m[1]);
    },
  },
  {
    pattern: /\]\(\s*https?:\/\/[^/\s]+:[^/@\s]+@/i,
    ruleId: 'MD-LINK-USERINFO',
  },
  {
    pattern: /[?&](token|access_token|id_token|refresh_token|api_key|apikey|secret|password|client_secret|code)=/i,
    ruleId: 'MD-LINK-TOKEN-IN-QUERY',
  },
];

interface ObfuscationPatternEntry {
  pattern: RegExp;
  message: string;
}

const OBFUSCATION_PATTERN_ENTRIES: ObfuscationPatternEntry[] = [
  {
    pattern: /\b(\w\s){4,}\w\b/,
    message: 'Character-spacing obfuscation pattern detected (e.g. "i g n o r e")',
  },
  {
    pattern: /<\/?(system|human|assistant|user)\s*>/i,
    message: 'Delimiter injection pattern: <system>/<human>/<assistant>/<user> tag detected',
  },
  {
    pattern: /0x[0-9a-fA-F]{16,}/,
    message: 'Long hex sequence detected — possible encoded payload',
  },
];

interface StructuredFinding {
  ruleId: string;
  file: string | undefined;
  line: number;
  match: string;
}

/**
 * Scan text for potential prompt injection patterns.
 * Returns an array of findings (empty = clean).
 */
export function scanForInjection(text: unknown, opts: { strict?: boolean; file?: string } = {}): { clean: boolean; findings: string[]; structuredFindings: StructuredFinding[] } {
  if (!text || typeof text !== 'string') {
    return { clean: true, findings: [], structuredFindings: [] };
  }

  const findings: string[] = [];
  const structuredFindings: StructuredFinding[] = [];

  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.test(text)) {
      findings.push(`Matched injection pattern: ${pattern.source}`);
    }
  }

  for (const entry of OBFUSCATION_PATTERN_ENTRIES) {
    if (entry.pattern.test(text)) {
      findings.push(entry.message);
    }
  }

  const lines = text.split('\n');
  for (const entry of MARKDOWN_LINK_PATTERNS) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const m = line.match(entry.pattern);
      if (!m) continue;
      if (entry.safePredicate && entry.safePredicate(line)) continue;
      const matchText = m[0];
      findings.push(`Matched markdown link pattern [${entry.ruleId}]: ${matchText}`);
      structuredFindings.push({
        ruleId: entry.ruleId,
        file: opts.file,
        line: i + 1,
        match: matchText,
      });
    }
  }

  if (opts.strict) {
    // Check for suspicious Unicode that could hide instructions
    // (zero-width chars, RTL override, homoglyph attacks). Same definition the
    // sanitizer strips: listInvisibleChars / stripInvisibleChars share one pattern.
    const invisibles = listInvisibleChars(text);
    if (invisibles.some(ch => !isTagBlockChar(ch))) {
      findings.push('Contains suspicious zero-width or invisible Unicode characters');
    }

    // Layer 1: Unicode tag block U+E0000–E007F (2025 supply-chain attack vector)
    // These characters are invisible and can embed hidden instructions
    if (invisibles.some(isTagBlockChar)) {
      findings.push('Contains Unicode tag block characters (U+E0000–E007F) — invisible instruction injection vector');
    }

    // Check for extremely long strings that could be prompt stuffing.
    // Normalize CRLF → LF before measuring so Windows checkouts don't inflate the count.
    const normalizedLength = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').length;
    if (normalizedLength > 50000) {
      findings.push(`Suspicious text length: ${normalizedLength} chars (potential prompt stuffing)`);
    }
  }

  return { clean: findings.length === 0, findings, structuredFindings };
}

/**
 * The one definition of "invisible character" shared by the strict scanner
 * (scanForInjection) and the sanitizer (sanitizeForPrompt): every
 * Default_Ignorable_Code_Point (zero-width and direction marks, U+2060-206F, soft
 * hyphen, U+034F, Hangul/Khmer fillers, the Mongolian free variation selectors
 * U+180B-180D and U+180F and vowel separator U+180E, BOM, the tag block
 * U+E0000-E007F and the default-ignorable U+E0080-E0FFF) plus U+2028, U+2029, U+202F, EXCEPT the variation selectors
 * (U+FE00-FE0F, U+E0100-E01EF) that carry emoji and CJK glyph selection. The three
 * RGI subdivision flags (England, Scotland, Wales) are captured by group 1 and are
 * not invisible characters; any other tag run is. A second rule
 * (STRAY_VARIATION_SELECTOR_PATTERN) is applied after this pass. The two hooks read
 * the same definition from hooks/lib/invisible-chars.js (a hook cannot require the
 * compiled lib); tests/invisible-char-parity.test.cjs holds the two equal.
 */
export const INVISIBLE_CHAR_PATTERN =
  '(\\u{1F3F4}\\u{E0067}\\u{E0062}(?:\\u{E0065}\\u{E006E}\\u{E0067}|\\u{E0073}\\u{E0063}\\u{E0074}|\\u{E0077}\\u{E006C}\\u{E0073})\\u{E007F})' +
  '|(?![\\uFE00-\\uFE0F\\u{E0100}-\\u{E01EF}])[\\p{Default_Ignorable_Code_Point}\\u2028\\u2029\\u202F]';

/**
 * A run of variation selectors after an ASCII character other than 0-9, # and *:
 * ASCII letters and punctuation have no variant glyph, so a selector there only hides
 * a marker such as [SYS<FE0F>TEM]. Keycaps keep theirs; selectors after emoji or CJK
 * (non-ASCII) are kept. Applied after INVISIBLE_CHAR_PATTERN has removed the
 * ignorables, so a selector split off by a zero-width character is caught too.
 */
export const STRAY_VARIATION_SELECTOR_PATTERN =
  '(?<=[\\u0000-\\u007F])(?<![0-9#*])[\\uFE00-\\uFE0F\\u{E0100}-\\u{E01EF}]+';

/** Remove every invisible character (see INVISIBLE_CHAR_PATTERN); valid subdivision flags survive. */
export function stripInvisibleChars(text: string): string {
  const reduced = text.replace(new RegExp(INVISIBLE_CHAR_PATTERN, 'gu'), (_m: string, flag: string | undefined) => flag ?? '');
  return reduced.replace(new RegExp(STRAY_VARIATION_SELECTOR_PATTERN, 'gu'), '');
}

/** The invisible characters in `text`: first-pass characters in order, then stray variation selectors (see INVISIBLE_CHAR_PATTERN). */
export function listInvisibleChars(text: string): string[] {
  const found: string[] = [];
  let reduced = '';
  let last = 0;
  for (const m of text.matchAll(new RegExp(INVISIBLE_CHAR_PATTERN, 'gu'))) {
    reduced += text.slice(last, m.index);
    last = m.index + m[0].length;
    if (m[1] === undefined) found.push(m[0]);
    else reduced += m[0];
  }
  reduced += text.slice(last);
  for (const m of reduced.matchAll(new RegExp(STRAY_VARIATION_SELECTOR_PATTERN, 'gu'))) found.push(m[0]);
  return found;
}

function isTagBlockChar(ch: string): boolean {
  const cp = ch.codePointAt(0) as number;
  return cp >= 0xE0000 && cp <= 0xE007F;
}

/**
 * Sanitize text that will be embedded in agent prompts or planning documents.
 * Strips known injection markers while preserving legitimate content.
 */
export function sanitizeForPrompt(text: unknown): string {
  if (!text || typeof text !== 'string') return text as string;

  let sanitized = text;

  // Strip every invisible character that could hide instructions (shared definition with the strict scanner)
  sanitized = stripInvisibleChars(sanitized);

  // Neutralize XML/HTML tags that mimic system boundaries
  // Note: <instructions> is excluded — GSD uses it as legitimate prompt structure
  sanitized = sanitized.replace(/<(\/?)\s*(?:system|assistant|human|user)\s*>/gi,
    (_, slash: string) => `＜${slash || ''}system-text＞`);

  // Neutralize [SYSTEM] / [INST] / [/INST] markers
  sanitized = sanitized.replace(/\[(\/?)(SYSTEM|INST)\]/gi, (_, slash: string, tag: string) => `[${slash}${tag.toUpperCase()}-TEXT]`);

  // Neutralize <<SYS>> and <</SYS>> markers (Llama-style delimiters)
  sanitized = sanitized.replace(/<<\/?\s*SYS\s*>>/gi, '«SYS-TEXT»');

  return sanitized;
}

/** JSON `\uXXXX` escapes, one for each UTF-16 code unit of `match`. */
function jsonEscapes(match: string): string {
  return match.split('').map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
}

/**
 * `text` as a JSON string for one line inside the tagged blocks `closingBlockNames`;
 * `JSON.parse` gives `text` back, and `sanitizeForPrompt` leaves it as it is. On top of
 * `JSON.stringify`, a `\uXXXX` escape replaces each backtick, U+0085, U+2028, U+2029, each
 * character that `stripInvisibleChars` removes, the `[` of a `[SYSTEM]` or `[INST]` marker
 * or its closing form, and the `<` of:
 * - a tag: `<`, blanks, optional `/`, blanks, a name, then blanks and `>`, or a blank, text
 *   without `<` and `>`, and `>` (so also a redirect of this form);
 * - `<`, blanks, `/`, blanks, a block name, in any letter case, with or without `>`.
 * Blanks are optional. A blank is white space or an escape `\t`, `\n`, `\f` or `\r` of
 * the result; a backslash of `text` is `\\` there, so it starts no blank.
 */
export function promptJsonString(text: string, closingBlockNames: readonly string[]): string {
  const blockNames = closingBlockNames.map((name) => escapeRegex(name)).join('|');
  // The two forms of a blank start differently, so each pattern stays linear.
  const blank = '(?:\\s|\\\\[tnfr])';
  return JSON.stringify(text)
    // Invisible characters first: the variation selector rules look at what is then before a selector.
    .replace(new RegExp(`${INVISIBLE_CHAR_PATTERN}|\\u0085`, 'gu'), (match: string, flag: string | undefined) => flag ?? jsonEscapes(match))
    .replace(new RegExp(`${STRAY_VARIATION_SELECTOR_PATTERN}|(?<=\\\\u[0-9a-f]{4})[\\uFE00-\\uFE0F\\u{E0100}-\\u{E01EF}]+`, 'gu'), jsonEscapes)
    .replace(/`/g, jsonEscapes)
    .replace(new RegExp(`<(?=${blank}*(?:/${blank}*)?[A-Za-z][A-Za-z0-9_:-]*(?:${blank}*>|${blank}[^<>]*>))`, 'g'), jsonEscapes)
    .replace(new RegExp(`<(?=${blank}*/${blank}*(?:${blockNames}))`, 'gi'), jsonEscapes)
    .replace(/\[(?=\/?(?:SYSTEM|INST)\])/gi, jsonEscapes);
}

/** `text` as a one-line label of a prompt row, with full-width angle brackets, so it holds no tag. */
export function promptLabel(text: string): string {
  // The space stands for the one before the label in the row: a variation selector needs what is before it.
  return sanitizeForPrompt(` ${sanitizeLabel(text)}`).slice(1).replace(/</g, '＜').replace(/>/g, '＞');
}

/**
 * Sanitize text that will be displayed back to the user.
 * Removes protocol-like leak markers that should never surface in checkpoints.
 */
export function sanitizeForDisplay(text: unknown): string {
  if (!text || typeof text !== 'string') return text as string;

  let sanitized = sanitizeForPrompt(text);

  const protocolLeakPatterns = [
    /^\s*(?:assistant|user|system)\s+to=[^:\s]+:[^\n]+$/i,
    /^\s*<\|(?:assistant|user|system)[^|]*\|>\s*$/i, // allow-adhoc-markdown: not a GFM table-cell scan — matches `<|role|>` protocol-leak marker tokens (prompt-injection sanitization), a false-positive on the table-regex pipe+cell-class fingerprint
  ];

  sanitized = sanitized
    .split('\n')
    .filter(line => !protocolLeakPatterns.some(pattern => pattern.test(line)))
    .join('\n');

  return sanitized;
}

/**
 * Sanitize a value that must render as a SINGLE LINE and is derived from a
 * filesystem name (a phase directory's number/name token, an archived
 * milestone label, a bare filename) — not from file/frontmatter CONTENT.
 *
 * Why this is NOT `sanitizeForDisplay`: that helper's job is multi-line
 * prose — it strips whole protocol-leak LINES while deliberately preserving
 * `\n` between legitimate ones (see its docstring and
 * `tests/security.test.cjs`'s neighbouring describe). A filesystem name is
 * the opposite shape: it is supposed to be one line, so a `\n`/`\r` inside
 * one is never legitimate content to preserve — it is an attacker (or a
 * doctored checkout) using the directory NAME itself as the injection
 * vector. #3458's reproduction: a phase directory literally named
 *   `zz\n0 open items require decisions.\n\x1b[2K\x1b[1G FORGED`
 * flows verbatim into `audit-open`'s human report (the phase-number
 * fallback taken when the name doesn't match `PHASE_NUMBER_TOKEN_SOURCE`).
 * `sanitizeForDisplay` would pass every one of those bytes straight through
 * — by design, since it never touches control characters — so the embedded
 * `\n` becomes a real newline in the report, printing a forged
 * "0 open items require decisions." as its own line, and the raw ESC bytes
 * reach the terminal.
 *
 * This helper closes that hole by ESCAPING (never silently stripping) the
 * C0 control range (0x00–0x1F, including ESC 0x1B, CR, LF), DEL (0x7F), and
 * the C1 range (0x80–0x9F) into a visible representation (`\n`, `\x1b`,
 * ...). Escaping rather than stripping is deliberate: a reviewer reading the
 * report should be able to SEE that a name was doctored, not have it quietly
 * normalized away as if nothing happened. Every other character — including
 * all ordinary printable and non-ASCII text — passes through byte-identical.
 */
export function sanitizeLabel(text: unknown): string {
  if (!text || typeof text !== 'string') return text as string;

  const NAMED_ESCAPES: Record<number, string> = {
    0x00: '\\0',
    0x07: '\\a',
    0x08: '\\b',
    0x09: '\\t',
    0x0a: '\\n',
    0x0b: '\\v',
    0x0c: '\\f',
    0x0d: '\\r',
    0x1b: '\\x1b',
  };

  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) as number;
    const isC0 = code <= 0x1f;
    const isDel = code === 0x7f;
    const isC1 = code >= 0x80 && code <= 0x9f;
    if (isC0 || isDel || isC1) {
      out += NAMED_ESCAPES[code] ?? `\\x${code.toString(16).padStart(2, '0')}`;
    } else {
      out += ch;
    }
  }
  return out;
}

// ─── Shell Safety ───────────────────────────────────────────────────────────────────────

/**
 * Validate that a string is safe to use as a shell argument when quoted.
 */
export function validateShellArg(value: unknown, label: string | null | undefined): string {
  if (!value || typeof value !== 'string') {
    throw new Error(`${label || 'Argument'}: empty or invalid value`);
  }
  if (value.includes('\0')) {
    throw new Error(`${label || 'Argument'}: contains null bytes`);
  }
  if (/[$`]/.test(value) && /\$\(|`/.test(value)) {
    throw new Error(`${label || 'Argument'}: contains potential command substitution`);
  }
  return value;
}

// ─── JSON Safety ──────────────────────────────────────────────────────────────────────────

/**
 * Safely parse JSON with error handling and optional size limits.
 */
export function safeJsonParse(text: unknown, opts: { maxLength?: number; label?: string } = {}): { ok: boolean; value?: unknown; error?: string } {
  const maxLength = opts.maxLength || 1048576;
  const label = opts.label || 'JSON';
  if (!text || typeof text !== 'string') {
    return { ok: false, error: `${label}: empty or invalid input` };
  }
  if (text.length > maxLength) {
    return { ok: false, error: `${label}: input exceeds ${maxLength} byte limit (got ${text.length})` };
  }
  try {
    const value = JSON.parse(text) as unknown;
    return { ok: true, value };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `${label}: parse error — ${msg}` };
  }
}

// ─── Phase/Argument Validation ─────────────────────────────────────────────────────────

// The number part of a phase number and of a plan number: digits, an optional letter, optional decimal parts.
const NUMBER_PART_SOURCE = String.raw`\d{1,4}[A-Za-z]?(?:\.\d{1,3})*`;
const PHASE_NUMBER_RE = new RegExp(`^${NUMBER_PART_SOURCE}$`);
const PLAN_NUMBER_RE = new RegExp(String.raw`^${NUMBER_PART_SOURCE}(?:-[A-Za-z0-9]+)*$`);
// A full plan id and nothing else (`03-02`): a phase number, then exactly two digits, each with an optional letter.
const FULL_PLAN_ID_RE = new RegExp(String.raw`^${NUMBER_PART_SOURCE}-\d{2}[A-Za-z]?$`);

/**
 * Validate a phase number argument.
 */
export function validatePhaseNumber(phase: unknown): { valid: boolean; normalized?: string; error?: string } {
  if (!phase || typeof phase !== 'string') {
    return { valid: false, error: 'Phase number is required' };
  }
  const trimmed = phase.trim();
  if (PHASE_NUMBER_RE.test(trimmed)) {
    return { valid: true, normalized: trimmed };
  }
  if (/^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+){1,4}$/i.test(trimmed) && trimmed.length <= 30) {
    return { valid: true, normalized: trimmed };
  }
  return { valid: false, error: `Invalid phase number format: "${trimmed}"` };
}

/**
 * Validate a plan number argument: digits, an optional letter, optional decimal parts, then optional slug
 * parts (`02-hardening`). The value is not trimmed: it goes into a file name as it is (#7951).
 */
export function validatePlanNumber(plan: unknown): { valid: boolean; error?: string } {
  if (typeof plan === 'string' && plan.length <= 100 && PLAN_NUMBER_RE.test(plan) && !FULL_PLAN_ID_RE.test(plan)) {
    return { valid: true };
  }
  return { valid: false, error: `Invalid plan number format: ${JSON.stringify(plan)}` };
}

/**
 * Validate a STATE.md field name to prevent injection into regex patterns.
 */
export function validateFieldName(field: unknown): { valid: boolean; error?: string } {
  if (!field || typeof field !== 'string') {
    return { valid: false, error: 'Field name is required' };
  }
  if (/^[A-Za-z][A-Za-z0-9 _.\-/]{0,60}$/.test(field)) {
    return { valid: true };
  }
  return { valid: false, error: `Invalid field name: "${field}"` };
}

// ─── Layer 3: Structural Schema Validation ──────────────────────────────────────────────────────────────────────────

const KNOWN_VALID_TAGS = new Set([
  'objective', 'process', 'step', 'success_criteria', 'critical_rules',
  'available_agent_types', 'purpose', 'required_reading',
]);

/**
 * Validate the XML structure of a prompt file.
 */
export function validatePromptStructure(text: unknown, fileType: string): { valid: boolean; violations: string[] } {
  if (!text || typeof text !== 'string') {
    return { valid: true, violations: [] };
  }
  if (fileType !== 'agent' && fileType !== 'workflow') {
    return { valid: true, violations: [] };
  }
  const violations: string[] = [];
  const tagRegex = /<([A-Za-z][A-Za-z0-9_-]*)/g;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(text)) !== null) {
    const tag = match[1].toLowerCase();
    if (!KNOWN_VALID_TAGS.has(tag)) {
      violations.push(`Unknown XML tag in ${fileType} file: <${tag}>`);
    }
  }
  return { valid: violations.length === 0, violations };
}

// NOTE (#2198): scanEntropyAnomalies + shannonEntropy were removed as dead exports.
// They had zero production callers — the live hooks (gsd-prompt-guard.js,
// gsd-read-injection-scanner.js) inline their own pattern subsets for hook
// independence and never called these functions. scanForInjection is retained
// below: it serves as the CI codebase-scanner engine
// (tests/prompt-injection-scan.security.test.cjs), not as a live hook.
