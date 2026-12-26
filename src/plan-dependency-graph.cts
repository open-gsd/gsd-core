/**
 * Plan Dependency Graph — shared halt-propagation over a plan's depends_on DAG (#2830).
 *
 * Two independent "which plans are incomplete" readers exist in this codebase:
 * phase.cts's wave-grouping (`cmdPhasePlanIndex`) and phase-locator.cts's
 * phase-location primitive (`searchPhaseInDir`, consumed by ~50 symbols across
 * five command routers). Before #2830, only the former parsed `depends_on` —
 * and even it used the DAG only for topological wave assignment, never to
 * propagate a halted plan's block onto its dependents. The latter never parsed
 * `depends_on` at all; it derived completion from summary-file presence only.
 * A plan that reaches a designed stop still writes a SUMMARY (recording the
 * halt in prose only — no prior structured status existed for it), so both
 * readers saw it as ordinary "complete" and reported its dependents as
 * ordinary incomplete work, available to spawn against.
 *
 * This module is the SINGLE topological-order + halt-propagation engine both
 * readers call (and, since #5823, `planning-inspect.cts`'s plan rows), so
 * they share one propagation rule. Each
 * caller resolves its own raw `depends_on` tokens to canonical plan ids
 * (case-fold + `extractCanonicalPlanId` fallback — the same resolution
 * already performed by phase.cts's `computeDependencyLevels`) before
 * building `PlanHaltNode[]`; this module owns the graph traversal (exactly
 * one pass — Kahn's algorithm, or none at all when the caller already has a
 * valid topological order, see `computeHaltPropagation`'s `precomputedOrder`
 * parameter) plus the two small pure helpers below (`isHaltedStatus`,
 * `buildSummaryFileIndex`) that both callers would otherwise duplicate
 * identically — the exact "two implementations, one drifts" failure mode
 * this fix exists to close. Each caller still owns its own file I/O (the
 * actual `fs.readFileSync` + `extractFrontmatter` calls); only the
 * interpretive logic is centralized here — except the SUMMARY-file
 * read+extract wrapper itself (`isSummaryFileHalted`), which both callers
 * previously duplicated near-identically and which is now centralized here
 * too, for the same reason.
 */

import fs from 'node:fs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- frontmatter.cjs is an export= CommonJS module
import frontmatterMod = require('./frontmatter.cjs');
const { extractFrontmatter } = frontmatterMod;

/**
 * The one place "does this SUMMARY status value mean halted" is decided.
 * Case-insensitive, trims whitespace. Every halt reader reaches this through
 * `isSummaryFileHalted` below, on whichever SUMMARY that reader looked up for
 * the plan, so the status value that means "halted" cannot drift between them.
 */
