/**
 * ingest-docs dependency-cycle check (#6693): `query ingest-docs.cycle-check --dir <dir>`.
 *
 * The graph is built ONLY from each classification's `depends_on`, so navigation links
 * never form a cycle. Lenient at the edge: a missing or non-array `depends_on`, a
 * non-string entry and a path that is not a classified `source_path` add no edge.
 *  - One normalisation serves `source_path` and `depends_on`; an entry is resolved
 *    against the listing document's directory first, then matched as written.
 *  - A cycle is a strongly connected set (size > 1, or a self-dependency), sorted.
 *  - Depth is the longest dependency path in documents over the condensation (a
 *    strongly connected set weighs its size); more than `max_depth` sets `depth_exceeded`.
 *  - Entries also match project-root paths (root = nearest ancestor of --dir holding .planning), percent-decoded; a case-only match needs `caseInsensitive`.
 *  - Files: regular (O_NOFOLLOW, or lstat + dev/ino), <= MAX_CLASSIFICATION_BYTES, MAX_CLASSIFICATION_FILES and
 *    MAX_CLASSIFICATION_TOTAL_BYTES (refused before the read that passes it); failure is `error()` alone.
 */

import fs from 'node:fs';
import path from 'node:path';
import { walkUpForPlanning } from './project-context.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6693: CJS interop import, as in coverage.cts
import io = require('./io.cjs');
const { output, error, ERROR_REASON } = io;

const DEFAULT_MAX_DEPTH = 50;
// Same 1 MiB cap as MAX_SETTINGS_FILE_BYTES in claude-settings-sources.cts (#4747):
// a classification is one small JSON object, so a larger file is not one.
const MAX_CLASSIFICATION_BYTES = 1024 * 1024;
// One classification per ingested document; more than this is not a classifications directory.
const MAX_CLASSIFICATION_FILES = 5000;
// Total bytes of all classifications in one directory. A classification is about a kilobyte, so
// 16 MiB holds 5000 documents of 3 KiB each; the cap bounds the memory and time of the cycle search
// (a maximum-size file costs ~370 ms and ~3.4 MB of heap), which the per-file and file-count caps
// alone leave at 5000 x 1 MiB.
const MAX_CLASSIFICATION_TOTAL_BYTES = 16 * 1024 * 1024;

interface CycleCheckResult {
  cycles: string[][];
  cyclic: string[];
  depth_exceeded: boolean;
  max_depth: number;
}

type LoadResult =
  | { ok: true; classifications: unknown[] }
  | { ok: false; error: string };

/** One normalisation for `source_path` and every `depends_on` entry. */
function normalizeDocPath(value: string): string {
  return path.posix.normalize(value.trim().replace(/\\/g, '/'));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The normalised `depends_on` strings of one classification; [] when absent or malformed. */
function declaredDependencies(classification: Record<string, unknown>): string[] {
  const raw = classification['depends_on'];
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' || entry.trim() === '') continue;
    out.push(entry);
  }
  return out;
}

/**
 * Node ids a `depends_on` entry may name, best first: resolved against the directory of
 * the document that lists it, then as written; each with and without a `?query` or `#fragment`.
 */