function isHaltedStatus(status: unknown): boolean {
  if (typeof status !== 'string') return false;
  // #2830 review (defect 2): strip an unquoted trailing YAML comment (a run
  // of whitespace followed by `#` and the rest of the line) before
  // trimming/lowercasing. YAML scalars don't need quoting to carry an inline
  // comment (`status: halted # designed stop`), but `extractFrontmatter`
  // does not strip one — and all four summary templates literally show that
  // spelling as guidance on the value line. Without this, an executor that
  // mimics the template's own presentation would write a halt that silently
  // reads back as not-halted. A `#` with no preceding whitespace is NOT a
  // YAML comment start, so `halted#nospace` intentionally still fails to match.
  const withoutTrailingComment = status.replace(/\s+#.*$/, '');
  return withoutTrailingComment.trim().toLowerCase() === 'halted';
}

/**
 * Read a plan's SUMMARY file and report whether it declares `status: halted`
 * (a designed stop, not an ordinary completion). Returns false — never
 * throws — on a missing/unreadable/malformed SUMMARY, so an unreadable file
 * degrades to the pre-#2830 behavior ("has a SUMMARY = complete") rather
 * than breaking any caller.
 *
 * Four callers share this wrapper: `phase.cts`'s `cmdPhasePlanIndex`,
 * `phase-locator.cts`'s `searchPhaseInDir` (the phase-location primitive
 * consumed by ~50 symbols across five command routers), since #5823
 * `planning-inspect.cts`'s `readHalted`, and since #7319 `milestone.cts`'s
 * `cmdRequirementsReadyIds`. The first two previously
 * carried a near-identical local copy (read file -> `extractFrontmatter` ->
 * `isHaltedStatus` -> swallow errors) that this module's own header comment
 * calls out as the exact "two implementations, one drifts" failure mode it
 * exists to prevent — centralizing the read+extract wrapper here, not just
 * the `isHaltedStatus` predicate, closes that gap.
 *
 * Takes a single resolved `summaryPath` (not a `dir` + `filename` pair) —
 * `phase-locator.cts`'s prior local copy took the two parts separately and
 * `path.join`'d them internally; that caller now does the join itself
 * before calling in, so every caller shares one signature.
 *
 * @param summaryPath - absolute or relative path to a `*-SUMMARY.md` file.
 */
function isSummaryFileHalted(summaryPath: string): boolean {
  const content = readSummaryFrontmatterPrefix(summaryPath);
  if (content === null) return false;
  try {
    return isHaltedStatus(extractFrontmatter(content, summaryPath)['status']);
  } catch {
    return false;
  }
}

/**
 * Build a planId -> summary-filename lookup from a phase's summary file
 * list, keyed by both the exact SUMMARY-file-derived id and its canonical
 * form (mirrors the `completedPlanIds` construction each caller already
 * performs for its own SUMMARY-presence check — same `summaryFiles` list,
 * same exact/canonical key pair — so the two can never disagree about which
 * summary file belongs to which plan id). `extractCanonicalPlanId` is
 * supplied by the caller (each module owns its own resolution helper).
 */
function buildSummaryFileIndex(
  summaryFiles: string[],
  extractCanonicalPlanId: (filename: string) => string,
): Map<string, string> {
  const index = new Map<string, string>();
  for (const s of summaryFiles) {
    const exact = s.replace('-SUMMARY.md', '').replace('SUMMARY.md', '');
    const canonical = extractCanonicalPlanId(s);
    index.set(exact, s);
    if (canonical !== exact) index.set(canonical, s);
  }
  return index;
}

/**
 * #3345: the one place "does this SUMMARY status value mean blocked" is
 * decided, sibling to `isHaltedStatus` above. A SUMMARY declaring
 * `status: blocked` records a plan that could NOT finish — it is a failure
 * record, not a completion record — so it must not count toward
 * `completed_plans` (scanPhasePlans's summaryCount) nor read as
 * `has_summary: true` in phase-plan-index's `incomplete` construction.
 *
 * `halted` is deliberately NOT matched here: a designed stop still writes a
 * completion record (#2830's model — its dependents get `blocked_by` halt
 * propagation), so a `status: halted` SUMMARY keeps counting as summarized.
 * Case-insensitive, trims whitespace, and strips an unquoted trailing YAML
 * comment exactly like `isHaltedStatus` (same #2830 review defect-2 rule).
 */
function isBlockedStatus(status: unknown): boolean {
  if (typeof status !== 'string') return false;
  const withoutTrailingComment = status.replace(/\s+#.*$/, '');
  return withoutTrailingComment.trim().toLowerCase() === 'blocked';
}

// #3345: SUMMARY frontmatter sits at byte 0 and closes well before the body,
// so only a bounded prefix is ever needed to read the `status` marker — the
// same cap discipline as plan-scan.cts's PLAN_FRONTMATTER_READ_CAP (#2349),
// kept here because this predicate's primary caller (scanPhasePlans) loops
// over every phase directory on hot paths (state sync, roadmap progress).
const SUMMARY_FRONTMATTER_READ_CAP = 64 * 1024;

/**
 * #5789: the ONE reader behind both SUMMARY status predicates
 * (`isSummaryFileHalted`, `isSummaryFileBlocked`), so they agree on which
 * inputs are read. Opens O_NONBLOCK (never blocks on a FIFO; the flag is
 * undefined on Windows, where FIFOs do not exist), decides the type on the
 * opened fd (no stat-then-open swap window), refuses anything but a regular
 * file (FIFO, /dev/zero via a symlink, socket, directory), and reads at most
 * SUMMARY_FRONTMATTER_READ_CAP bytes from offset 0. Symlinks to regular files
 * are still followed. Returns null on any error or non-regular input.
 */
function readSummaryFrontmatterPrefix(summaryPath: string): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(summaryPath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
    if (!fs.fstatSync(fd).isFile()) return null;
    const buf = Buffer.allocUnsafe(SUMMARY_FRONTMATTER_READ_CAP);
    let total = 0;
    while (total < SUMMARY_FRONTMATTER_READ_CAP) {
      const n = fs.readSync(fd, buf, total, SUMMARY_FRONTMATTER_READ_CAP - total, total);
      if (n === 0) break;
      total += n;
    }
    return buf.toString('utf8', 0, total);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // close failure on a read-only fd is not actionable
      }
    }
  }
}

/**
 * #7520: what a SUMMARY file is worth as a plan's completion record, in one
 * read: 'completion' (a readable regular file whose frontmatter does not
 * declare `status: blocked` — a readable SUMMARY with no `status` key counts,
 * and `status: halted` stays counted per #2830), 'blocked' (readable, `status:
 * blocked`, #3345), or 'unreadable' (could not be opened or read, or is not a
 * regular file: missing, no read permission, dangling symlink, directory, FIFO
 * or device, #5789). Before #7520 an unreadable SUMMARY kept its
 * filename-existence meaning (fail-open, #3345); it is not a completion record
 * now — a plan whose SUMMARY cannot be read is not finished.
 */
function classifySummaryFile(summaryPath: string): 'completion' | 'blocked' | 'unreadable' {
  const content = readSummaryFrontmatterPrefix(summaryPath);
  if (content === null) return 'unreadable';
  if (content.length === 0) return 'completion';
  return isBlockedStatus(extractFrontmatter(content, summaryPath)['status']) ? 'blocked' : 'completion';
}

/**
 * #3345: read a SUMMARY file's frontmatter `status` (bounded-prefix read) and
 * report whether it declares `status: blocked`. Returns false — never throws —
 * on a missing/unreadable/malformed/non-regular SUMMARY: its status is not
 * `blocked`. Whether the file counts as a completion record at all is
 * `classifySummaryFile`'s answer (#7520), not this predicate's.
 *
 * Callers: milestone.cts's `cmdRequirementsReadyIds` (#7319); the #5789 parity
 * tests pin it against `isSummaryFileHalted`.
 */
function isSummaryFileBlocked(summaryPath: string): boolean {
  const content = readSummaryFrontmatterPrefix(summaryPath);
  if (content === null || content.length === 0) return false;
  return isBlockedStatus(extractFrontmatter(content, summaryPath)['status']);
}

// The heading the executor appends to a SUMMARY whose self-check failed
// (agents/gsd-executor.md, "Append result to SUMMARY.md").
const FAILED_SELF_CHECK_RE = /^##[ \t]+Self-Check:[ \t]*FAILED\b/m;

/**
 * #7131: true only when the SUMMARY is positive evidence that its plan completed:
 * a readable, non-empty regular file whose frontmatter `status` is not `blocked`,
 * `halted` or `failed` and that carries no failed self-check. Unlike the two
 * predicates above this one fails closed. The self-check is appended at the end
 * of the file, so a SUMMARY that fills the read cap is not counted either.
 */
function isSummaryFileCompleted(summaryPath: string): boolean {
  const content = readSummaryFrontmatterPrefix(summaryPath);
  if (content === null || content.length === 0) return false;
  if (Buffer.byteLength(content, 'utf8') >= SUMMARY_FRONTMATTER_READ_CAP) return false;
  if (FAILED_SELF_CHECK_RE.test(content)) return false;
  try {
    const status = extractFrontmatter(content, summaryPath)['status'];
    return !isBlockedStatus(status) && !isHaltedStatus(status) && !isFailedStatus(status);
  } catch {
    return false;
  }
}