function dependencyCandidates(fromId: string, dep: string, root: string): string[] {
  const stripped = dep.replace(/[?#].*$/, '');
  // Every tier of the raw entry comes before any stripped or percent-decoded form, so a file literally
  // named `c#.md` is never shadowed by `c` found in an earlier tier; a malformed escape keeps the raw text.
  return [
    ...candidatesForForms(fromId, [dep], root),
    ...candidatesForForms(fromId, [stripped, decodePercent(dep), decodePercent(stripped)], root),
  ];
}

/** The tiered candidates (resolved, as written, unrooted, rooted) of one group of spellings of an entry. */
function candidatesForForms(fromId: string, forms: string[], root: string): string[] {
  const resolved = forms.flatMap((form) => {
    const normalized = normalizeDocPath(form);
    return path.posix.isAbsolute(normalized) ? [] : [path.posix.join(path.posix.dirname(fromId), normalized)];
  });
  const asWritten = forms.map(normalizeDocPath);
  // Root-relative forms are built from the raw entry: normalising `/../a.md` first would clamp it to `/a.md`.
  // A form that climbs above the project root names nothing inside it and is dropped.
  const rootRelative = forms
    .map((form) => path.posix.normalize(form.trim().replace(/\\/g, '/').replace(/^\/+/, '')))
    .filter((form) => form !== '..' && !form.startsWith('../'));
  // Project-root entries (`docs/adr/2.md`, `/docs/adr/2.md`) against absolute source paths.
  const rooted = root === '' ? [] : rootRelative.map((form) => path.posix.join(root, form));
  // A leading-slash entry is a project-root path; a relative `source_path` names it without the slash.
  const unrooted = forms
    .filter((form) => form.trim().replace(/\\/g, '/').startsWith('/'))
    .map((form) => path.posix.normalize(form.trim().replace(/\\/g, '/').replace(/^\/+/, '')))
    .filter((form) => form !== '..' && !form.startsWith('../'));
  return [...resolved, ...asWritten, ...unrooted, ...rooted].map((candidate) => path.posix.normalize(candidate));
}

function decodePercent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Case-insensitive fallback index: a path differing only in case; the first in code-unit order wins. */
function buildLowerCaseIndex(ids: Iterable<string>): Map<string, string> {
  const byLowerCase = new Map<string, string>();
  for (const id of [...ids].sort()) {
    const lower = id.toLowerCase();
    if (!byLowerCase.has(lower)) byLowerCase.set(lower, id);
  }
  return byLowerCase;
}

/**
 * The one dependency matcher: the classified document a `depends_on` entry of `fromId` names, or undefined.
 * Candidates are tried exact first, then (only with a lower-case index) by case-folded match.
 */
function resolveDependencyTarget(
  fromId: string,
  dep: string,
  projectRoot: string,
  ids: ReadonlySet<string>,
  byLowerCase: ReadonlyMap<string, string> | undefined,
): string | undefined {
  const candidates = dependencyCandidates(fromId, dep, projectRoot);
  return (
    candidates.find((candidate) => ids.has(candidate)) ??
    (byLowerCase !== undefined
      ? candidates.map((candidate) => byLowerCase.get(candidate.toLowerCase())).find((found) => found !== undefined)
      : undefined)
  );
}

/**
 * The declared `depends_on` entries by node id. Node ids are normalised source_paths; the entries of
 * every classification sharing a path are merged, so a duplicate never hides a dependency.
 * Pure: never throws on malformed input.
 */
function mergedDependencies(classifications: unknown): Map<string, string[]> {
  const declared = new Map<string, string[]>();
  for (const doc of Array.isArray(classifications) ? classifications : []) {
    if (!isRecord(doc)) continue;
    const sourcePath = doc['source_path'];
    if (typeof sourcePath !== 'string' || sourcePath.trim() === '') continue;
    const id = normalizeDocPath(sourcePath);
    let merged = declared.get(id);
    if (merged === undefined) {
      merged = [];
      declared.set(id, merged);
    }
    for (const dep of declaredDependencies(doc)) merged.push(dep);
  }
  return declared;
}

/**
 * Cycles in the dependency graph of a set of classifications.
 * Pure: reads nothing, writes nothing, never throws on malformed input.
 */
function findDependencyCycles(
  classifications: unknown,
  { maxDepth = DEFAULT_MAX_DEPTH, root = '', caseInsensitive = false }: { maxDepth?: number; root?: string; caseInsensitive?: boolean } = {},
): CycleCheckResult {
  const projectRoot = typeof root === 'string' && root.trim() !== '' ? normalizeDocPath(root) : '';

  const declared = mergedDependencies(classifications);
  const edgesByNode = new Map<string, Set<string>>();
  for (const id of declared.keys()) edgesByNode.set(id, new Set<string>());

  const idSet = new Set(edgesByNode.keys());
  const byLowerCase = caseInsensitive ? buildLowerCaseIndex(idSet) : undefined;

  // Keep only edges to classified sources; a fragment (`a.md#why`) names `a.md`.
  for (const [id, deps] of declared) {
    const edges = edgesByNode.get(id);
    if (edges === undefined) continue;
    for (const dep of deps) {
      const target = resolveDependencyTarget(id, dep, projectRoot, idSet, byLowerCase);
      if (target !== undefined) edges.add(target);
    }
  }

  // Integer vertices in sorted-name order; the graph does not depend on file names beyond that order.
  const nodes = [...edgesByNode.keys()].sort();
  const vertexOf = new Map<string, number>(nodes.map((id, v) => [id, v]));
  const adjacency: number[][] = nodes.map((id) =>
    [...(edgesByNode.get(id) ?? [])].map((target) => vertexOf.get(target) ?? 0).sort((a, b) => a - b),
  );

  const { components, componentOf } = stronglyConnectedComponents(adjacency);

  // Longest dependency path in documents over the condensation. Tarjan emits a
  // component only after every component it reaches, so one pass in emission order suffices.
  const longest: number[] = [];
  let longestPath = 0;
  components.forEach((members, c) => {
    let deepest = 0;
    for (const v of members) {
      for (const w of adjacency[v] ?? []) {
        const next = componentOf[w] ?? c;
        if (next !== c) deepest = Math.max(deepest, longest[next] ?? 0);
      }
    }
    const length = members.length + deepest;
    longest.push(length);
    longestPath = Math.max(longestPath, length);
  });

  // Cycles are reported even when the depth cap is exceeded: a long chain must not hide them.
  const depthExceeded = longestPath > maxDepth;
  const cycleSets: string[][] = [];
  components.forEach((members) => {
    const first = members[0] ?? 0;
    const selfLoop = members.length === 1 && (adjacency[first] ?? []).includes(first);
    if (members.length > 1 || selfLoop) cycleSets.push(members.map((v) => nodes[v] ?? '').sort());
  });
  // Code-unit order, so the report does not change with the host locale.
  const cycles = cycleSets.sort((a, b) => ((a[0] ?? '') < (b[0] ?? '') ? -1 : (a[0] ?? '') > (b[0] ?? '') ? 1 : 0));
  const cyclic = [...new Set(cycles.flat())].sort();
  return { cycles, cyclic, depth_exceeded: depthExceeded, max_depth: maxDepth };
}

/**
 * Tarjan's strongly connected components over integer vertices, iterative (no call-stack
 * depth limit). Components come out in reverse topological order of the condensation.
 */
function stronglyConnectedComponents(adjacency: number[][]): { components: number[][]; componentOf: number[] } {
  const n = adjacency.length;
  const order: number[] = new Array<number>(n).fill(-1);
  const low: number[] = new Array<number>(n).fill(0);
  const onStack: boolean[] = new Array<boolean>(n).fill(false);
  const componentOf: number[] = new Array<number>(n).fill(-1);
  const components: number[][] = [];
  const stack: number[] = [];
  let counter = 0;

  const open = (v: number): void => {
    order[v] = counter;
    low[v] = counter;
    counter += 1;
    stack.push(v);
    onStack[v] = true;
  };

  for (let root = 0; root < n; root++) {
    if ((order[root] ?? -1) !== -1) continue;
    open(root);
    const work: Array<{ v: number; next: number }> = [{ v: root, next: 0 }];
    for (let frame = work[work.length - 1]; frame !== undefined; frame = work[work.length - 1]) {
      const v = frame.v;
      const successors = adjacency[v] ?? [];
      if (frame.next < successors.length) {
        const w = successors[frame.next] ?? 0;
        frame.next += 1;
        if ((order[w] ?? -1) === -1) {
          open(w);
          work.push({ v: w, next: 0 });
        } else if (onStack[w] === true) {
          low[v] = Math.min(low[v] ?? 0, order[w] ?? 0);
        }
        continue;
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent !== undefined) low[parent.v] = Math.min(low[parent.v] ?? 0, low[v] ?? 0);
      if (low[v] === order[v]) {
        const members: number[] = [];
        let member: number | undefined;
        do {
          member = stack.pop();
          if (member === undefined) break;
          onStack[member] = false;
          componentOf[member] = components.length;
          members.push(member);
        } while (member !== v);
        components.push(members);
      }
    }
  }
  return { components, componentOf };
}

// File identity is read with { bigint: true }: a Windows file id exceeds 2^53, so as a number two
// different files can round to the same dev/ino.
type BigIntLstat = (file: string, options: { bigint: true }) => fs.BigIntStats;

/** Test seams for the file read: the open-flag constant and the lstat, so the no-O_NOFOLLOW (Windows) path runs on any host. */
interface ReadSeams {
  noFollow?: number | undefined;
  lstatSync?: BigIntLstat;
  /** Lowers MAX_CLASSIFICATION_TOTAL_BYTES so the aggregate boundary is testable with small files. */
  maxTotalBytes?: number;
}

/**
 * Whether the filesystem holding `dir` folds case: a `*.json` entry whose case-swapped name
 * is NOT itself a directory entry is looked up again under that swapped name, and the
 * filesystem folds case when that names the same file (same dev and ino). A swapped name
 * that is its own entry (a planted hardlink or symlink beside the real file) proves nothing,
 * and a symlink on either side is never taken as proof (lstat, not stat). Reads only; a
 * directory with no usable `*.json` entry reports false.
 */
function isCaseInsensitiveDirectory(
  dir: string,
  { readdirSync = fs.readdirSync, lstatSync = fs.lstatSync }: { readdirSync?: (dir: string) => string[]; lstatSync?: BigIntLstat } = {},
): boolean {
  try {
    const entries = readdirSync(dir);
    const present = new Set(entries);
    for (const name of entries.filter((entry) => entry.endsWith('.json')).sort()) {
      const swapped = name === name.toUpperCase() ? name.toLowerCase() : name.toUpperCase();
      if (swapped === name || present.has(swapped)) continue;
      const original = lstatSync(path.join(dir, name), { bigint: true });
      if (original.isSymbolicLink()) continue;
      const other = lstatSync(path.join(dir, swapped), { bigint: true });
      if (other.isSymbolicLink()) return false;
      return original.dev === other.dev && original.ino === other.ino;
    }
    return false;
  } catch {
    return false;
  }
}

/** True for a source path that is absolute (POSIX, or a Windows drive after normalisation). */
function isAbsoluteSourcePath(value: string): boolean {
  const normalized = normalizeDocPath(value);
  return path.posix.isAbsolute(normalized) || /^[A-Za-z]:\//.test(normalized);
}

/**
 * True when a classification with an absolute `source_path` lists a `depends_on` entry that names no
 * classified document without a project root. Entries that resolve doc-relative or as written never
 * need the root, so only an entry the root could still match makes the root unknown an error.
 */
function hasUnmatchedAbsoluteEntry(classifications: unknown[], caseInsensitive: boolean): boolean {
  const declared = mergedDependencies(classifications);
  const ids = new Set(declared.keys());
  const byLowerCase = caseInsensitive ? buildLowerCaseIndex(ids) : undefined;
  for (const [id, deps] of declared) {
    if (!isAbsoluteSourcePath(id)) continue;
    if (deps.some((dep) => resolveDependencyTarget(id, dep, '', ids, byLowerCase) === undefined)) return true;
  }
  return false;
}

/**
 * The project root the project-root `depends_on` entries are matched against. It is derived
 * from the absolute classifications directory, not the invoking directory: the nearest ancestor
 * holding `.planning`, through the shared resolver (`walkUpForPlanning`). A directory with no
 * such ancestor falls back to the dispatcher's root when that holds a `.planning`. When neither
 * names a project, the root is unknown: that is an error when a classification with an absolute
 * `source_path` lists an entry that stays unmatched without the root, never an empty cycle list.
 */
function resolveCycleRoot(
  resolvedDir: string,
  dispatcherRoot: string,
  classifications: unknown[],
  caseInsensitive: boolean,
): { ok: true; root: string } | { ok: false; error: string } {
  const walked = walkUpForPlanning(resolvedDir);
  if (walked.source !== 'none') return { ok: true, root: walked.root };
  const holdsPlanning = (candidate: string): boolean => {
    try {
      return fs.statSync(path.join(candidate, '.planning')).isDirectory();
    } catch {
      return false;
    }
  };
  if (dispatcherRoot !== '' && holdsPlanning(dispatcherRoot)) return { ok: true, root: dispatcherRoot };
  if (hasUnmatchedAbsoluteEntry(classifications, caseInsensitive)) {
    return {
      ok: false,
      error: `cannot resolve the project root: no .planning directory at or above ${resolvedDir} or at ${dispatcherRoot}; absolute source_path entries cannot be matched against project-root depends_on entries`,
    };
  }
  return { ok: true, root: dispatcherRoot };
}

/** Parsed contents of every `*.json` in `dir`, in file-name order. */
function readClassifications(dir: string, seams: ReadSeams = {}): LoadResult {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
  } catch (e) {
    return { ok: false, error: `cannot read classifications directory ${dir}: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (names.length > MAX_CLASSIFICATION_FILES) {
    return { ok: false, error: `refusing classifications directory ${dir}: ${names.length} files exceeds the ${MAX_CLASSIFICATION_FILES}-file limit` };
  }
  const maxTotal = seams.maxTotalBytes ?? MAX_CLASSIFICATION_TOTAL_BYTES;
  const classifications: unknown[] = [];
  let total = 0;
  for (const name of names) {
    const file = path.join(dir, name);
    const overTotal = (size: number): string | undefined =>
      total + size > maxTotal ? `refusing classifications directory ${dir}: ${total + size} bytes of classifications exceeds the ${maxTotal}-byte total limit` : undefined;
    const read = readClassificationFile(file, seams, overTotal);
    if (!read.ok) return read;
    // The bytes read from the file, not the decoded text: invalid UTF-8 decodes to longer replacement characters.
    const size = read.bytes;
    const refused = overTotal(size);
    if (refused !== undefined) return { ok: false, error: refused };
    total += size;
    try {
      classifications.push(JSON.parse(read.text));
    } catch (e) {
      return { ok: false, error: `cannot parse classification ${file}: ${e instanceof Error ? e.message : String(e)}` };
    }
  }
  return { ok: true, classifications };
}

/**
 * One classification's text. The file is opened with O_NOFOLLOW (so a symlink swapped in
 * after the directory listing is refused, not followed) and every check and the bounded
 * read use the open descriptor. Where O_NOFOLLOW is undefined (Windows) an lstat before
 * the open and a dev/ino identity check against the descriptor stand in for it.
 */
function readClassificationFile(
  file: string,
  seams: ReadSeams = {},
  refuseSize: (size: number) => string | undefined = () => undefined,
): { ok: true; text: string; bytes: number } | { ok: false; error: string } {
  const noFollow = Object.prototype.hasOwnProperty.call(seams, 'noFollow') ? seams.noFollow : fs.constants.O_NOFOLLOW;
  const lstat = seams.lstatSync ?? fs.lstatSync;
  let fd: number | undefined;
  try {
    let before: fs.BigIntStats | undefined;
    if (noFollow === undefined) {
      before = lstat(file, { bigint: true });
      if (before.isSymbolicLink()) return { ok: false, error: `refusing classification ${file}: it is a symbolic link` };
      // Without O_NONBLOCK (Windows) a pipe or device must be refused before the open can block on it.
      if (!before.isFile()) return { ok: false, error: `refusing classification ${file}: it is not a regular file` };
    }
    try {
      // O_NONBLOCK: opening a FIFO named *.json returns at once and the fstat below refuses it, instead of waiting for a writer.
      fd = fs.openSync(file, fs.constants.O_RDONLY | (noFollow ?? 0) | (fs.constants.O_NONBLOCK || 0));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ELOOP') return { ok: false, error: `refusing classification ${file}: it is a symbolic link` };
      throw e;
    }
    const stat = fs.fstatSync(fd, { bigint: true });
    if (before !== undefined && (before.dev !== stat.dev || before.ino !== stat.ino)) {
      return { ok: false, error: `refusing classification ${file}: it changed while being opened` };
    }
    if (!stat.isFile()) return { ok: false, error: `refusing classification ${file}: it is not a regular file` };
    if (stat.size > BigInt(MAX_CLASSIFICATION_BYTES)) {
      return { ok: false, error: `refusing classification ${file}: ${stat.size} bytes exceeds the ${MAX_CLASSIFICATION_BYTES}-byte limit` };
    }
    // The aggregate cap is checked on the descriptor's size, before any byte is read.
    const refusedTotal = refuseSize(Number(stat.size)); // exact: at most MAX_CLASSIFICATION_BYTES here
    if (refusedTotal !== undefined) return { ok: false, error: refusedTotal };
    // Bounded read: at most one byte past the cap, so a file that grew after the fstat is still refused.
    const buffer = Buffer.alloc(MAX_CLASSIFICATION_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const got = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (got === 0) break;
      length += got;
    }
    if (length > MAX_CLASSIFICATION_BYTES) {
      return { ok: false, error: `refusing classification ${file}: more than ${MAX_CLASSIFICATION_BYTES} bytes exceeds the ${MAX_CLASSIFICATION_BYTES}-byte limit` };
    }
    return { ok: true, text: buffer.toString('utf-8', 0, length), bytes: length };
  } catch (e) {
    return { ok: false, error: `cannot parse classification ${file}: ${e instanceof Error ? e.message : String(e)}` };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** `ingest-docs cycle-check --dir <CLASSIFICATIONS_DIR>`. */
function cmdIngestDocsCycleCheck(options: { dir?: string | null } = {}, raw: boolean, context: { projectRoot: string; cwd?: string }): void {
  const dir = options.dir;
  if (typeof dir !== 'string' || dir === '') {
    error('Usage: gsd-tools query ingest-docs.cycle-check --dir <CLASSIFICATIONS_DIR>', ERROR_REASON.USAGE);
    return;
  }
  // A relative --dir resolves against the directory the dispatcher was pointed at (the --project-dir value when given, else --cwd, else the invoking directory), as the other relative-path flags do.
  const resolvedDir = path.resolve(context.cwd ?? process.cwd(), dir);
  const loaded = readClassifications(resolvedDir);
  if (!loaded.ok) {
    // Like the sibling verbs (claude-orchestration readWavesManifest): error() alone, no stdout payload.
    error(loaded.error);
    return;
  }
  // The root comes from the classifications directory (nearest ancestor with .planning), not from where the
  // command ran: absolute source paths are matched against root-relative entries. A case-only match applies
  // only on a case-folding filesystem.
  const caseInsensitive = isCaseInsensitiveDirectory(resolvedDir);
  const rooted = resolveCycleRoot(resolvedDir, context.projectRoot, loaded.classifications, caseInsensitive);
  if (!rooted.ok) {
    error(rooted.error);
    return;
  }
  output(
    findDependencyCycles(loaded.classifications, {
      root: rooted.root,
      caseInsensitive,
    }),
    raw,
  );
}

export = {
  cmdIngestDocsCycleCheck,
  findDependencyCycles,
  readClassifications,
  isCaseInsensitiveDirectory,
  normalizeDocPath,
  DEFAULT_MAX_DEPTH,
  MAX_CLASSIFICATION_BYTES,
  MAX_CLASSIFICATION_FILES,
  MAX_CLASSIFICATION_TOTAL_BYTES,
};