/** Same trailing-comment, trim and case rule as `isBlockedStatus`. */
function isFailedStatus(status: unknown): boolean {
  if (typeof status !== 'string') return false;
  return status.replace(/\s+#.*$/, '').trim().toLowerCase() === 'failed';
}

interface PlanHaltNode {
  /** Canonical plan id, already resolved — matches another node's `id` for a dependency edge to count. */
  id: string;
  /** Dependency ids, already resolved to `id` values present in this node list. Unresolved/cross-phase deps must be filtered out by the caller before this call. */
  resolvedDependsOn: string[];
  /** True iff this plan's own completion record (SUMMARY) declares `status: halted`. */
  halted: boolean;
}

interface HaltPropagationResult {
  /**
   * Topological order (Kahn's algorithm), dependencies before dependents.
   * A length shorter than the input `nodes.length` signals a dependency
   * cycle among the unlisted ids — mirrors `computeDependencyLevels`'s
   * `visited` counter contract.
   */
  order: string[];
  visited: number;
  /**
   * planId -> de-duplicated list of halted plan ids that transitively block
   * it (direct or via any number of intermediate dependents). No entry means
   * not blocked. A halted plan's own id is never a key in its own value — a
   * halted plan is halted, not blocked by itself.
   */
  blockedBy: Map<string, string[]>;
}

/**
 * Computes halt-propagation over a plan dependency DAG.
 *
 * `precomputedOrder`: when the caller ALREADY has a valid topological order
 * for these exact node ids (e.g. phase.cts's `cmdPhasePlanIndex`, which runs
 * `computeDependencyLevels`'s Kahn's-algorithm pass for wave assignment
 * before ever calling this function), pass it here and this function skips
 * running Kahn's algorithm a second time — the halt-propagation forward pass
 * below only needs A valid topological order, not to derive one itself.
 * Omit it (as phase-locator.cts's `searchPhaseInDir` does — it has no prior
 * traversal of this DAG) and this function derives the order itself; either
 * way, exactly one Kahn's-algorithm pass runs per caller, never two.
 *
 * Diamond-safe (a plan blocked via two different halted ancestors gets both
 * in its `blockedBy` list, deduplicated) and transitive-safe (a dependent of
 * a dependent of a halted plan is blocked, at any depth).
 */
function computeHaltPropagation(nodes: PlanHaltNode[], precomputedOrder?: string[]): HaltPropagationResult {
  const byId = new Map(nodes.map((n) => [n.id, n]));

  let order: string[];
  let visited: number;

  if (precomputedOrder) {
    // Caller already ran Kahn's algorithm over this exact node set (same ids)
    // — trust its order and skip re-deriving one. `visited` mirrors the same
    // "count of nodes reachable in valid topological order" contract a fresh
    // derivation would produce.
    order = precomputedOrder;
    visited = precomputedOrder.length;
  } else {
    const inDeg = new Map<string, number>();
    const adj = new Map<string, string[]>(); // dependency id -> dependent ids

    for (const n of nodes) {
      if (!inDeg.has(n.id)) inDeg.set(n.id, 0);
      if (!adj.has(n.id)) adj.set(n.id, []);
      for (const depId of n.resolvedDependsOn) {
        if (!byId.has(depId)) continue; // fail-safe: caller should have filtered these already
        if (!adj.has(depId)) adj.set(depId, []);
        (adj.get(depId) as string[]).push(n.id);
        inDeg.set(n.id, (inDeg.get(n.id) ?? 0) + 1);
      }
    }

    const queue: string[] = [];
    for (const n of nodes) {
      if ((inDeg.get(n.id) ?? 0) === 0) queue.push(n.id);
    }

    // Dequeue by head index, not Array.shift() — O(1) amortized, same
    // rationale as computeDependencyLevels (#307).
    let head = 0;
    let v = 0;
    while (head < queue.length) {
      const cur = queue[head++];
      v++;
      for (const dep of adj.get(cur) ?? []) {
        inDeg.set(dep, (inDeg.get(dep) as number) - 1);
        if (inDeg.get(dep) === 0) queue.push(dep);
      }
    }
    order = queue;
    visited = v;
  }

  // `order` is a valid topological order for every visited node: for edge
  // dep -> dependent, dep appears before dependent. A single forward pass
  // over it — using each node's own already-resolved dependsOn ids —
  // computes blockedBy without any further graph traversal.
  const blockedBy = new Map<string, string[]>();
  for (const id of order) {
    const node = byId.get(id);
    if (!node) continue;
    const causes = new Set<string>();
    for (const depId of node.resolvedDependsOn) {
      const depNode = byId.get(depId);
      if (!depNode) continue;
      if (depNode.halted) causes.add(depId);
      const depCauses = blockedBy.get(depId);
      if (depCauses) {
        for (const c of depCauses) causes.add(c);
      }
    }
    if (causes.size > 0) blockedBy.set(id, Array.from(causes));
  }

  // #2830 review (defect 1): a node involved in a depends_on cycle (or
  // downstream of one) never reaches indegree 0, so it never appears in
  // `order` and the forward pass above never visits it — it would otherwise
  // end up absent from BOTH `blockedBy` and any cycle diagnostic, i.e.
  // reported as ordinary runnable. A node whose position in the topological
  // order is undecidable cannot be shown to be safe to run: silently
  // dropping it is the exact silent-disappearance failure #2830 exists to
  // prevent. Fail closed — give every such non-halted node an explicit,
  // non-empty `blockedBy` entry so no consumer (present or future) can
  // re-admit it as runnable merely by checking "absent from blockedBy".
  // (A node that is itself halted is not "blocked" — it IS the blocker —
  // so it is left out here exactly as the normal forward pass leaves it out.)
  if (order.length < nodes.length) {
    const orderSet = new Set(order);
    for (const n of nodes) {
      if (orderSet.has(n.id) || n.halted) continue;
      const causes = Array.from(new Set(n.resolvedDependsOn.filter((depId) => byId.has(depId)))).sort();
      blockedBy.set(n.id, causes.length > 0 ? causes : [n.id]);
    }
  }

  return { order, visited, blockedBy };
}

export = {
  computeHaltPropagation,
  isHaltedStatus,
  buildSummaryFileIndex,
  isSummaryFileHalted,
  // #3345: blocked-SUMMARY detection, shared by the count side (scanPhasePlans)
  // and the read side (phase-plan-index) so the two cannot diverge.
  isBlockedStatus,
  isSummaryFileBlocked,
  // #7520: completion-record classifier (readable and not `status: blocked`),
  // the one answer every completion reader goes through.
  classifySummaryFile,
  isSummaryFileCompleted,
};
