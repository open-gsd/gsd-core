"use strict";
/**
 * Roadmap Upgrade — Migration tool for converting legacy 'Phase N' phase IDs
 * to milestone-prefixed 'Phase M-NN', or legacy/M-NN IDs to bracket form.
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/roadmap-upgrade.cjs collapsed
 * to a TypeScript source of truth. Behaviour is preserved byte-for-behaviour
 * from the prior hand-written .cjs; only types are added.
 */
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
const shell_command_projection_cjs_1 = require("./shell-command-projection.cjs");
const phase_entry_grammar_cjs_1 = require("./phase-entry-grammar.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- config-file-read.cjs is an export= CommonJS module
const configFileReadMod = require("./config-file-read.cjs");
const { readConfigFileForWrite, printablePath, jsonErrorMessage, configShapeError, readFailureReason } = configFileReadMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const planningWorkspace = require("./planning-workspace.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const phaseIdMod = require("./phase-id.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const phaseLocatorMod = require("./phase-locator.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const planningScopeMod = require("./planning-scope.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const frontmatterMod = require("./frontmatter.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const roadmapParserMod = require("./roadmap-parser.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const phaseMod = require("./phase.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const coreUtilsMod = require("./core-utils.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const markdownSectionizerMod = require("./markdown-sectionizer.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const planScanMod = require("./plan-scan.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const stateMod = require("./state.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- phase-id-display.cjs is an export= CommonJS module (#4751)
const phaseIdDisplayMod = require("./phase-id-display.cjs");
const planning_document_cjs_1 = require("./planning-document.cjs");
const text_lines_cjs_1 = require("./text-lines.cjs");
const project_context_cjs_1 = require("./project-context.cjs");
const { planningDir } = planningWorkspace;
const { renderBracketPhaseDisplay } = phaseIdDisplayMod;
const { listAllPhaseDirs } = phaseLocatorMod;
const { SCOPE } = planningScopeMod;
// #4698 Blocker 1 (round 2): reuse the shared frontmatter reader/writer
// (src/frontmatter.cts) rather than a bespoke YAML touch — `spliceFrontmatter`
// already solves "change exactly one key, preserve every other key's raw text
// byte-for-byte", which is exactly the contract a `depends_on` rewrite needs.
const { extractFrontmatter, spliceFrontmatter, isFrontmatterWriteRefusal } = frontmatterMod;
/**
 * The migration's fail-closed error for a phase artifact whose frontmatter the shared
 * writer refuses to rewrite: it names the artifact's full path and, for a write refusal,
 * the refusal code (also set as `code` on the error) — so the user can find the file and
 * see why (found while implementing #5105).
 */
function frontmatterRewriteError(what, filePath, sourceToken, targetToken, err) {
    const code = isFrontmatterWriteRefusal(err) ? err.code : undefined;
    const rewriteErr = new Error(`Cannot rewrite ${what} in ${JSON.stringify(filePath)} for phase token change `
        + `${JSON.stringify(sourceToken)} -> ${JSON.stringify(targetToken)}`
        + `${code ? ` [${code}]` : ''}: ${err.message}`);
    if (code)
        rewriteErr.code = code;
    return rewriteErr;
}
const { milestoneSections, isPhaseHeadingText } = roadmapParserMod;
const { normalizeDependencyToken } = phaseMod;
// #4144 round 5 Blocker 3: the single owner of the canonical short-alias
// derivation the real resolver's own canonicalToId map is built from
// (src/phase.cts) — reused here rather than re-derived.
const { extractCanonicalPlanId } = coreUtilsMod;
// #4144 round 5 Blocker 4: the readers' own fence-scanning engine
// (tokenizeHeadings is built on this same seam) — reused here instead of a
// third independent fence parser.
const { scanFencedBlocks, updateBullet, updateHeading } = markdownSectionizerMod;
// ADR-5057 §6 (Phase 13, #5217): every mutation of a planning artifact goes
// through its seam — headings/bullets through the sectionizer, PROJECT.md
// prose through PlanningDoc, STATE.md through its own write seam.
const { readModifyWriteStateMd, withStateLock } = stateMod;
// #4144 round 5 follow-up (lint-plan-count-drift): the plan-scan owner's own
// root-plan-file predicate (src/plan-scan.cts) — reused in
// computeDependsOnRewrites instead of a private `/-PLAN\.md$/i` filename
// re-derivation of the same membership test.
const { isRootPlanFile } = planScanMod;
const { BRACKET_ID_SRC, BRACKET_PROJECT_CODE_SRC, isBracketPhaseTokenRepresentable, isSentinelPhaseId, normalizePhaseName, OPTIONAL_PHASE_TAG_SOURCE, PHASE_HEADING_BASELINE, phaseHeadingPrefixSrcFor, PHASE_NUMBER_TOKEN_SOURCE, phaseArtifactTokenSpan, stripProjectCodePrefix, toDir, } = phaseIdMod;
// ─── Regex helpers ────────────────────────────────────────────────────────────
// Matches legacy phase headings: ### Phase N: Name  (also decimal: Phase 2.1:)
// Captures: (hashes)(spaces)(phase-number)(rest-of-line)
const LEGACY_PHASE_HEADING_RE = new RegExp(`^(#{2,4})\\s*(?:\\[[^\\]]{1,200}\\]\\s*)?Phase\\s+(${PHASE_NUMBER_TOKEN_SOURCE})\\s*:(.*)`, 'i');
// Matches already-migrated phase headings: ### Phase M-NN: Name
const MIGRATED_PHASE_HEADING_RE = /^#{2,4}\s*(?:\[[^\]]{1,200}\]\s*)?Phase\s+\d+-\d{2}\s*:/i;
// Matches milestone section headings: ## v1.0, ## Roadmap v2.0, ## ✅ v1.0, ## [GSD] v1.0, etc.
// The optional bracket-token prefix (e.g., [GSD]) must be tested before the emoji group.
const MILESTONE_HEADING_RE = /^##\s+(?:\[[^\]]{1,200}\]\s+|Roadmap\s+|[✅🚧]\s*)?v(\d+)\.(\d+)(?:\s|:)/iu;
// Bracket headings are terminal migration targets. Both the bracket identity
// and the following phase token come from the phase-id owner (#2128).
// #4698 Blocker 3 (round 2): widened with (uncaptured) OPTIONAL_PHASE_TAG_SOURCE
// so an ALREADY-migrated bracket heading that carries a tag
// (`### [GSD.02] 05 (Cluster B): Name`) is still recognized as migrated —
// this constant is exclusively bracket-owned (no shared consumer whose group
// indices this would disturb), so it is safe to widen in place.
const BRACKET_PHASE_HEADING_RE = new RegExp(`^#{2,4}\\s*\\[${BRACKET_ID_SRC}\\][ \\t]*(?:Phase\\s+)?${PHASE_NUMBER_TOKEN_SOURCE}${OPTIONAL_PHASE_TAG_SOURCE}\\s*:`, 'i');
// phase-id-owner: ADR-612 PR-3 exclusively owns the deprecated M-NN source grammar during the migration window.
// M-NN has exactly one consumer (parseBracketSourcePhases, via
// MNN_PHASE_HEADING_BRACKET_RE below) — the historical milestone-prefixed
// target never recognizes M-NN input at all — so only the shared token
// source lives here; the heading regex itself is bracket-path-owned.
const MNN_SOURCE_TOKEN_SOURCE = '\\d+-\\d+(?:-\\d+)?';
const PROJECT_CODE_RE = new RegExp(`^${BRACKET_PROJECT_CODE_SRC}$`);
// #4698 Blocker 3 (round 2): bracket-source-parsing-OWNED copies of the
// legacy/M-NN heading grammars above, widened with a CAPTURED
// `OPTIONAL_PHASE_TAG_SOURCE` so a heading the runtime already supports —
// `### Phase 2 (Cluster B): Beta`, the optional parenthetical tag between the
// phase number and the colon (src/phase-id.cts, #1729) — is recognized here
// too, instead of failing every grammar and vanishing from the plan silently
// (the exact reported defect). `src/roadmap.cts`'s real bracket readers
// compose the phaseHeadingPrefixSrcFor selector's result with
// PHASE_NUMBER_TOKEN_SOURCE + OPTIONAL_PHASE_TAG_SOURCE + ':' for BOTH the
// bracket and label-only intros (e.g. `src/roadmap.cts:184`) — so the
// bracket heading grammar DOES have a tag slot, in this exact position, and
// this migrator must emit into it rather than drop the tag or refuse it.
// (Named here only for the reader tracing the claim, never called: this file
// does not consume that convention-gated selector, so scripts/lint-phase-id-
// drift.cjs's closed selector-consumer census must not, and does not, count
// it as one — see tests/adr-612-bracket-heading-selection.test.cjs.)
//
// LEGACY_PHASE_HEADING_BRACKET_RE is a SEPARATE constant from
// LEGACY_PHASE_HEADING_RE (used by the historical milestone-prefixed
// target's OWN parseRoadmapPhases and its own separate heading-rewrite regex
// in computeMigrationPlan, both with an established, untouched group-index
// contract) rather than widening that shared regex in place: widening
// recognition there alone would newly COUNT a tagged heading that target's
// own rewrite regex still cannot rewrite (a different, unfixed regex),
// trading a silent skip for a silent half-migration. M-NN needs no such
// pairing — it has exactly one consumer (this bracket-only source parser),
// per MNN_SOURCE_TOKEN_SOURCE's own comment above.
// #4144 round 6 (W-CRLF): the trailing capture is `(.*\r?)`, not `(.*)`. JS
// `.` never matches `\r` (it is its own LineTerminator, ECMA-262), so a CRLF
// roadmap's `\r` sat just past the `(.*)` group's end — present in the LINE
// but absent from `headingTail`, which the heading rebuild below is built
// from. Since the roadmap rewrite (`rewriteRoadmapLines`) replaces a touched line's FULL text with
// the rebuilt one, every converted heading silently lost its `\r` while
// every untouched line (and every checklist bullet, whose rewrite instead
// slices the line's own remainder rather than reassembling captured groups)
// kept it — a mixed-EOL file despite this function's own "preserve every
// terminator" contract. The explicit `\r?` re-admits it into the SAME group
// `headingTail` is read from, so the rebuilt line carries it forward.
const LEGACY_PHASE_HEADING_BRACKET_RE = new RegExp(`^(#{2,4})\\s*(?:\\[[^\\]]{1,200}\\]\\s*)?Phase\\s+(${PHASE_NUMBER_TOKEN_SOURCE})(${OPTIONAL_PHASE_TAG_SOURCE})\\s*:(.*\\r?)`, 'i');
const MNN_PHASE_HEADING_BRACKET_RE = new RegExp(`^(#{2,4})\\s*(?:\\[[^\\]]{1,200}\\]\\s*)?Phase\\s+(${MNN_SOURCE_TOKEN_SOURCE})(${OPTIONAL_PHASE_TAG_SOURCE})\\s*:(.*\\r?)`, 'i');
// #4698 Blocker 3 (round 2), part (b): a line that STARTS like a phase
// heading, or like a bracket-shaped heading, but is parsed by NONE of the
// three recognized grammars above must never be silently skipped — that is
// exactly how a tagged/malformed heading went unmigrated while the roadmap
// still got stamped with the target convention (the reported defect's root
// cause: partial conversion read as "done"). `computeBracketPlan` refuses
// before any write when either check below matches a line that none of
// BRACKET_PHASE_HEADING_RE / MNN_PHASE_HEADING_BRACKET_RE /
// LEGACY_PHASE_HEADING_BRACKET_RE accepted.
//
// #4144 round 5 Blocker 1 (regression from round 3): the "phase-like" half
// of that refusal used to be a bare `/^#{2,4}\s*Phase\b/i` — anything
// starting with the word "Phase" — which also caught
// gsd-core/templates/roadmap.md's own shipped `## Phase Details` section
// heading (no phase number, no colon) and aborted migration of every
// roadmap built from that template. The refusal may only fire for a heading
// the READERS' OWN phase-heading grammar (roadmap-parser.cts's
// hasPhaseEntries, exported as `isPhaseHeadingText`) would itself treat as a
// phase heading — reusing that single owner rather than a second, looser
// grammar here. `isPhaseLikeHeadingLine` strips the `#{2,4}` markers a raw
// source line still carries (tokenizeHeadings' own `h.text` already has
// them stripped; a source line handed to this scanner does not) before
// testing.
const HEADING_HASH_PREFIX_RE = /^#{2,4}[ \t]*/;
const isPhaseLikeHeadingLine = (line) => {
    const match = HEADING_HASH_PREFIX_RE.exec(line);
    if (!match)
        return false;
    return isPhaseHeadingText(line.slice(match[0].length));
};
const BRACKET_HEADING_LIKE_RE = /^#{2,4}\s*\[[^\]]{1,200}\]/;
// ─── Pure computation helpers ─────────────────────────────────────────────────
/**
 * Parse the ROADMAP.md content and build a list of phase entries with their
 * enclosing milestone major version.
 *
 * Returns an array of:
 *   { lineIndex, headingLine, milestoneInt, legacyPhaseNum, phaseName }
 */
function parseRoadmapPhases(lines) {
    const results = [];
    let currentMilestoneInt = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const milestoneMatch = line.match(MILESTONE_HEADING_RE);
        if (milestoneMatch) {
            currentMilestoneInt = parseInt(milestoneMatch[1], 10);
            continue;
        }
        if (MIGRATED_PHASE_HEADING_RE.test(line)) {
            // Already-migrated heading found — caller will detect this
            results.push({ lineIndex: i, headingLine: line, alreadyMigrated: true });
            continue;
        }
        const phaseMatch = line.match(LEGACY_PHASE_HEADING_RE);
        if (phaseMatch) {
            results.push({
                lineIndex: i,
                headingLine: line,
                milestoneInt: currentMilestoneInt,
                legacyPhaseNum: phaseMatch[2],
                phaseName: phaseMatch[3].trim(),
                hashes: phaseMatch[1],
                alreadyMigrated: false,
            });
        }
    }
    return results;
}
/**
 * Assign sub-indices within each milestone, building a per-entry mapping.
 *
 * Input: array from parseRoadmapPhases (non-migrated entries only).
 * Returns: Map<lineIndex, { newId, milestoneInt, subIndex }>
 *
 * Keyed by `lineIndex` (the unique position of the heading line in ROADMAP.md)
 * so that identical legacy phase numbers in different milestones (e.g., two
 * `Phase 1` headings in v1.0 and v2.0) each get their own correct M-NN ID
 * instead of the later milestone's mapping overwriting the earlier one.
 *
 * Sub-indices are 1-based and sequential within each milestone.
 */
function assignSubIndices(phaseEntries) {
    const milestoneCounters = new Map(); // milestoneInt → counter
    const mapping = new Map(); // lineIndex → { newId, milestoneInt, subIndex }
    for (const entry of phaseEntries) {
        if (entry.alreadyMigrated)
            continue;
        const m = entry.milestoneInt;
        if (m === null || m === undefined)
            continue;
        const counter = (milestoneCounters.get(m) || 0) + 1;
        milestoneCounters.set(m, counter);
        const subIndex = String(counter).padStart(2, '0');
        const newId = `${m}-${subIndex}`;
        mapping.set(entry.lineIndex, { newId, milestoneInt: m, subIndex: counter, legacyPhaseNum: entry.legacyPhaseNum });
    }
    return mapping;
}
/**
 * Read a phase directory name and return its numeric token (stripping project_code prefix).
 * e.g. "GSD-01-setup" → "01", "01-setup" → "01", "02-implement" → "02", "02.1-hotfix" → "02.1"
 */
function extractPhaseNumFromDir(dirName) {
    // Strip optional project_code prefix: "GSD-01-setup" → "01-setup"
    const stripped = stripProjectCodePrefix(dirName);
    // Matches: digits + optional letter + optional decimal suffix, followed by '-' or end.
    // e.g. "02.1-hotfix" → "02.1", "01-setup" → "01"
    const m = stripped.match(new RegExp(`^(${PHASE_NUMBER_TOKEN_SOURCE})(?:-|$)`, 'i'));
    return m ? m[1] : null;
}
/**
 * Build the new directory name from old name and new phase ID.
 * old: "01-setup"         newId: "1-02"  projectCode: "GSD"  → "GSD-01-02-setup"
 * old: "01-setup"         newId: "1-02"  projectCode: null   → "01-02-setup"
 * old: "GSD-01-setup"     newId: "1-02"  projectCode: "GSD"  → "GSD-01-02-setup"
 */
function buildNewDirName(oldDirName, newId, projectCode) {
    // Strip existing project_code prefix
    const stripped = stripProjectCodePrefix(oldDirName);
    // Extract slug: everything after "NN-" (the old phase num, including decimal like 02.1)
    const slugMatch = stripped.match(new RegExp(`^${PHASE_NUMBER_TOKEN_SOURCE}-(.*)`, 'i'));
    const slug = slugMatch ? slugMatch[1] : stripped;
    // Build M-NN prefix (zero-pad both parts)
    const [milestoneStr, subStr] = newId.split('-');
    const milestoneInt = parseInt(milestoneStr, 10);
    const paddedMilestone = String(milestoneInt).padStart(2, '0');
    const newBase = slug ? `${paddedMilestone}-${subStr}-${slug}` : `${paddedMilestone}-${subStr}`;
    return projectCode ? `${projectCode}-${newBase}` : newBase;
}
const pad2 = (value) => String(value).padStart(2, '0');
/**
 * #4144 round 6 B2/B3: the section-keyed maps below (`sectionLegacyMap`) key
 * on a `milestoneSections` range's own `start` offset, which is always >= 0
 * for a real section. This sentinel covers legacy entries with NO attributed
 * section at all (single-section / STATE.md-fallback repositories), where
 * there is only one bucket to begin with.
 */
const GLOBAL_SECTION_KEY = -1;
/**
 * #4144 round 5 Blocker 4 (Warn): the line indices `parseBracketSourcePhases`
 * must never classify as a heading of any kind because a fenced code block
 * covers them — mirrors the READERS' own fence-awareness (tokenizeHeadings,
 * markdown-sectionizer.cts, used at roadmap-parser.cts:689) via the SAME
 * `scanFencedBlocks` engine, rather than a third fence parser. Both fence
 * delimiter lines themselves are included (harmless: neither is a phase
 * heading), and an unterminated trailing fence covers to the end of the
 * document, matching `scanFencedBlocks`' own EOF-still-open semantics.
 */
function fencedLineIndices(lines) {
    const fenced = new Set();
    for (const block of scanFencedBlocks(lines)) {
        const end = block.closeLineIdx === -1 ? lines.length - 1 : block.closeLineIdx;
        for (let i = block.openLineIdx; i <= end; i++)
            fenced.add(i);
    }
    return fenced;
}
function parseBracketSourcePhases(lines) {
    const results = [];
    // #4698 Blocker 3 (round 2), part (b): every phase-like/bracket-like line
    // this loop could not place into any of the three recognized grammars.
    const unparsed = [];
    let currentMilestoneInt = null;
    const fenced = fencedLineIndices(lines);
    for (let i = 0; i < lines.length; i++) {
        if (fenced.has(i))
            continue;
        const line = lines[i];
        const milestoneMatch = line.match(MILESTONE_HEADING_RE);
        if (milestoneMatch) {
            currentMilestoneInt = parseInt(milestoneMatch[1], 10);
            continue;
        }
        if (BRACKET_PHASE_HEADING_RE.test(line)) {
            results.push({ lineIndex: i, alreadyMigrated: true });
            continue;
        }
        // M-NN must be tested before legacy. It is a convertible source under
        // bracket, not the terminal convention it is for the legacy migrator.
        const mnnMatch = line.match(MNN_PHASE_HEADING_BRACKET_RE);
        if (mnnMatch) {
            const segments = mnnMatch[2].split('-');
            results.push({
                lineIndex: i,
                alreadyMigrated: false,
                source: 'mnn',
                milestoneInt: parseInt(segments[0], 10),
                sourceToken: mnnMatch[2],
                headingTag: mnnMatch[3] ?? '',
                headingTail: mnnMatch[4],
                hashes: mnnMatch[1],
            });
            continue;
        }
        const legacyMatch = line.match(LEGACY_PHASE_HEADING_BRACKET_RE);
        if (legacyMatch) {
            results.push({
                lineIndex: i,
                alreadyMigrated: false,
                source: 'legacy',
                milestoneInt: currentMilestoneInt,
                sourceToken: legacyMatch[2],
                headingTag: legacyMatch[3] ?? '',
                headingTail: legacyMatch[4],
                hashes: legacyMatch[1],
            });
            continue;
        }
        if (isPhaseLikeHeadingLine(line) || BRACKET_HEADING_LIKE_RE.test(line)) {
            unparsed.push(line);
        }
    }
    return { entries: results, unparsed };
}
/**
 * Resolve bracket target tokens. M-NN sources preserve their integer
 * identity while moving the milestone into the bracket: `2-01` → `01`;
 * `2-04-01` → `04.01`. Legacy phases receive a deterministic per-milestone
 * counter — but #4144 round 5 Blocker 2: a preserved M-NN token is NEVER
 * reassignable, so it must RESERVE its own leading integer segment against
 * that same milestone's legacy counter before any legacy phase is numbered,
 * or the two axes can silently collide (`2-01` preserved as `01` and a
 * later legacy `Phase 3` also counter-assigned `01`, under the same
 * milestone). `lines` is the raw ROADMAP.md source, used only to name each
 * colliding heading verbatim in the refusal below — never to re-derive
 * identity.
 *
 * Two passes, in `entries`' own document order (never re-sorted):
 *   1. Every preserved M-NN entry gets its own deterministic token AND
 *      reserves that token's leading integer segment for its milestone.
 *   2. Every legacy entry gets the next per-milestone counter value pass 1
 *      did not reserve.
 * A generic post-pass then refuses, before any write, if two entries under
 * the same milestone still resolved to the same final token — covering both
 * "two preserved M-NN spellings of the same integer" (`2-01` and `2-1`, both
 * `01`) and any other collision pass 1/2 failed to keep disjoint.
 */
function assignBracketTokens(entries, lines) {
    const mappings = new Map();
    // Pass 1: preserved M-NN tokens.
    const reservedByMilestone = new Map();
    for (const entry of entries) {
        if (entry.alreadyMigrated || entry.source !== 'mnn')
            continue;
        if (entry.milestoneInt === null || entry.milestoneInt === undefined)
            continue;
        const segments = entry.sourceToken.split('-');
        const token = segments.slice(1).map((segment) => pad2(parseInt(segment, 10))).join('.');
        const leadingReserved = parseInt(segments[1], 10);
        if (!reservedByMilestone.has(entry.milestoneInt)) {
            reservedByMilestone.set(entry.milestoneInt, new Set());
        }
        reservedByMilestone.get(entry.milestoneInt).add(leadingReserved);
        mappings.set(entry.lineIndex, {
            lineIndex: entry.lineIndex,
            milestoneInt: entry.milestoneInt,
            token,
            source: 'mnn',
            sourceToken: entry.sourceToken,
            phaseName: (entry.headingTail ?? '').trim(),
        });
    }
    // Pass 2: legacy phases, walking the next per-milestone counter value that
    // pass 1 did not reserve.
    const nextCandidateByMilestone = new Map();
    for (const entry of entries) {
        if (entry.alreadyMigrated || entry.source !== 'legacy')
            continue;
        if (entry.milestoneInt === null || entry.milestoneInt === undefined)
            continue;
        const reserved = reservedByMilestone.get(entry.milestoneInt) ?? new Set();
        let candidate = nextCandidateByMilestone.get(entry.milestoneInt) ?? 1;
        while (reserved.has(candidate))
            candidate++;
        nextCandidateByMilestone.set(entry.milestoneInt, candidate + 1);
        mappings.set(entry.lineIndex, {
            lineIndex: entry.lineIndex,
            milestoneInt: entry.milestoneInt,
            token: pad2(candidate),
            source: 'legacy',
            sourceToken: entry.sourceToken,
            phaseName: (entry.headingTail ?? '').trim(),
        });
    }
    const byMilestoneToken = new Map();
    for (const mapping of mappings.values()) {
        const key = `${mapping.milestoneInt}::${mapping.token}`;
        if (!byMilestoneToken.has(key))
            byMilestoneToken.set(key, []);
        byMilestoneToken.get(key).push(mapping);
    }
    const colliding = [...byMilestoneToken.values()]
        .filter((group) => group.length > 1)
        .flat()
        .sort((a, b) => a.lineIndex - b.lineIndex);
    if (colliding.length > 0) {
        throw new Error('Cannot safely migrate ROADMAP.md to the bracket convention: two phase headings under the same '
            + 'milestone would resolve to the same bracket token. Refusing rather than colliding distinct phase '
            + 'identities:\n'
            + colliding.map((mapping) => `  ${lines[mapping.lineIndex]}`).join('\n'));
    }
    return mappings;
}
/**
 * #4144 round 6 B1: a legacy phase token (raw, as spelled in a `### Phase N:`
 * heading) that the readers' own sentinel classifier (`isSentinelPhaseId`,
 * legacy/bare-leading-int branch — the SAME rule `listAllPhaseDirs` and every
 * phase count already exclude `999.x`/`0.x` sentinels through) treats as a
 * sentinel. Returns the sentinel's own bracket MILESTONE integer (0 or 999)
 * so the caller can attribute the phase to that milestone directly, bypassing
 * whatever `## vN.M` section happens to enclose the heading on disk — under
 * bracket, a sentinel's identity IS the sentinel milestone (`[CODE.999]` /
 * `[CODE.00]`), never the real milestone section it was filed under.
 */
function legacySentinelMilestone(sourceToken) {
    if (!isSentinelPhaseId(sourceToken))
        return null;
    const match = stripProjectCodePrefix(sourceToken).match(/^0*(\d+)/);
    return match ? parseInt(match[1], 10) : null;
}
function asciiInteger(segment) {
    if (segment.length === 0)
        return null;
    for (const character of segment) {
        if (character < '0' || character > '9')
            return null;
    }
    return parseInt(segment, 10);
}
function legacyLookupKey(token) {
    return String(normalizePhaseName(token)).toLowerCase();
}
/**
 * Return the old directory's slug when it belongs to a mapping, otherwise
 * null. M-NN matching consumes exactly the expected number of numeric fields,
 * so a digit-leading slug remains a slug instead of becoming another identity
 * segment (the ambiguity the bracket convention removes).
 *
 * `matchedToken` is the identity segment(s) exactly AS SPELLED on disk (e.g.
 * "02-04" or "02.1"), distinct from `mapping.sourceToken` (the ROADMAP
 * heading's own spelling, which can differ in zero-padding). #4698 Blocker 3
 * needs this exact on-disk spelling to locate and rename the phase's
 * artifact files, whose filenames are written to match the DIRECTORY, not
 * the heading.
 */
function matchBracketSourceDir(dirName, mapping) {
    const stripped = stripProjectCodePrefix(dirName);
    if (mapping.source === 'mnn') {
        const expected = mapping.sourceToken.split('-').map((segment) => parseInt(segment, 10));
        const parts = stripped.split('-');
        if (parts.length < expected.length)
            return null;
        for (let i = 0; i < expected.length; i++) {
            const actual = asciiInteger(parts[i]);
            if (actual === null || actual !== expected[i])
                return null;
        }
        return {
            slug: parts.slice(expected.length).join('-'),
            matchedToken: parts.slice(0, expected.length).join('-'),
        };
    }
    const legacyDirMatch = stripped.match(new RegExp(`^(${PHASE_NUMBER_TOKEN_SOURCE})(?:-(.*))?$`, 'i'));
    if (!legacyDirMatch)
        return null;
    if (legacyLookupKey(legacyDirMatch[1]) !== legacyLookupKey(mapping.sourceToken))
        return null;
    return { slug: legacyDirMatch[2] ?? '', matchedToken: legacyDirMatch[1] };
}
/**
 * #4698 Blocker 3: a directory rename changes the phase's on-disk token, but
 * the phase-qualified artifact FILENAMES inside it (`03-VERIFICATION.md`,
 * `03-01-PLAN.md`, `03-CONTEXT.md`, `03-RESEARCH.md`, ...) keep spelling the
 * OLD token unless renamed too. `isPhaseArtifact`'s bracket branch
 * (src/phase-id.cts) compares the new bracket directory's own qualified/bare
 * token against each candidate filename and excludes anything that
 * disagrees — so a stale-prefixed artifact silently drops out of
 * bracket-convention reads (verification, plan/summary scans) the moment its
 * directory is renamed. Fix: ask `phaseArtifactTokenSpan`, the reader-owned
 * membership seam, for the exact token span of every ROOT-LEVEL file (never
 * anything inside a nested `plans/` subdirectory — see the docblock note
 * below), then replace exactly that span with the new bracket artifact token
 * while keeping the rest of the filename unchanged.
 *
 * NESTED `plans/` ARTIFACTS ARE OUT OF SCOPE: the #3139 nested layout writes
 * `plans/PLAN-<n>.md` / `plans/SUMMARY-<n>.md` with NO phase-token prefix at
 * all (phase.cts: "pairs a nested `plans/PLAN-01.md`... layout-agnostic" —
 * the phase identity comes from the CONTAINING directory alone). There is
 * nothing to rename there, so this function only ever reads the phase
 * directory's own root entries (`fs.readdirSync` is not recursive), which
 * naturally excludes the `plans/` subdirectory itself (a directory, not a
 * file) without any extra filtering.
 *
 * Collisions are refused HERE, before `computeBracketPlan` returns — the
 * same "refuse before any write" contract every other hard-refusal in this
 * file already follows, so a colliding fixture is caught on dry-run too, not
 * just on apply.
 */
function computeArtifactRenames(dirName, oldDirPath, sourceToken, targetToken) {
    if (!sourceToken || sourceToken === targetToken)
        return [];
    let entries;
    try {
        entries = node_fs_1.default.readdirSync(oldDirPath, { withFileTypes: true });
    }
    catch {
        return [];
    }
    const fileNames = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
    const renames = [];
    for (const fileName of fileNames) {
        const tokenSpan = phaseArtifactTokenSpan(fileName, dirName);
        if (tokenSpan === null)
            continue;
        const newName = fileName.slice(0, tokenSpan.start) + targetToken + fileName.slice(tokenSpan.end);
        if (newName === fileName)
            continue;
        renames.push({ oldName: fileName, newName });
    }
    if (renames.length === 0)
        return renames;
    // Refuse before any write: a renamed target must not collide with a file
    // that already has that name and is not itself being renamed away.
    const renamedAway = new Set(renames.map((r) => r.oldName));
    const staticNames = new Set(fileNames.filter((f) => !renamedAway.has(f)));
    const producerByTarget = new Map();
    for (const rename of renames) {
        if (staticNames.has(rename.newName)) {
            throw new Error(`Cannot rename artifact ${JSON.stringify(rename.oldName)} to ${JSON.stringify(rename.newName)} `
                + `in phase directory ${JSON.stringify(dirName)}: a different file already has that name.`);
        }
        const producer = producerByTarget.get(rename.newName);
        if (producer) {
            throw new Error(`Cannot migrate phase artifacts in ${JSON.stringify(dirName)}: both ${JSON.stringify(producer)} `
                + `and ${JSON.stringify(rename.oldName)} would rename to ${JSON.stringify(rename.newName)}.`);
        }
        producerByTarget.set(rename.newName, rename.oldName);
    }
    return renames;
}
/**
 * #4698 Blocker 1 (round 2): a directory rename changes the phase's on-disk
 * token, and `computeArtifactRenames` (above) renames that directory's own
 * artifact FILENAMES to match — but a SIBLING plan file's `depends_on`
 * frontmatter that names one of those renamed files by its OLD
 * phase-qualified id (`depends_on: ["03-01"]`, naming `03-01-PLAN.md`) keeps
 * spelling the OLD token. The real dependency resolver
 * (`computeDependencyLevels`, src/phase.cts) resolves `depends_on` tokens
 * against `RawPlan.id`s derived from THIS SAME PHASE DIRECTORY's own
 * filenames only (`cmdPhasePlanIndex` scans one phase directory at a time) —
 * so once the sibling's filename changes, the stale token matches no plan id
 * in the directory at all, the edge is dropped as "unresolved" (#3427), and
 * the dependent plan fails readiness (`missingEvidence`) even after its
 * predecessor completes — reproducing the reported defect exactly.
 *
 * Fix: derive the old and new plan IDs from the exact artifact-renames plan,
 * then compare each `depends_on` value through `normalizeDependencyToken`,
 * the real resolver's exported case-folding seam. This means the migration
 * rewrites exactly those tokens the resolver considers equal to a renamed
 * plan ID. Bare in-phase short forms and tokens naming other plans remain
 * untouched.
 *
 * `depends_on` is the only frontmatter field THIS function rewrites. It is
 * the only field the real DEPENDENCY resolver reads for cross-plan identity:
 * `parsePlanDocument` (src/plan-document.cts) reads `phase`/`plan` as scalar
 * display fields, never assembling a `<phase>-<NN>` token from them, and a
 * `*-SUMMARY.md`'s own `requires:` block is prose (a human-readable "what
 * this phase needed" list) that `computeDependencyLevels` never parses —
 * rewriting either would touch bytes THAT resolver does not read. `phase:`
 * is a different story for a DIFFERENT reader: `history-digest`
 * (src/commands.cts, `cmdHistoryDigest`) keys phases and decisions by that
 * exact scalar, so a stale `phase:` left at the old token after a
 * renumbering migration files a phase's decisions under a different phase's
 * new identity. `computePhaseFrontmatterRewrites` below is the one that
 * corrects it, on the reader-owned `phaseArtifactTokenSpan` membership this
 * function's own `fileRenames` parameter is built from.
 *
 * NESTED `plans/` ARTIFACTS ARE OUT OF SCOPE, for the identical reason
 * `computeArtifactRenames` excludes them (see that function's docblock): a
 * plain, non-recursive `readdirSync` of the phase directory's root already
 * excludes `plans/`'s contents.
 */
function computeDependsOnRewrites(oldDirPath, sourceToken, targetToken, fileRenames) {
    if (!sourceToken || sourceToken === targetToken)
        return [];
    let entries;
    try {
        entries = node_fs_1.default.readdirSync(oldDirPath, { withFileTypes: true });
    }
    catch {
        return [];
    }
    const renameByOldName = new Map(fileRenames.map((r) => [r.oldName, r.newName]));
    const renamedPlanIdByToken = new Map();
    const registerDependencyAlias = (oldAlias, newAlias) => {
        const comparisonToken = normalizeDependencyToken(oldAlias);
        const existing = renamedPlanIdByToken.get(comparisonToken);
        if (existing !== undefined && existing !== newAlias) {
            throw new Error(`Cannot migrate depends_on references in ${JSON.stringify(node_path_1.default.basename(oldDirPath))}: `
                + `renamed plan IDs collide when compared by the dependency resolver.`);
        }
        renamedPlanIdByToken.set(comparisonToken, newAlias);
    };
    for (const rename of fileRenames) {
        // #4144 round 5 follow-up: the plan-scan owner's own root-plan-file test
        // (src/plan-scan.cts), not a private re-derivation of the `-PLAN.md`
        // filename filter — the owner also accepts bare `PLAN.md` and the
        // legacy delimited slug form (`3-PLAN-01-setup.md`), which the old
        // inline `/-PLAN\.md$/i` regex rejected outright, silently skipping any
        // depends_on alias registration for such a plan.
        if (!isRootPlanFile(rename.oldName) || !isRootPlanFile(rename.newName))
            continue;
        const oldPlanId = rename.oldName.replace(/-PLAN\.md$/i, '');
        const newPlanId = rename.newName.replace(/-PLAN\.md$/i, '');
        registerDependencyAlias(oldPlanId, newPlanId);
        // #4144 round 5 Blocker 3: the real resolver (computeDependencyLevels /
        // resolveDependencyId, src/phase.cts) also resolves a depends_on token
        // against extractCanonicalPlanId's shorter alias (core-utils.cts) — a
        // plan slugged as `03-01-setup-PLAN.md` is reachable as `03-01` as well
        // as its full id. Index that alias too, mapped to the SAME alias of the
        // renamed file — reusing extractCanonicalPlanId rather than re-deriving
        // it — or a depends_on naming a renamed plan by its canonical alias
        // (instead of its full slugged id) silently stops resolving after the
        // rename.
        registerDependencyAlias(extractCanonicalPlanId(rename.oldName), extractCanonicalPlanId(rename.newName));
    }
    const rewrites = [];
    for (const entry of entries) {
        if (!entry.isFile() || !isRootPlanFile(entry.name))
            continue;
        const filePath = node_path_1.default.join(oldDirPath, entry.name);
        let content;
        try {
            content = node_fs_1.default.readFileSync(filePath, 'utf8');
        }
        catch {
            continue;
        }
        let fm;
        try {
            fm = extractFrontmatter(content, filePath);
        }
        catch {
            continue;
        }
        // Mirrors parsePlanDocument's own depends_on normalization exactly
        // (src/plan-document.cts) — an array of strings, a single non-empty
        // string coerced to a one-element array, or nothing.
        const rawDeps = fm['depends_on'];
        const deps = Array.isArray(rawDeps)
            ? rawDeps.map(String)
            : typeof rawDeps === 'string' && rawDeps.trim() !== ''
                ? [rawDeps]
                : null;
        if (!deps || deps.length === 0)
            continue;
        let changed = false;
        const newDeps = deps.map((dep) => {
            const replacement = renamedPlanIdByToken.get(normalizeDependencyToken(dep));
            if (replacement === undefined)
                return dep;
            changed = true;
            return replacement;
        });
        if (!changed)
            continue;
        let newContent;
        try {
            newContent = spliceFrontmatter(content, { ...fm, depends_on: newDeps });
        }
        catch (err) {
            // A depends_on value the shared writer cannot faithfully re-serialize
            // must never be silently dropped — refuse before any write, the same
            // contract every other unrepresentable case in this file already
            // follows (e.g. computeArtifactRenames' collision refusal above).
            throw frontmatterRewriteError('depends_on', filePath, sourceToken, targetToken, err);
        }
        rewrites.push({
            oldName: entry.name,
            finalName: renameByOldName.get(entry.name) ?? entry.name,
            from: content,
            to: newContent,
        });
    }
    return rewrites;
}
/**
 * #4144 round 6 (W-phase): a renamed artifact's `phase:` frontmatter scalar
 * keeps spelling the OLD legacy/M-NN token, and `history-digest`
 * (src/commands.cts:547, `const phaseNum = fm['phase'] || dir.split('-')[0]`)
 * keys phases and decisions by that exact field — the field IS used as
 * identity by that reader, contrary to `computeDependsOnRewrites`' own
 * docblock claim above (corrected there). After a renumbering migration, a
 * phase's decisions were filed under whatever OTHER phase's new token
 * happened to collide with its own stale value.
 *
 * Scoped to phase-QUALIFIED artifacts (`phaseArtifactTokenSpan`, the same
 * reader-owned membership predicate `computeArtifactRenames` uses), not
 * every file in the directory — a `phase:` value matching `sourceToken` in
 * ANY spelling the readers accept (`03`, `3`, `02.1` — compared through
 * `legacyLookupKey`, the same equivalence `matchBracketSourceDir` already
 * uses) is rewritten to the phase's own new bracket token, via the same
 * `extractFrontmatter`/`spliceFrontmatter` pair every other frontmatter
 * rewrite in this file uses.
 *
 * `dependsOnRewrites` (already computed for this same directory) is reused
 * rather than re-read: a file needing BOTH a depends_on rewrite and a phase
 * rewrite gets its existing entry's `.to` spliced again in place — one
 * combined write — instead of two independent passes racing to overwrite
 * each other's change at apply time. A file needing only the phase rewrite
 * gets a new entry appended. Returns the merged array in the exact shape
 * `PhaseRename.dependsOnRewrites` already carries, so `applyMigration`'s
 * existing apply/rollback loop needs no changes to consume it.
 */
function computePhaseFrontmatterRewrites(oldDirPath, dirName, sourceToken, targetToken, fileRenames, dependsOnRewrites) {
    if (!sourceToken || sourceToken === targetToken)
        return dependsOnRewrites;
    let entries;
    try {
        entries = node_fs_1.default.readdirSync(oldDirPath, { withFileTypes: true });
    }
    catch {
        return dependsOnRewrites;
    }
    const renameByOldName = new Map(fileRenames.map((r) => [r.oldName, r.newName]));
    const byOldName = new Map(dependsOnRewrites.map((r) => [r.oldName, r]));
    const sourceKey = legacyLookupKey(sourceToken);
    const result = [...dependsOnRewrites];
    for (const entry of entries) {
        if (!entry.isFile())
            continue;
        if (phaseArtifactTokenSpan(entry.name, dirName) === null)
            continue;
        const existing = byOldName.get(entry.name);
        const filePath = node_path_1.default.join(oldDirPath, entry.name);
        let originalContent;
        let baseContent;
        if (existing) {
            originalContent = existing.from;
            baseContent = existing.to;
        }
        else {
            try {
                originalContent = node_fs_1.default.readFileSync(filePath, 'utf8');
            }
            catch {
                continue;
            }
            baseContent = originalContent;
        }
        let fm;
        try {
            fm = extractFrontmatter(originalContent, filePath);
        }
        catch {
            continue;
        }
        const rawPhase = fm['phase'];
        if (typeof rawPhase !== 'string' && typeof rawPhase !== 'number')
            continue;
        if (legacyLookupKey(String(rawPhase)) !== sourceKey)
            continue;
        let baseFm;
        try {
            baseFm = extractFrontmatter(baseContent, filePath);
        }
        catch {
            continue;
        }
        let newContent;
        try {
            newContent = spliceFrontmatter(baseContent, { ...baseFm, phase: targetToken });
        }
        catch (err) {
            // Same refuse-before-any-write contract every other unrepresentable
            // frontmatter rewrite in this file already follows.
            throw frontmatterRewriteError('phase frontmatter', filePath, sourceToken, targetToken, err);
        }
        const finalName = renameByOldName.get(entry.name) ?? entry.name;
        if (existing) {
            existing.to = newContent;
        }
        else {
            const rewrite = { oldName: entry.name, finalName, from: originalContent, to: newContent };
            result.push(rewrite);
            byOldName.set(entry.name, rewrite);
        }
    }
    return result;
}
/**
 * #4698 Blocker 2: how many integer identity segments THIS mapping requires
 * a directory to match. An M-NN mapping with more segments (`2-04-01`, a
 * child) is strictly more specific than one with fewer (`2-04`, its parent)
 * — the parent's own match is a textual PREFIX of the child's, so a
 * directory satisfying both must resolve to the more specific (longer)
 * identity, never whichever candidate the resolution loop reaches first.
 * A legacy token is always matched exactly (see `matchBracketSourceDir`'s
 * legacy branch: equality against ONE specific normalized token, never a
 * prefix of another legacy token), so it has no competing specificity of its
 * own to rank — treated as a single segment.
 */
function bracketMappingSpecificity(mapping) {
    return mapping.source === 'mnn' ? mapping.sourceToken.split('-').length : 1;
}
function buildBracketDirName(projectCode, mapping, slug, sourceDir) {
    const milestone = pad2(mapping.milestoneInt);
    const [phase, subphase] = mapping.token.split('.');
    if (!slug)
        return `${projectCode}.${milestone}-${mapping.token}`;
    try {
        return toDir({
            project: projectCode,
            milestone,
            phase,
            ...(subphase ? { subphase } : {}),
        }, slug);
    }
    catch (err) {
        throw new Error(`Cannot build bracket directory for phase ${JSON.stringify(mapping.sourceToken)} `
            + `from source directory ${JSON.stringify(sourceDir)}: ${err.message}`);
    }
}
// ─── Bracket cross-reference labels in STATE.md / PROJECT.md (#4751) ──────────
const CROSS_REF_FILES = ['STATE.md', 'PROJECT.md'];
// `Phase <token>:` with the token spelled as an M-NN or a legacy phase number (both from their grammar owners). Only the
// capitalized word is a label; the case-insensitive flag exists for a lowercase token suffix, checked by the caller.
const CROSS_REF_LABEL_RE = new RegExp(`(?<![A-Za-z0-9_])Phase[ \\t]+(${MNN_SOURCE_TOKEN_SOURCE}|${PHASE_NUMBER_TOKEN_SOURCE}):`, 'gi');
/**
 * Read one cross-reference file without ever blocking on it: only a regular file is read, so a FIFO or device
 * named STATE.md cannot hang the planner. Absent (no such file) is not a failure; anything else unreadable is.
 */
function readCrossRefDocument(filePath) {
    try {
        if (!node_fs_1.default.statSync(filePath).isFile())
            return { state: 'unreadable' };
        return { state: 'ok', content: node_fs_1.default.readFileSync(filePath, 'utf8') };
    }
    catch (err) {
        return err.code === 'ENOENT' ? { state: 'absent' } : { state: 'unreadable' };
    }
}
/**
 * The identity a source token answers to, for a mapping's heading token and a label's prose token alike so the two
 * cannot drift: a hyphenated token is M-NN (compared by integer segments), anything else is a legacy number.
 */
function crossRefKey(token) {
    return token.includes('-')
        ? `mnn:${token.split('-').map((segment) => parseInt(segment, 10)).join('-')}`
        : `legacy:${legacyLookupKey(token)}`;
}
/**
 * #4751: the `Phase N:` labels in STATE.md and PROJECT.md that the bracket migration rewrites, each rendered through the
 * canonical display (`[CODE.MM] NN:`, the shape the migrated ROADMAP heading has). A label is resolved through the
 * planner's own mapping, never through a guessed milestone: a label whose number is carried by more than one phase
 * (restarted numbering across milestones) is reported in `crossRefSkipped` and left byte-intact; a label no roadmap
 * phase answers to is left alone. Only the exact `Phase <token>:` spelling is a label, matching the milestone-prefixed path.
 */
function computeBracketCrossRefs(pDir, projectCode, mappings) {
    const crossRefEdits = [];
    const crossRefSkipped = [];
    const byKey = new Map();
    for (const mapping of mappings) {
        const key = crossRefKey(mapping.sourceToken);
        byKey.set(key, [...(byKey.get(key) ?? []), mapping]);
    }
    for (const file of CROSS_REF_FILES) {
        const doc = readCrossRefDocument(node_path_1.default.join(pDir, file));
        if (doc.state === 'absent')
            continue;
        // A file the apply could not rewrite is reported now: `applyMigration` runs the same parse and would otherwise
        // throw and roll everything back after a dry-run that looked clean.
        if (doc.state === 'unreadable' || !(0, planning_document_cjs_1.parsePlanningDoc)(doc.content, file).ok) {
            crossRefSkipped.push({ file, reason: 'file-unreadable' });
            continue;
        }
        // Fenced lines are never rewritten, so they are neither scanned for labels nor reported as ambiguous.
        const lines = (0, text_lines_cjs_1.splitLines)(doc.content);
        const fenced = fencedLineIndices(lines);
        const prose = lines.filter((_, index) => !fenced.has(index)).join('\n');
        const seen = new Set();
        for (const match of prose.matchAll(CROSS_REF_LABEL_RE)) {
            const label = match[0];
            // Only the capitalized word is a label; `phase 3:` in prose is left alone.
            if (!label.startsWith('Phase') || seen.has(label))
                continue;
            seen.add(label);
            const candidates = byKey.get(crossRefKey(match[1])) ?? [];
            if (candidates.length === 0)
                continue;
            if (candidates.length > 1) {
                crossRefSkipped.push({ file, from: label, reason: 'ambiguous-milestone' });
                continue;
            }
            const display = renderBracketPhaseDisplay(candidates[0].milestoneInt, candidates[0].token, projectCode);
            if (display === null) {
                // The planner has already validated this identity (project code, milestone and token) for the heading it
                // rewrites, so a null here is a broken invariant. Refuse before any write rather than skip it silently.
                throw new Error(`Cannot render the bracket identity for ${JSON.stringify(label)} in ${file}: `
                    + `milestone ${candidates[0].milestoneInt}, token ${JSON.stringify(candidates[0].token)}.`);
            }
            crossRefEdits.push({ file, from: label, to: `${display}:` });
        }
    }
    return { crossRefEdits, crossRefSkipped };
}
/**
 * The one reader of config.json for the migration (#7517). A missing file is `{}`. A file that cannot be read, is not
 * valid UTF-8, does not parse or does not hold a JSON object throws, in the planners and the apply alike, so the stamp
 * never replaces settings it could not read. #5759: a FIFO, folder or oversized file is refused without being read.
 * A leading BOM does not parse, as in the config loader.
 */
function readMigrationConfig(configPath) {
    const refuse = (why) => new Error(`config.json cannot be updated: ${why}`);
    let parsed;
    try {
        // Bounded read (#5759): null is an absent file.
        const raw = readConfigFileForWrite(configPath);
        if (raw === null)
            return {};
        parsed = JSON.parse(raw);
    }
    catch (err) {
        const code = err.code;
        if (code === 'ENXIO' || code === 'EISDIR' || code === 'EFBIG') {
            throw refuse(`it is not a regular file within the size limit (${code})`);
        }
        // A read error is named by its code, since its message repeats the path unescaped. A parse error has no code and
        // gets jsonErrorMessage's fixed text (#7417): V8 quotes the source, which in a config.json can be an API key.
        const why = readFailureReason(err) ?? jsonErrorMessage(err, 'file');
        throw refuse(`${printablePath(configPath)}: ${why}`);
    }
    const shapeError = configShapeError(parsed);
    if (shapeError !== null)
        throw refuse(`${printablePath(configPath)}: ${shapeError}`);
    return parsed;
}
function computeBracketPlan(ctx) {
    const pDir = planningDir(ctx);
    const roadmapPath = node_path_1.default.join(pDir, 'ROADMAP.md');
    const configPath = node_path_1.default.join(pDir, 'config.json');
    const phasesDir = node_path_1.default.join(pDir, 'phases');
    const done = {
        alreadyMigrated: true,
        phases: [],
        roadmapEdits: [],
        crossRefEdits: [],
        crossRefSkipped: [],
        targetConvention: 'bracket',
    };
    const configData = readMigrationConfig(configPath);
    const projectCode = typeof configData['project_code'] === 'string' && configData['project_code'].length > 0
        ? configData['project_code']
        : null;
    let roadmapContent;
    try {
        roadmapContent = node_fs_1.default.readFileSync(roadmapPath, 'utf8');
    }
    catch {
        throw new Error(`ROADMAP.md not found at ${roadmapPath}`);
    }
    const lines = roadmapContent.split('\n');
    const { entries: parsed, unparsed } = parseBracketSourcePhases(lines);
    // #4698 Blocker 3 (round 2), part (b): a heading that starts like a phase
    // heading (or a bracket-shaped heading) but matched none of the three
    // recognized grammars is never silently skipped — refuse before any write
    // and list every offender verbatim, exactly like refuseMixedRoadmap below
    // does for a textual mix. Checked before the "zero recognized headings"
    // guard: a roadmap with some genuinely recognized headings AND one
    // unparseable phase-like heading is the reported defect's exact shape, and
    // this message is the more actionable of the two for that case.
    if (unparsed.length > 0) {
        throw new Error('Cannot safely migrate ROADMAP.md to the bracket convention: found heading(s) that start like a '
            + 'phase heading but do not match any recognized grammar (legacy "### Phase N: Name", M-NN '
            + '"### Phase M-NN: Name", or bracket "### [CODE.MM] NN: Name" — each optionally followed by a '
            + '"(Tag)" before the colon). Refusing rather than silently skipping them. Unrecognized heading(s):\n'
            + unparsed.map((l) => `  ${l}`).join('\n'));
    }
    // #4698 Blocker 2: an unrecognized or partially-migrated roadmap must
    // refuse outright, never silently return a "successful" empty/partial plan.
    // Bracket is the terminal convention — once config says "bracket", the
    // guard below (`unconverted.length === 0`) short-circuits every later run,
    // so a roadmap this planner failed to fully convert can never be revisited
    // by a corrected re-run unless it is refused now, before any write.
    const alreadyBracket = parsed.filter((entry) => entry.alreadyMigrated);
    const unconverted = parsed.filter((entry) => !entry.alreadyMigrated);
    if (parsed.length === 0) {
        throw new Error('No recognized phase headings found in ROADMAP.md. The bracket migrator recognizes exactly '
            + 'three phase heading shapes: bracket ("### [CODE.MM] NN: Name"), M-NN ("### Phase M-NN: Name"), '
            + 'or legacy ("### Phase N: Name"). Add at least one recognized phase heading, then re-run.');
    }
    const refuseMixedRoadmap = () => {
        throw new Error('Cannot safely migrate ROADMAP.md to the bracket convention: it still has unconverted phase '
            + 'headings. Refusing to guess at a partial migration. Unconverted headings:\n'
            + unconverted.map((entry) => `  ${lines[entry.lineIndex]}`).join('\n'));
    };
    // A textual mix (some headings already bracket, others not) is never safe
    // to resume automatically.
    if (alreadyBracket.length > 0 && unconverted.length > 0)
        refuseMixedRoadmap();
    // Every recognized heading is already bracket text: nothing left to
    // convert, regardless of what config.json's own phase_id_convention says.
    if (unconverted.length === 0)
        return done;
    // From here, unconverted.length > 0. If config already claims "bracket",
    // it disagrees with the roadmap's own text — the same refusal as the
    // textual mix above, never `done`: a stale/incorrect config value must
    // never hide un-migrated content or make it permanently unreachable.
    if (configData['phase_id_convention'] === 'bracket')
        refuseMixedRoadmap();
    if (!projectCode) {
        throw new Error('Cannot migrate to the bracket convention without a project_code in .planning/config.json '
            + '(bracket phase IDs are [CODE.MM] NN). Set "project_code" first, then re-run.');
    }
    if (!PROJECT_CODE_RE.test(projectCode)) {
        throw new Error(`Cannot migrate to the bracket convention with invalid project_code ${JSON.stringify(projectCode)}.`);
    }
    const code = projectCode;
    const sourcePhases = unconverted;
    const unrepresentableLegacy = sourcePhases.filter((entry) => entry.source === 'legacy' && !isBracketPhaseTokenRepresentable(entry.sourceToken));
    if (unrepresentableLegacy.length > 0) {
        throw new Error('Cannot migrate source phase token(s) whose identity axis the bracket grammar cannot represent. '
            + 'Refusing rather than collapsing distinct phase identities:\n'
            + unrepresentableLegacy.map((entry) => `  Phase ${entry.sourceToken}`).join('\n'));
    }
    const lineOffsets = [];
    let nextLineOffset = 0;
    for (const line of lines) {
        lineOffsets.push(nextLineOffset);
        nextLineOffset += line.length + 1;
    }
    const sections = milestoneSections(roadmapContent);
    const sectionsForOffset = (offset) => sections
        .filter((section) => section.start <= offset && offset < section.end)
        .sort((a, b) => (a.end - a.start) - (b.end - b.start));
    const phaseBearingSections = new Set(sourcePhases.flatMap((entry) => sectionsForOffset(lineOffsets[entry.lineIndex] ?? -1)));
    const unattributedLegacy = [];
    for (const entry of sourcePhases) {
        if (entry.source !== 'legacy')
            continue;
        // #4144 round 6 B1: a legacy sentinel (999.x icebox / 0.x backlog) is
        // NEVER attributed to the enclosing `## vN.M` section — it belongs to
        // its own sentinel milestone regardless of which real milestone section
        // it happens to be filed under on disk.
        const sentinelMilestone = legacySentinelMilestone(entry.sourceToken);
        if (sentinelMilestone !== null) {
            entry.milestoneInt = sentinelMilestone;
            continue;
        }
        const containing = sectionsForOffset(lineOffsets[entry.lineIndex] ?? -1);
        const attributed = containing.find((section) => section.milestoneInt !== null);
        if (attributed?.milestoneInt !== null && attributed?.milestoneInt !== undefined) {
            entry.milestoneInt = attributed.milestoneInt;
            entry.attributedSection = attributed;
        }
        else if (phaseBearingSections.size > 1) {
            unattributedLegacy.push(entry);
        }
    }
    if (unattributedLegacy.length > 0) {
        throw new Error('Cannot attribute legacy phase heading(s) to a readable milestone section in a multi-milestone '
            + 'ROADMAP. Refusing rather than applying the current STATE milestone to ambiguous history:\n'
            + unattributedLegacy.map((entry) => `  Phase ${entry.sourceToken}`).join('\n'));
    }
    // Real single-milestone repositories may omit a `## vN.M` heading while
    // carrying project-prefixed phase directories. Resolve those legacy entries
    // from STATE.md instead of silently producing an empty migration plan.
    if (phaseBearingSections.size <= 1
        && sourcePhases.some((entry) => entry.source === 'legacy' && entry.milestoneInt == null)) {
        let fallbackMilestone = null;
        try {
            const state = node_fs_1.default.readFileSync(node_path_1.default.join(pDir, 'STATE.md'), 'utf8');
            const stateMilestone = state.match(/^milestone:\s*v?(\d+)/im);
            if (stateMilestone)
                fallbackMilestone = parseInt(stateMilestone[1], 10);
        }
        catch { /* STATE.md may not exist */ }
        if (fallbackMilestone !== null) {
            for (const entry of sourcePhases) {
                if (entry.source === 'legacy' && entry.milestoneInt == null) {
                    entry.milestoneInt = fallbackMilestone;
                }
            }
        }
    }
    const unresolvedLegacy = sourcePhases.filter((entry) => entry.source === 'legacy' && entry.milestoneInt == null);
    if (unresolvedLegacy.length > 0) {
        throw new Error('Cannot determine a milestone for legacy phase headings. Add a ## vN.M roadmap heading '
            + 'or a milestone field in .planning/STATE.md, then re-run.');
    }
    // #4144 round 6 B3: the same legacy phase number appearing TWICE within
    // one milestone SECTION (the same granularity B2's checklist attribution
    // uses) is a duplicate identity, not two phases — `assignBracketTokens`'s
    // own per-milestone counter would otherwise silently invent a phantom
    // phase for the second heading (a distinct bracket token backed by no
    // second directory). Refuse before any write rather than guess.
    const legacyBySectionToken = new Map();
    for (const entry of sourcePhases) {
        if (entry.source !== 'legacy')
            continue;
        if (legacySentinelMilestone(entry.sourceToken) !== null)
            continue;
        const sectionKey = entry.attributedSection ? entry.attributedSection.start : GLOBAL_SECTION_KEY;
        const dedupeKey = `${sectionKey}::${legacyLookupKey(entry.sourceToken)}`;
        if (!legacyBySectionToken.has(dedupeKey))
            legacyBySectionToken.set(dedupeKey, []);
        legacyBySectionToken.get(dedupeKey).push(entry);
    }
    const duplicateLegacy = [...legacyBySectionToken.values()].filter((group) => group.length > 1).flat();
    if (duplicateLegacy.length > 0) {
        throw new Error('Cannot safely migrate ROADMAP.md to the bracket convention: the same legacy phase number appears '
            + 'more than once in one milestone section. Refusing rather than inventing a phantom phase:\n'
            + duplicateLegacy.map((entry) => `  ${lines[entry.lineIndex]}`).join('\n'));
    }
    const idMapping = assignBracketTokens(sourcePhases, lines);
    // #4144 round 6 B2: keyed by SECTION identity (a section's own `start`
    // offset via `milestoneSections` — the SAME attribution headings use, set
    // on `entry.attributedSection` above), never by `milestoneInt` alone. Two
    // sections can share the same leading major integer (`## v2.0`, `## v2.1`)
    // while each restarts its own legacy phase numbering; a milestoneInt-only
    // key let the later section's token silently overwrite the earlier
    // section's in this same map. `GLOBAL_SECTION_KEY` covers legacy entries
    // with no attributed section at all (single-section / STATE.md-fallback
    // repositories), where there is only one bucket to begin with.
    const sectionLegacyMap = new Map();
    for (const entry of sourcePhases) {
        if (entry.source !== 'legacy')
            continue;
        const mapping = idMapping.get(entry.lineIndex);
        if (!mapping)
            continue;
        const sectionKey = entry.attributedSection ? entry.attributedSection.start : GLOBAL_SECTION_KEY;
        if (!sectionLegacyMap.has(sectionKey))
            sectionLegacyMap.set(sectionKey, new Map());
        sectionLegacyMap.get(sectionKey).set(legacyLookupKey(mapping.sourceToken), { token: mapping.token, milestoneInt: mapping.milestoneInt });
    }
    const phaseDirListing = listAllPhaseDirs(phasesDir, { includeSentinels: true });
    if (phaseDirListing.scope === SCOPE.UNREADABLE) {
        throw new Error(`Cannot read phase directories at ${phasesDir}`);
    }
    const existingDirs = phaseDirListing.value;
    // #4144 round 7 W1: derive the comparison slug the EXACT way the harness
    // derives a DIRECTORY's own slug — never a bespoke unlimited-length
    // slugify. `phase insert` writes "(INSERTED)" into the HEADING text
    // (phase.cts) but never into the directory it creates (its slug comes
    // from the bare `description`, which never carries the marker) — the
    // same marker `roadmap.cts:494` strips before slugifying a heading name
    // for its own comparisons. And `init`/`phase add` truncate at
    // `generateSlugInternal`'s own default maxLen (60 — init.cts:1190/:2284),
    // never `null` (unlimited). Comparing under a DIFFERENT rule than the one
    // that created the directory refused two-milestone roadmaps the
    // tooling's own commands produced.
    const slugify = (text) => (coreUtilsMod.generateSlugInternal((0, phase_entry_grammar_cjs_1.stripInsertedMarker)(text)) ?? '');
    // #4144 round 7 W2, corrected round 8 B1: a plan-level ambiguity check
    // that runs BEFORE the resolution loop below and never touches its
    // (unmodified, round-6) algorithm. For every directory that structurally
    // ties with more than one candidate at its own best specificity, group
    // directories by the EXACT set of candidates they tie with — two
    // directories tying with the identical candidate set are contesting the
    // identical pool — and refuse ONLY when that group's directory count
    // EXCEEDS its candidate count. A stale duplicate-number directory sorting
    // between two real ones (e.g. `01-gamma`, `01-gamma-old`, `01-zeta`, all
    // three tying with {Zeta, Gamma}) is exactly this: 3 directories for 2
    // candidates. Left unchecked, the resolution loop's own "only one
    // candidate left" shortcut (used when a directory's tie has already
    // shrunk to a single remaining candidate) accepts whichever directory is
    // visited LAST in that group WITHOUT ever verifying its slug — silently
    // dropping the true match for the other leftover directory from the plan.
    //
    // round 8 B1: the round-7 condition (`dirs.length !== mappingLines.length`)
    // over-refused — it also caught the far MORE common shape where a tie
    // group has FEWER directories than candidates: a later milestone that
    // reuses a legacy number but is only planned (no directory yet), an
    // archived `<details>` milestone whose directory was already cleaned up,
    // or a decimal insert whose sibling milestone has no directory at all.
    // That shape is never the silent-drop hazard above: the depletion loop
    // below only ever ran out of unused candidates for a directory when a tie
    // group had MORE directories than candidates (and since #4698 a directory
    // whose every matching heading is already claimed refuses in that loop
    // instead of falling through). With fewer (or equal) directories than candidates,
    // every directory the loop below visits is either resolved by its own
    // slug comparison or refused loudly on its own — a BALANCED group (equal
    // counts — e.g. exactly `01-gamma`/`01-zeta` tying with {Zeta, Gamma}) is
    // one instance of this and is left entirely to the resolution loop below,
    // unchanged: that loop's own slug-driven, elimination-assisted pairing
    // already resolves a balanced group correctly (round 6 B3), including a
    // directory whose own slug is a paraphrase of its phase's name rather than
    // an exact match. So the safe pre-check condition is `dirs > candidates`,
    // never `dirs !== candidates` — this check only catches a genuine
    // directory-count SURPLUS, never a deficit and never re-litigates a
    // balanced pairing.
    // #4144 round 8 W2: for every directory that was ever part of a
    // multi-directory tie group (2+ directories structurally contesting the
    // identical candidate set — a duplicate/stale legacy-number directory
    // sharing the tree with the real one), record the group's directory
    // count here. The resolution loop below consults this to decide whether
    // its own "single remaining candidate" shortcut may skip the slug check:
    // it may only do so for a directory that was NEVER part of such a group
    // (group size 1 — an ordinary, unambiguous structural match, including one
    // whose own slug paraphrases its phase's name rather than matching it
    // exactly, round 6 B3's r4e case). A directory that WAS part of a
    // multi-directory group must still pass the slug check even once
    // elimination has narrowed it down to a single remaining candidate,
    // because elimination alone cannot tell a stale duplicate from the real
    // directory (see W2 below).
    const dirTieGroupSize = new Map();
    {
        const allMappings = [...idMapping.values()];
        const ambiguityGroups = new Map();
        for (const dirName of existingDirs) {
            let bestSpecificity = -1;
            let tied = [];
            for (const mapping of allMappings) {
                if (!matchBracketSourceDir(dirName, mapping))
                    continue;
                const specificity = bracketMappingSpecificity(mapping);
                if (specificity > bestSpecificity) {
                    bestSpecificity = specificity;
                    tied = [mapping];
                }
                else if (specificity === bestSpecificity) {
                    tied.push(mapping);
                }
            }
            if (tied.length <= 1)
                continue;
            const groupKey = tied.map((mapping) => mapping.lineIndex).sort((a, b) => a - b).join(',');
            if (!ambiguityGroups.has(groupKey)) {
                ambiguityGroups.set(groupKey, { dirs: [], mappingLines: tied.map((mapping) => mapping.lineIndex) });
            }
            ambiguityGroups.get(groupKey).dirs.push(dirName);
        }
        for (const group of ambiguityGroups.values()) {
            // round 8 B1: only a directory SURPLUS is the silent-drop hazard this
            // check exists for; fewer (or exactly as many) directories than
            // candidates is left to the slug-driven resolution loop below.
            if (group.dirs.length > group.mappingLines.length) {
                throw new Error('Cannot safely migrate ROADMAP.md to the bracket convention: '
                    + `${group.dirs.length} phase director${group.dirs.length === 1 ? 'y' : 'ies'} `
                    + `(${group.dirs.map((dir) => JSON.stringify(dir)).join(', ')}) tie with the same `
                    + `${group.mappingLines.length} candidate phase heading(s) — an unresolvable count mismatch. `
                    + 'Refusing rather than silently dropping a real directory from the plan:\n'
                    + group.mappingLines.map((lineIndex) => `  ${lines[lineIndex]}`).join('\n'));
            }
            for (const dir of group.dirs)
                dirTieGroupSize.set(dir, group.dirs.length);
        }
    }
    const orderedMappings = [...idMapping.values()].map((mapping) => ({ mapping, used: false, claimedBy: null }));
    const phases = [];
    for (const dirName of existingDirs) {
        // #4698 Blocker 2: scan EVERY still-unused candidate and keep the MOST
        // SPECIFIC match (the one requiring the most integer segments), rather
        // than stopping at the first one found. A parent M-NN mapping is a
        // prefix of its own child's mapping and matches the child's directory
        // just as readily as the child's own mapping does — resolving on
        // encounter order let a parent heading that happens to precede its
        // child's heading claim the child's directory, leaving the true parent
        // unmapped. Specificity is independent of both roadmap-heading order and
        // directory-listing order, so this resolves correctly regardless of
        // which directory this loop visits first.
        //
        // #4144 round 6 B3: more than one candidate can tie at the SAME best
        // specificity — e.g. the identical legacy number "1" under two different
        // milestones (`## v1.0` Zeta, `## v2.0` Gamma) both structurally match a
        // directory named after either one, since `matchBracketSourceDir`'s
        // legacy branch does not know about milestones. Collect every tie rather
        // than keeping only the first-encountered one, then disambiguate by
        // comparing the directory's OWN slug against each candidate's phase name
        // slugified the same way `toDir` sanitizes one; exactly one match wins.
        //
        // #4144 round 7 W2, corrected round 8 W2: the plan-level check above
        // already refuses a genuine cardinality mismatch (more directories than
        // candidates in a shared tie group), so by the time this loop runs, any
        // directory whose tie shrinks to exactly one still-unused candidate
        // belongs to a group with dirs <= candidates. That is NOT the same as
        // saying the remaining candidate is automatically correct: in a
        // BALANCED group (dirs === candidates, e.g. exactly two real
        // directories for two real phases) it usually is, because every
        // directory in that group is claimed by its own true match in turn —
        // but when a stale duplicate-number directory is among them (`01-alpha`
        // / `01-alpha-old` both tying with {Alpha, Beta}), the real directory
        // claims its own phase by slug first and the stale leftover would
        // otherwise be handed the other phase by elimination alone, with no
        // slug agreement ever checked. See `dirTieGroupSize` below: a directory
        // that was never part of a multi-directory tie group may still skip
        // straight to its sole match with no check at all (there is no sibling
        // to confuse it with); one that WAS still gets a (prefix-tolerant, not
        // exact) sanity check against the sole remaining candidate.
        //
        // #4698: the scan runs over EVERY candidate, used or not, and only then
        // narrows to the unused ones. Scanning the unused candidates alone let
        // two directories that each uniquely match the same single heading
        // (`01-alpha` / `01-alpha-old` under one `### Phase 1: Alpha`; no tie
        // group, so the pre-check above never sees them) fall through: the
        // first visited claimed the heading, the second found nothing unused
        // and was silently skipped, left on disk under its legacy name after
        // ROADMAP.md was converted and the convention stamped. In an M-NN tree
        // the same scan was worse than a skip: a duplicate child directory
        // whose child heading was already claimed fell back to its still-unused
        // PARENT heading and was renamed as the parent phase. A directory that
        // structurally matches at least one heading now either resolves or
        // refuses; only a directory matching no heading at all is passed over.
        let bestSpecificity = -1;
        let matched = [];
        for (const candidate of orderedMappings) {
            const match = matchBracketSourceDir(dirName, candidate.mapping);
            if (!match)
                continue;
            const specificity = bracketMappingSpecificity(candidate.mapping);
            if (specificity > bestSpecificity) {
                bestSpecificity = specificity;
                matched = [{ candidate, match }];
            }
            else if (specificity === bestSpecificity) {
                matched.push({ candidate, match });
            }
        }
        if (matched.length === 0)
            continue;
        const tied = matched.filter((entry) => !entry.candidate.used);
        if (tied.length === 0) {
            const claimants = [...new Set(matched.map((entry) => entry.candidate.claimedBy).filter((name) => name !== null))];
            throw new Error(`Cannot resolve phase directory ${JSON.stringify(dirName)}: every phase heading it matches was already `
                + `claimed by another directory sharing its phase number (${claimants.map((name) => JSON.stringify(name)).join(', ')}). `
                + 'Refusing rather than silently leaving it unrenamed on disk; remove or rename the stale duplicate '
                + 'and re-run:\n'
                + matched.map((entry) => `  ${lines[entry.candidate.mapping.lineIndex]}`).join('\n'));
        }
        let winner = tied[0];
        if (tied.length > 1) {
            const dirSlug = slugify(tied[0].match.slug);
            const bySlug = tied.filter((entry) => slugify(entry.candidate.mapping.phaseName) === dirSlug);
            if (bySlug.length !== 1) {
                throw new Error(`Cannot resolve phase directory ${JSON.stringify(dirName)}: it matches ${tied.length} candidate `
                    + `phase heading(s) with the same specificity and ${bySlug.length === 0 ? 'none of them' : 'more than one of them'} `
                    + 'share its slug. Refusing rather than guessing which phase it identifies:\n'
                    + tied.map((entry) => `  ${lines[entry.candidate.mapping.lineIndex]}`).join('\n'));
            }
            winner = bySlug[0];
        }
        else if ((dirTieGroupSize.get(dirName) ?? 1) > 1) {
            // #4144 round 8 W2: exactly one unused candidate remains for this
            // directory, but it was reached by ELIMINATION out of a
            // multi-directory tie group (another directory shares its legacy
            // number) — the round-6 depletion loop accepted whichever directory
            // is visited LAST in such a group without ever checking its slug,
            // which is exactly how a stale duplicate-number directory (`01-alpha`
            // / `01-alpha-old`, both tying with {Alpha, Beta}) ends up claiming
            // the OTHER real phase once the real directory has already claimed
            // its own. A directory's own slug is often an abbreviation of the
            // full phase name rather than an exact match (round 6 B3's r4e: dir
            // `01-zeta` for phase "Zeta - the return"), so this check is
            // prefix-tolerant in either direction rather than requiring exact
            // equality — but a slug that shares NO relation at all to the sole
            // remaining candidate (c2: "alpha-old" vs "beta") is refused rather
            // than silently handed a phase it never named.
            const dirSlug = slugify(tied[0].match.slug);
            const candidateSlug = slugify(tied[0].candidate.mapping.phaseName);
            const agrees = candidateSlug.startsWith(dirSlug) || dirSlug.startsWith(candidateSlug);
            if (!agrees) {
                throw new Error(`Cannot resolve phase directory ${JSON.stringify(dirName)}: another directory sharing its legacy `
                    + 'number already claimed a different phase, and this directory\'s own slug shares no relation to '
                    + 'the one remaining candidate phase heading. Refusing rather than guessing which phase it '
                    + 'identifies:\n'
                    + `  ${lines[tied[0].candidate.mapping.lineIndex]}`);
            }
        }
        winner.candidate.used = true;
        winner.candidate.claimedBy = dirName;
        const hit = winner.candidate;
        const matchedSlug = winner.match.slug;
        const matchedToken = winner.match.matchedToken;
        const newDir = buildBracketDirName(code, hit.mapping, matchedSlug, dirName);
        if (newDir !== dirName) {
            const oldDirPath = node_path_1.default.join(phasesDir, dirName);
            // #4698 Blocker 3: rename this directory's own phase-qualified
            // artifacts (computed against the OLD path — nothing has moved yet,
            // this is still plan computation) so they keep matching their
            // phase's new bracket token after the directory itself is renamed.
            const fileRenames = computeArtifactRenames(dirName, oldDirPath, matchedToken, hit.mapping.token);
            // #4698 Blocker 1 (round 2): rewrite depends_on references (in this
            // same directory's own *-PLAN.md files) that name a sibling by the
            // OLD token — see computeDependsOnRewrites' docblock. Also computed
            // against the OLD path; nothing has moved yet.
            const dependsOnRewrites = computeDependsOnRewrites(oldDirPath, matchedToken, hit.mapping.token, fileRenames);
            phases.push({
                oldId: hit.mapping.sourceToken,
                newId: `${code}.${pad2(hit.mapping.milestoneInt)}-${hit.mapping.token}`,
                oldDir: dirName,
                newDir,
                fileRenames,
                // #4144 round 6 (W-phase): also rewrite any renamed artifact's
                // `phase:` frontmatter scalar that still spells the OLD token — see
                // computePhaseFrontmatterRewrites' docblock. Combined with the
                // depends_on rewrites above (not a second independent write) so a
                // file needing both never has one silently clobber the other.
                dependsOnRewrites: computePhaseFrontmatterRewrites(oldDirPath, dirName, matchedToken, hit.mapping.token, fileRenames, dependsOnRewrites),
            });
        }
    }
    // #4144 round 6 (W-collision): the plan never checked that a TARGET
    // directory name was free, so a dry-run reported a clean plan `apply`
    // could not perform (a pre-existing NON-EMPTY target fails mid-apply with
    // ENOTEMPTY, rollback restores) or silently REPLACED (a pre-existing EMPTY
    // target — POSIX rename semantics). Every other collision class in this
    // file (artifact renames above, token collisions in assignBracketTokens,
    // depends_on aliases) is refused at PLAN time; this closes the one
    // remaining seam left to apply. A target occupied by another directory
    // THIS SAME PLAN is also renaming away is not a collision — that directory
    // vacates the name as part of this same migration.
    const renamedOldDirs = new Set(phases.map((rename) => rename.oldDir));
    for (const rename of phases) {
        if (renamedOldDirs.has(rename.newDir))
            continue;
        if (node_fs_1.default.existsSync(node_path_1.default.join(phasesDir, rename.newDir))) {
            throw new Error(`Cannot migrate phase directory ${JSON.stringify(rename.oldDir)} to ${JSON.stringify(rename.newDir)}: `
                + 'a directory already exists at that path and is not itself part of this migration. Refusing '
                + 'rather than overwriting or colliding with it at apply time.');
        }
    }
    const roadmapEdits = [];
    for (const entry of sourcePhases) {
        const mapping = idMapping.get(entry.lineIndex);
        if (!mapping)
            continue;
        const oldLine = lines[entry.lineIndex];
        // #4698 Blocker 3 (round 2): the tag (if any) is re-inserted right after
        // the phase token and before the colon — the exact slot the real bracket
        // heading grammar accepts one in (see LEGACY_PHASE_HEADING_BRACKET_RE's
        // docblock).
        const heading = `${entry.hashes} [${code}.${pad2(mapping.milestoneInt)}] ${mapping.token}${entry.headingTag ?? ''}:`;
        const newLine = heading + (entry.headingTail ?? '');
        if (newLine !== oldLine) {
            roadmapEdits.push({ lineIndex: entry.lineIndex, from: oldLine, to: newLine });
        }
    }
    // #4144 round 6 B4: the READERS' own checklist grammar
    // (`src/roadmap.cts`'s `cmdRoadmapAnalyze checklistPattern`, the exact
    // scan `missing_phase_details` is computed from) requires a bold `**`
    // immediately before the `Phase` label and — unlike the previous regex
    // here — never requires a colon anywhere after the token:
    // `- [ ] **Phase 7** - Eta` and `- [x] **Phase 8**: Theta` are both real
    // phase references to it. A colon-requiring copy left such bullets
    // byte-identical while their headings converted, so a "done" migration
    // reported them missing (`missing_phase_details`). This migrator keeps its
    // own long-standing OPTIONAL-bold tolerance (`\*{0,2}` — a plain,
    // non-bold `- [x] Phase 3: Gamma` has converted since round 1 and must
    // keep doing so), so the actual fix is dropping the colon requirement, not
    // narrowing to bold-only: the "Phase " intro comes from the shared
    // `phaseHeadingPrefixSrcFor` selector (never a second copy of that text),
    // and the bullet/checkbox/bold-open prefix is its own capture group
    // (group 1) — the "Phase " intro text itself is matched but deliberately
    // left OUT of any group, since the bracket form drops the word "Phase"
    // entirely. The token and optional tag are captured here, and the REST OF
    // THE LINE — bold close, tag, separator, colon, whatever follows — is
    // preserved verbatim via `line.slice(match[0].length)` below, never
    // reconstructed.
    // #4144 round 7 W3: `[-*]`, not a literal `-` — the same list-marker class
    // `BULLET_PHASE_LINE_PATTERN` (roadmap-parser.cts:1446, the scanner
    // `scanMilestonePhaseIds` uses) already accepts. A `* [ ] **Phase 1: …**`
    // bullet stayed legacy after an otherwise-done migration, so the
    // bracket-mode milestone id set carried the stale legacy token alongside
    // the bracket ones.
    // #5764: the prefix is the phase-entry grammar's (line-anchored, indent included).
    const CHECKLIST_BULLET_PREFIX_SRC = (0, phase_entry_grammar_cjs_1.phaseEntryPrefixSrc)();
    const CHECKLIST_PHASE_INTRO_SRC = phaseHeadingPrefixSrcFor(PHASE_HEADING_BASELINE.LABEL_ONLY, undefined, true);
    const mnnChecklistRe = new RegExp(`(${CHECKLIST_BULLET_PREFIX_SRC})${CHECKLIST_PHASE_INTRO_SRC}(${MNN_SOURCE_TOKEN_SOURCE})(${OPTIONAL_PHASE_TAG_SOURCE})`, 'i');
    const legacyChecklistRe = new RegExp(`(${CHECKLIST_BULLET_PREFIX_SRC})${CHECKLIST_PHASE_INTRO_SRC}(${PHASE_NUMBER_TOKEN_SOURCE})(${OPTIONAL_PHASE_TAG_SOURCE})`, 'i');
    // #4144 round 8 I1: `legacyChecklistRe` above requires nothing at all
    // after the number/tag — deliberately, since Tier 1 (reader-recognized,
    // `isReaderRecognizedBullet` below) must match exactly what the readers'
    // own grammar matches, and neither `roadmap.cts:770`'s checklistPattern
    // nor `phase.cts`'s heading branch require a boundary there either (a
    // bold `**Phase 1-on-1 meetings**` is read by every reader as naming
    // phase 1, trailing text and all — narrowing the MATCH itself would
    // silently un-recognize exactly the reader-recognized bullets round 6 B4
    // exists to keep converting). Tier 2 (this migrator's own wider,
    // non-bold tolerance) has no such reader grammar to mirror, so it applies
    // its own separate, narrower boundary check below: mirroring
    // `phase.cts:4358-4361`'s checkbox-branch separator (colon/em-dash/
    // en-dash/hyphen) and `BULLET_PHASE_LINE_PATTERN`'s dash family rather
    // than inventing a fourth grammar, plus the ordinary "end of a plain
    // word" case a bare-prose to-do bullet needs (`Phase 2 retrospective`).
    // Without it, Tier 2 renumbered prose that merely STARTS WITH a phase
    // number and continues as a hyphenated compound word, e.g. `Phase
    // 1-on-1 meetings` -> `[GSD.01] 01-on-1 meetings` — the hyphen glued
    // directly onto the number with no separating whitespace is the one shape
    // every boundary alternative below rejects; a colon/dash preceded by
    // whitespace (or attached directly, for colon/em-dash/en-dash only, the
    // same tolerance the heading and bullet-line grammars already give those
    // three), a bold-close `**`, end of line, or whitespace before an
    // ordinary (non-hyphen) word all still pass.
    const TIER2_TOKEN_BOUNDARY_RE = /^(?:\s*[:—–]|\s+-|\*\*|$|\s+[^\s-])/;
    // #4144 round 6 (C-fence): fence handling was heading-only —
    // parseBracketSourcePhases skips fenced lines via `fencedLineIndices`
    // (round 5 W4), but this checklist loop walked raw `lines` with no fence
    // awareness at all, so a checklist bullet inside a fenced EXAMPLE block
    // was still rewritten. Same engine, same "never a phase heading/bullet of
    // any kind inside a fence" rule the heading parse already follows.
    const fencedChecklistLines = fencedLineIndices(lines);
    for (let i = 0; i < lines.length; i++) {
        if (fencedChecklistLines.has(i))
            continue;
        const line = lines[i];
        if (MILESTONE_HEADING_RE.test(line))
            continue;
        if (roadmapEdits.some((edit) => edit.lineIndex === i))
            continue;
        const mnnChecklist = line.match(mnnChecklistRe);
        if (mnnChecklist) {
            const segments = mnnChecklist[2].split('-');
            const milestone = parseInt(segments[0], 10);
            const token = segments.slice(1).map((segment) => pad2(parseInt(segment, 10))).join('.');
            const replacement = `${mnnChecklist[1]}[${code}.${pad2(milestone)}] ${token}${mnnChecklist[3]}`;
            roadmapEdits.push({
                lineIndex: i,
                from: line,
                to: replacement + line.slice(mnnChecklist[0].length),
            });
            continue;
        }
        const legacyChecklist = line.match(legacyChecklistRe);
        if (!legacyChecklist)
            continue;
        const key = legacyLookupKey(legacyChecklist[2]);
        // #4144 round 7 B2: the READERS' own checklist grammar
        // (`src/roadmap.cts` checklistPattern, the exact scan
        // `missing_phase_details` is computed from) requires an EXACT bold `**`
        // immediately before the `Phase` label. This migrator's own
        // long-standing tolerance additionally accepts 0 or 1 asterisks
        // (`\*{0,2}` in CHECKLIST_BULLET_PREFIX_SRC above) — captured group 1
        // therefore ends in `**` if and only if the bullet is the exact shape a
        // reader recognizes. A bullet the readers recognize that cannot be
        // attributed to any converted phase is a genuine partial-conversion
        // hazard and must refuse; a bullet only THIS migrator's wider tolerance
        // matches is not a phase reference to any reader — converted when it
        // resolves (keeps the long-standing non-bold conversion case green),
        // left byte-identical rather than refused when it does not.
        const isReaderRecognizedBullet = /\*\*$/.test(legacyChecklist[1]);
        // #4144 round 8 I1: Tier 2 additionally requires a token boundary right
        // after the number/tag (see `TIER2_TOKEN_BOUNDARY_RE` above) — Tier 1
        // never does, since narrowing the shared match itself would silently
        // un-recognize a bold bullet the readers' own ungated grammar still
        // reads as naming that phase. A Tier-2 bullet that fails the boundary
        // (`- [ ] Phase 1-on-1 meetings`) is treated exactly like one no reader
        // recognizes at all: left byte-identical, never resolved or refused.
        if (!isReaderRecognizedBullet && !TIER2_TOKEN_BOUNDARY_RE.test(line.slice(legacyChecklist[0].length))) {
            continue;
        }
        let resolved;
        // #4144 round 7 B1: a checklist bullet naming a SENTINEL phase (999.x
        // icebox / 0.x backlog) bypasses section attribution entirely — the same
        // rule the HEADING side already applies via `legacySentinelMilestone`
        // (consulted before `entry.attributedSection` is ever set, above).
        // Sentinel entries are always filed under GLOBAL_SECTION_KEY (never
        // `attributedSection`, since the milestone-attribution loop `continue`s
        // past that assignment for a sentinel), so a sentinel bullet must be
        // looked up there directly — never in whichever real `## vN.M` section
        // its own line happens to sit inside on disk (nothing stops an author
        // from listing an icebox item next to the real phases it is scheduled
        // near).
        const bulletSentinelMilestone = legacySentinelMilestone(legacyChecklist[2]);
        if (bulletSentinelMilestone !== null) {
            resolved = sectionLegacyMap.get(GLOBAL_SECTION_KEY)?.get(key);
        }
        else {
            // #4144 round 6 B2: a bullet INSIDE a specific milestone section is
            // attributed to THAT section alone — never a different section that
            // happens to share the same leading major integer.
            const bulletSection = sectionsForOffset(lineOffsets[i] ?? -1)
                .find((section) => section.milestoneInt !== null) ?? null;
            if (bulletSection) {
                resolved = sectionLegacyMap.get(bulletSection.start)?.get(key);
            }
            else {
                // #4144 round 8 B2 (was round 7 B2): outside every section, a
                // checklist bullet resolves the way round 6 did, for EITHER tier —
                // first against the no-section bucket itself (an exact,
                // unambiguous per-key lookup: entries with no attributed section,
                // such as an entire roadmap derived from a single STATE.md fallback
                // milestone with no `## vN.M` headings at all, are filed here), and
                // only when that bucket does not define the token, against the
                // unique candidate across every bucket. Round 7 gated this whole
                // lookup on `isReaderRecognizedBullet`, so a non-bold (Tier 2)
                // bullet outside every section was never resolved at all — on the
                // committed project-prefixed-single-milestone fixture (no sections,
                // everything filed under the no-section bucket) that left
                // `- [ ] Phase 1: Intake` / `- [ ] Phase 2: Delivery` legacy after
                // an otherwise-"done" migration.
                resolved = sectionLegacyMap.get(GLOBAL_SECTION_KEY)?.get(key);
                if (!resolved) {
                    const candidates = [];
                    for (const lookup of sectionLegacyMap.values()) {
                        const candidate = lookup.get(key);
                        if (candidate)
                            candidates.push(candidate);
                    }
                    if (candidates.length > 1) {
                        // #4144 round 8 B2: only a bullet the readers themselves
                        // recognize as a phase reference can turn this ambiguity into a
                        // refusal — Tier 2's own wider tolerance leaves it byte-identical
                        // instead (the `!resolved` branch below), never guessing and
                        // never blocking the whole migration over a to-do bullet no
                        // reader was ever going to check.
                        if (isReaderRecognizedBullet) {
                            throw new Error('Cannot safely migrate ROADMAP.md to the bracket convention: a checklist bullet outside every '
                                + 'milestone section names a legacy phase number that more than one milestone section defines. '
                                + 'Refusing rather than guessing which phase it means:\n'
                                + `  ${line}`);
                        }
                    }
                    else {
                        resolved = candidates[0];
                    }
                }
            }
        }
        if (!resolved) {
            if (bulletSentinelMilestone !== null) {
                // #4144 round 8 W1: a sentinel bullet (999.x icebox / 0.x backlog)
                // with no converted sentinel phase to resolve to — e.g. an icebox
                // item with no matching `### Phase 999.x:` heading anywhere — is
                // left byte-identical rather than refused. `roadmap analyze`
                // deliberately excludes sentinel checklist entries from
                // `missing_phase_details` (roadmap.cts:795-798, `!isSentinelPhase`),
                // so the "a reader would report it missing" rationale the Tier-1
                // refusal below exists for does not apply here: every reader still
                // classifies the unconverted line as sentinel under bracket too
                // (its checklist grammar captures no bracket id, and
                // `isSentinelPhaseId` falls back to the same bare-999/0.x rule
                // whether or not the line converted).
                continue;
            }
            if (!isReaderRecognizedBullet) {
                // #4144 round 7 B2: no reader treats this bullet as a phase
                // reference (roadmap.cts:770 requires bold, roadmap-parser.cts:1446
                // requires `**Phase`, phase.cts's checkbox branch requires a
                // separator after the token) — there is nothing for a "done"
                // migration to have missed. Left byte-identical, never refused.
                continue;
            }
            // #4144 round 6 B4: the readers' own grammar recognizes this bullet as
            // a phase reference (mnnChecklistRe/legacyChecklistRe just matched
            // it), but this migrator could not attribute it to any converted
            // phase. Leaving it byte-identical would stamp the migration done
            // while a reader-recognized checklist entry stays unconverted —
            // refuse before any write instead, naming the bullet.
            throw new Error('Cannot safely migrate ROADMAP.md to the bracket convention: a checklist bullet the readers '
                + 'recognize as a phase reference could not be attributed to any converted phase. Refusing rather '
                + 'than leaving it unconverted in an otherwise-migrated roadmap:\n'
                + `  ${line}`);
        }
        const replacement = `${legacyChecklist[1]}[${code}.${pad2(resolved.milestoneInt)}] ${resolved.token}`
            + `${legacyChecklist[3]}`;
        roadmapEdits.push({
            lineIndex: i,
            from: line,
            to: replacement + line.slice(legacyChecklist[0].length),
        });
    }
    // Bare STATE.md / PROJECT.md `Phase N:` prose carries no milestone context of its own, so each label is resolved
    // only through the mapping this planner just computed, and only when exactly one phase answers to it (#4751).
    const { crossRefEdits, crossRefSkipped } = computeBracketCrossRefs(pDir, code, [...idMapping.values()]);
    return {
        alreadyMigrated: false,
        phases,
        roadmapEdits,
        crossRefEdits,
        crossRefSkipped,
        targetConvention: 'bracket',
    };
}
// ─── computeMigrationPlan ─────────────────────────────────────────────────────
/**
 * Compute a migration plan without touching the filesystem.
 */
function computeMigrationPlan(ctx, options = {}) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'computeMigrationPlan');
    if (options['convention'] === 'bracket')
        return computeBracketPlan(ctx);
    const pDir = planningDir(ctx);
    const roadmapPath = node_path_1.default.join(pDir, 'ROADMAP.md');
    const configPath = node_path_1.default.join(pDir, 'config.json');
    const phasesDir = node_path_1.default.join(pDir, 'phases');
    // ── Check config for existing convention ─────────────────────────────────
    const configData = readMigrationConfig(configPath);
    if (configData['phase_id_convention'] === 'milestone-prefixed') {
        return { alreadyMigrated: true, phases: [], roadmapEdits: [], crossRefEdits: [] };
    }
    const projectCode = typeof configData['project_code'] === 'string' ? configData['project_code'] : null;
    // ── Read ROADMAP.md ───────────────────────────────────────────────────────
    let roadmapContent = '';
    try {
        roadmapContent = node_fs_1.default.readFileSync(roadmapPath, 'utf8');
    }
    catch {
        throw new Error(`ROADMAP.md not found at ${roadmapPath}`);
    }
    const lines = roadmapContent.split('\n');
    const parsedPhases = parseRoadmapPhases(lines);
    // Check for any already-migrated headings
    const hasAnyMigrated = parsedPhases.some(e => e.alreadyMigrated);
    if (hasAnyMigrated) {
        return { alreadyMigrated: true, phases: [], roadmapEdits: [], crossRefEdits: [] };
    }
    const legacyPhases = parsedPhases.filter(e => !e.alreadyMigrated);
    const idMapping = assignSubIndices(legacyPhases);
    // Secondary lookup: (milestoneInt, normalizedLegacyNum) → newId
    // Used for directory renames and checklist rewrites where line position is unknown.
    // For simplicity, each milestone gets its own Map from legacy num → newId.
    const milestoneIdMap = new Map(); // milestoneInt → Map<normalizedLegacyNum, newId>
    for (const [, entry] of idMapping) {
        if (!milestoneIdMap.has(entry.milestoneInt)) {
            milestoneIdMap.set(entry.milestoneInt, new Map());
        }
        const mMap = milestoneIdMap.get(entry.milestoneInt);
        const legacyNum = entry.legacyPhaseNum;
        // Register integer forms (covers plain numeric and letter-suffix IDs)
        const intPart = parseInt(legacyNum, 10);
        const paddedLegacy = String(intPart).padStart(2, '0');
        const unpaddedLegacy = String(intPart);
        mMap.set(paddedLegacy, entry.newId);
        mMap.set(unpaddedLegacy, entry.newId);
        // Also register the original form and padded-integer+decimal form
        // so decimal IDs like "2.1" / "02.1" round-trip correctly.
        mMap.set(legacyNum, entry.newId);
        const dotIdx = legacyNum.indexOf('.');
        if (dotIdx !== -1) {
            const decimalSuffix = legacyNum.slice(dotIdx); // e.g. ".1"
            mMap.set(paddedLegacy + decimalSuffix, entry.newId);
            mMap.set(unpaddedLegacy + decimalSuffix, entry.newId);
        }
    }
    // ── Read existing phase directories ───────────────────────────────────────
    let existingDirs = [];
    try {
        existingDirs = node_fs_1.default.readdirSync(phasesDir).filter(d => {
            try {
                return node_fs_1.default.statSync(node_path_1.default.join(phasesDir, d)).isDirectory();
            }
            catch {
                return false;
            }
        });
    }
    catch { /* phases dir may not exist */ }
    // ── Build phase rename pairs ───────────────────────────────────────────────
    // Flat ordered list of (legacyPhaseNum, newId) in ROADMAP order, for dir matching.
    const orderedMappings = [...idMapping.values()].map(e => ({
        legacyPhaseNum: e.legacyPhaseNum,
        newId: e.newId,
        milestoneInt: e.milestoneInt,
        _used: false,
    }));
    // Note: if the same legacy phase number appears in multiple milestones (the exact legacy
    // ambiguity this tool is designed to resolve), directories are matched in ROADMAP document
    // order — the first ROADMAP occurrence of a given number claims the first matching disk dir.
    // This is the only unambiguous assignment strategy for flat dirs that carry no milestone
    // context. The dry-run output shows the complete rename plan so users can review before
    // applying with --apply.
    const phases = [];
    for (const dirName of existingDirs) {
        const phaseNum = extractPhaseNumFromDir(dirName);
        if (!phaseNum)
            continue;
        const intPart = parseInt(phaseNum, 10);
        const paddedPhaseNum = String(intPart).padStart(2, '0');
        const unpaddedPhaseNum = String(intPart);
        // For decimal IDs like "02.1", also try "2.1"
        const dotIdx = phaseNum.indexOf('.');
        const decimalUnpadded = dotIdx !== -1 ? unpaddedPhaseNum + phaseNum.slice(dotIdx) : null;
        // Find the first unused mapping whose legacy number matches (exact, padded, unpadded, or decimal)
        const found = orderedMappings.find(m => !m._used && (m.legacyPhaseNum === phaseNum ||
            m.legacyPhaseNum === paddedPhaseNum ||
            m.legacyPhaseNum === unpaddedPhaseNum ||
            (decimalUnpadded && m.legacyPhaseNum === decimalUnpadded)));
        if (!found)
            continue;
        found._used = true;
        const newDirName = buildNewDirName(dirName, found.newId, projectCode);
        if (newDirName !== dirName) {
            phases.push({
                oldId: phaseNum,
                newId: found.newId,
                oldDir: dirName,
                newDir: newDirName,
            });
        }
    }
    // ── Build ROADMAP.md line edits ────────────────────────────────────────────
    const roadmapEdits = [];
    for (const entry of legacyPhases) {
        // Use lineIndex as the canonical key (not legacyPhaseNum, which may collide across milestones)
        const mapping = idMapping.get(entry.lineIndex);
        if (!mapping)
            continue;
        // Rewrite heading line: "### Phase N: Name" → "### Phase M-NN: Name"
        const oldLine = lines[entry.lineIndex];
        const newLine = oldLine.replace(new RegExp(`^(#{2,4}\\s*(?:\\[[^\\]]{1,200}\\]\\s*)?Phase\\s+)${PHASE_NUMBER_TOKEN_SOURCE}(\\s*:)`, 'i'), `$1${mapping.newId}$2`);
        if (newLine !== oldLine) {
            roadmapEdits.push({ lineIndex: entry.lineIndex, from: oldLine, to: newLine });
        }
    }
    // Rewrite checklist lines in ROADMAP.md — use milestone context to resolve collisions.
    let currentChecklistMilestone = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        // Track enclosing milestone section for context-aware lookup
        const milestoneHeadingMatch = line.match(MILESTONE_HEADING_RE);
        if (milestoneHeadingMatch) {
            currentChecklistMilestone = parseInt(milestoneHeadingMatch[1], 10);
        }
        // Already in roadmapEdits? skip
        if (roadmapEdits.some(e => e.lineIndex === i))
            continue;
        // Match checklist items: "- [ ] **Phase N:**" or "- [x] Phase N:"  (also decimal)
        // The entry prefix (marker, box, bold token) is the phase-entry grammar's (#5764).
        const checklistMatch = line.match(new RegExp(`(${(0, phase_entry_grammar_cjs_1.phaseEntryPrefixSrc)()}Phase[ \\t]+)(${PHASE_NUMBER_TOKEN_SOURCE})(\\s*[:\\s*])`, 'i'));
        if (checklistMatch) {
            const legacyNum = checklistMatch[2];
            const cIntPart = parseInt(legacyNum, 10);
            const paddedLegacy = String(cIntPart).padStart(2, '0');
            const unpaddedLegacy = String(cIntPart);
            const cDotIdx = legacyNum.indexOf('.');
            const paddedLegacyDecimal = cDotIdx !== -1 ? paddedLegacy + legacyNum.slice(cDotIdx) : null;
            // Prefer milestone-context lookup (avoids collision across milestones)
            let newId;
            if (currentChecklistMilestone !== null && milestoneIdMap.has(currentChecklistMilestone)) {
                const mMap = milestoneIdMap.get(currentChecklistMilestone);
                newId = mMap.get(legacyNum) || mMap.get(paddedLegacy) || mMap.get(unpaddedLegacy);
                if (!newId && paddedLegacyDecimal)
                    newId = mMap.get(paddedLegacyDecimal);
            }
            if (!newId) {
                // Fallback: use ordered flat list (no milestone collision in this roadmap)
                const found = orderedMappings.find(m => m.legacyPhaseNum === legacyNum ||
                    m.legacyPhaseNum === paddedLegacy ||
                    m.legacyPhaseNum === unpaddedLegacy ||
                    (paddedLegacyDecimal && m.legacyPhaseNum === paddedLegacyDecimal));
                if (found)
                    newId = found.newId;
            }
            if (newId) {
                const newLine = line.replace(new RegExp(`(${(0, phase_entry_grammar_cjs_1.phaseEntryPrefixSrc)()}Phase[ \\t]+)${PHASE_NUMBER_TOKEN_SOURCE}(\\s*[:\\s*])`, 'i'), `$1${newId}$2`);
                if (newLine !== line) {
                    roadmapEdits.push({ lineIndex: i, from: line, to: newLine });
                }
            }
        }
    }
    // ── Build cross-ref edits for STATE.md and PROJECT.md ────────────────────
    const crossRefEdits = [];
    const crossRefFiles = ['STATE.md', 'PROJECT.md'];
    for (const fileName of crossRefFiles) {
        const filePath = node_path_1.default.join(pDir, fileName);
        if (!node_fs_1.default.existsSync(filePath))
            continue;
        const fileContent = node_fs_1.default.readFileSync(filePath, 'utf8');
        // Iterate using orderedMappings (ROADMAP order) — idMapping is now keyed by lineIndex.
        for (const m of orderedMappings) {
            const legacyNum = m.legacyPhaseNum;
            const xIntPart = parseInt(legacyNum, 10);
            const paddedNum = String(xIntPart).padStart(2, '0');
            const unpaddedNum = String(xIntPart);
            // Decimal suffix (e.g. ".1" from "2.1") — preserve in cross-ref patterns
            const xDotIdx = legacyNum.indexOf('.');
            const decimalSuffix = xDotIdx !== -1 ? legacyNum.slice(xDotIdx) : '';
            // Rewrite project_code-prefixed references: "GSD-01-" → "GSD-01-02-"
            if (projectCode) {
                const [milestoneStr, subStr] = m.newId.split('-');
                const paddedMilestone = String(parseInt(milestoneStr, 10)).padStart(2, '0');
                const prefixedNew = `${projectCode}-${paddedMilestone}-${subStr}-`;
                // Try both padded and original forms as old prefix
                for (const oldNum of new Set([paddedNum + decimalSuffix, unpaddedNum + decimalSuffix, paddedNum, unpaddedNum])) {
                    const prefixedOld = `${projectCode}-${oldNum}-`;
                    if (fileContent.includes(prefixedOld)) {
                        crossRefEdits.push({ file: fileName, from: prefixedOld, to: prefixedNew });
                    }
                }
            }
            // Rewrite prose references: "Phase 1:" → "Phase 1-01:", "Phase 2.1:" → "Phase 1-02:"
            const proseOldPatterns = new Set([
                `Phase ${unpaddedNum}${decimalSuffix}:`,
                `Phase ${paddedNum}${decimalSuffix}:`,
                `Phase ${legacyNum}:`,
            ]);
            for (const proseOld of proseOldPatterns) {
                if (fileContent.includes(proseOld)) {
                    const proseNew = `Phase ${m.newId}:`;
                    crossRefEdits.push({ file: fileName, from: proseOld, to: proseNew });
                }
            }
        }
    }
    return {
        alreadyMigrated: false,
        phases,
        roadmapEdits,
        crossRefEdits,
    };
}
// ─── Seam-routed planning writes (ADR-5057 §6, Phase 13, #5217) ───────────────
/**
 * Apply the plan's ROADMAP.md line edits through the sectionizer seam: a
 * heading edit through `updateHeading`, a checklist edit through
 * `updateBullet`. Both match on the plan's own `lineIndex` AND exact line text
 * (`split('\n')` indexing, a trailing `\r` is part of the line), so two
 * headings with identical text in different milestones stay distinct, a stale
 * edit is left untouched, and every untouched byte is copied verbatim.
 *
 * An edit whose target line is still its `from` text after both seams ran was
 * refused by the seam (a line the sectionizer does not read as a heading or
 * bullet — fenced, or not CommonMark-shaped). That is thrown, never skipped:
 * a silently-skipped edit leaves ROADMAP.md half-migrated, and the mixed-state
 * guard then refuses every retry. `applyMigration` rolls back on the throw.
 */
function rewriteRoadmapLines(content, plannedEdits) {
    // The planner reads raw lines, so it also plans edits for phase-shaped lines
    // inside a fenced example block. Fenced content is never a heading or a
    // bullet (the sectionizer's own view), so those edits are dropped here —
    // not thrown: a fenced example must neither be rewritten nor block the
    // migration.
    const fencedLines = new Set();
    const physicalLines = content.split('\n');
    for (const block of scanFencedBlocks(physicalLines)) {
        const last = block.closeLineIdx === -1 ? physicalLines.length - 1 : block.closeLineIdx;
        for (let i = block.openLineIdx; i <= last; i++)
            fencedLines.add(i);
    }
    const edits = plannedEdits.filter((edit) => !fencedLines.has(edit.lineIndex));
    let result = content;
    for (const edit of edits) {
        const atTarget = (rawLine, lineIndex) => lineIndex === edit.lineIndex && rawLine === edit.from;
        const swap = () => edit.to;
        result = updateHeading(result, (_heading, rawLine, lineIndex) => atTarget(rawLine, lineIndex), swap);
        result = updateBullet(result, (_text, rawLine, lineIndex) => atTarget(rawLine, lineIndex), swap);
    }
    const lines = result.split('\n');
    for (const edit of edits) {
        if (edit.from !== edit.to && lines[edit.lineIndex] === edit.from) {
            throw new Error(`ROADMAP.md line ${edit.lineIndex + 1} (${JSON.stringify(edit.from)}) is not a heading or checklist `
                + 'line the planning seam can rewrite');
        }
    }
    return result;
}
/**
 * Apply the cross-reference substitutions to one planning artifact's content
 * through `PlanningDoc` (`replaceProse`), in plan order. A document the seam
 * cannot read (an unterminated frontmatter fence) is refused — thrown, so the
 * migration rolls back — rather than rewritten blind.
 */
function substituteCrossRefs(content, fileName, edits) {
    const parsed = (0, planning_document_cjs_1.parsePlanningDoc)(content, fileName);
    if (!parsed.ok) {
        throw new Error(`${fileName} cannot be read as a planning document: ${parsed.reason}`);
    }
    let doc = parsed.value;
    for (const edit of edits) {
        const next = (0, planning_document_cjs_1.replaceProse)(doc, edit.from, edit.to);
        if (!next.ok)
            throw new Error(`${fileName} cross-reference rewrite refused: ${next.reason}`);
        doc = next.value;
    }
    return doc.source;
}
// ─── applyMigration ───────────────────────────────────────────────────────────
/**
 * Apply the migration plan computed by computeMigrationPlan().
 *
 * @param cwd
 * @param plan
 * @param options
 * @param options.dryRun - Print plan and exit without mutating. (default true)
 */
function applyMigration(ctx, plan, options = {}) {
    (0, project_context_cjs_1.requireProjectContext)(ctx, 'applyMigration');
    const cwd = ctx.projectRoot;
    const dryRun = options.dryRun !== false; // default true
    if (plan.alreadyMigrated) {
        return { alreadyMigrated: true };
    }
    if (dryRun) {
        process.stdout.write(JSON.stringify(plan, null, 2) + '\n');
        return { dryRun: true };
    }
    const pDir = planningDir(ctx);
    const configPath = node_path_1.default.join(pDir, 'config.json');
    // Step 4 stamps config.json only when the plan converted something.
    const writesConfig = plan.phases.length > 0 || plan.roadmapEdits.length > 0;
    // #7517: a config.json the stamp cannot keep, and a lock that cannot be taken for it, are refused before the first
    // rename or write. Ahead of the tree check, as holding the lock removes what a killed command left in `.planning/`.
    if (writesConfig)
        planningWorkspace.withConfigFileLock(configPath, () => { readMigrationConfig(configPath); });
    // ── Real run: verify clean working tree ───────────────────────────────────
    let gitStatus;
    try {
        // #5048: this is a read-only spawn, but git still refreshes the index under
        // it and takes the optional `.git/index.lock` to write the refreshed copy
        // back — which can lose a race against a real `git add` / `git commit` in
        // the same repo. Routing through the shared execGit seam (CONTEXT.md, OS
        // Shell Projection) is what gets GIT_OPTIONAL_LOCKS=0 here; a bare execSync
        // bypassed the seam and therefore the opt-out, so this call site was the one
        // read-only `git status` the seam change did not reach. shell-free, so no
        // argv quoting or PATH-resolution policy is introduced.
        const statusTimeoutMs = 10_000;
        const result = (0, shell_command_projection_cjs_1.execGit)(['status', '--porcelain'], { cwd, timeout: statusTimeoutMs });
        // #5048: execSync carried the cause on the thrown error. execGit reports a
        // timeout, a spawn/buffer failure or a signal through `timedOut`/`error`/
        // `signal` with an exit code of `status ?? 1` and often an empty stderr.
        // Order matters: a maxBuffer overflow returns signal SIGTERM *and*
        // error.code ENOBUFS — check `error` before `signal` so the real cause is
        // not reported as "killed by SIGTERM". Only a genuine non-zero exit falls
        // through. (ENOENT is rewritten by `_spawnResult` to exit 127 + stderr.)
        if (result.timedOut) {
            throw new Error(`git status timed out after ${statusTimeoutMs} ms`);
        }
        if (result.error) {
            // The cause is not always a failed spawn: ENOBUFS and EPERM reach this
            // branch with the process already started (a maxBuffer overflow returns
            // signal SIGTERM *and* error.code ENOBUFS). So the message stays neutral
            // about starting and names the code instead of inferring a cause from it.
            const code = result.error.code;
            const why = code === 'ENOBUFS' ? 'output exceeded the buffer' : code;
            const detail = why && !result.error.message.includes(why)
                ? `${result.error.message} (${why})`
                : result.error.message;
            throw new Error(detail);
        }
        if (result.signal) {
            throw new Error(`git status was killed by ${result.signal}`);
        }
        if (result.exitCode !== 0) {
            throw new Error(result.stderr || `git exited ${result.exitCode}`);
        }
        gitStatus = result.stdout;
    }
    catch (err) {
        throw new Error(`git status failed: ${err.message}`);
    }
    if (gitStatus.trim().length > 0) {
        throw new Error('Working tree is dirty. Commit or stash changes before migrating.');
    }
    const phasesDir = node_path_1.default.join(pDir, 'phases');
    const roadmapPath = node_path_1.default.join(pDir, 'ROADMAP.md');
    const renamedDirs = [];
    const editedFiles = [];
    // Surgical, git-independent rollback state (#1542). A `git reset --hard` +
    // `git clean` rollback restores NOTHING for a gitignored `.planning/`
    // (commit_docs:false — the default) and is a whole-repo operation besides.
    // Instead, record the exact renames performed and snapshot each file before
    // rewriting it, then undo precisely those on failure — correct whether
    // `.planning/` is git-tracked or ignored.
    const performedRenames = [];
    // #5120: a snapshot of a file read with readFileSync(path) (STATE.md and the
    // other files snapshotted that way) is held as bytes, so a restore puts back the
    // bytes the file had, including a sequence that is not valid UTF-8. The snapshot
    // of a depends_on phase file is the decoded text, re-encoded as UTF-8.
    const fileBackups = new Map();
    // #6351: what the migration itself wrote to each snapshotted file (keyed like `fileBackups`). Rollback restores a
    // file only while it still holds that; a file another writer changed since is left as found and reported.
    const migrationWrote = new Map();
    // The files whose migration write has begun and not yet completed. A write that fails partway leaves a torn file
    // that is the migration's own doing, not another writer's, so rollback restores such a path unconditionally.
    const writeInFlight = new Set();
    const stateMdPath = node_path_1.default.join(pDir, 'STATE.md');
    // #5120: the bytes STATE.md held right after this migration wrote it, read back
    // under the STATE.md lock (readModifyWriteStateMd's onWritten),
    // so the rollback restores STATE.md only while it still holds them.
    // null: not written, or the read-back failed; ownership is then not proven.
    let stateMdWrittenBytes = null;
    const snapshotFile = (filePath) => {
        if (fileBackups.has(filePath))
            return;
        try {
            fileBackups.set(filePath, { existed: true, content: node_fs_1.default.readFileSync(filePath) });
        }
        catch (err) {
            // #7517: only an absent file is recorded as absent, since the rollback deletes those. Any other read error
            // stops the migration before the write.
            const code = err.code;
            if (code !== 'ENOENT') {
                throw new Error(`${(0, shell_command_projection_cjs_1.toPosixPath)(node_path_1.default.relative(pDir, filePath))} could not be read (${code ?? 'unknown'}), so it is not rewritten`);
            }
            fileBackups.set(filePath, { existed: false, content: Buffer.alloc(0) });
        }
    };
    try {
        // 1. Rename phase directories, then (#4698 Blocker 3) any phase-qualified
        // artifact filenames inside them whose names still spell the
        // pre-migration phase token. File renames are recorded onto the SAME
        // `performedRenames` list, immediately after their own directory's
        // entry — rollback below walks this list newest-first, so a file rename
        // is always reversed before the directory rename that contains it, which
        // is the only order that can succeed.
        for (const phaseEntry of plan.phases) {
            const oldPath = node_path_1.default.join(phasesDir, phaseEntry.oldDir);
            const newPath = node_path_1.default.join(phasesDir, phaseEntry.newDir);
            if (node_fs_1.default.existsSync(oldPath)) {
                (0, shell_command_projection_cjs_1.retryRenameSync)(oldPath, newPath);
                performedRenames.push({ oldPath, newPath });
                renamedDirs.push(`${phaseEntry.oldDir} → ${phaseEntry.newDir}`);
                for (const fileRename of phaseEntry.fileRenames ?? []) {
                    const oldFilePath = node_path_1.default.join(newPath, fileRename.oldName);
                    const newFilePath = node_path_1.default.join(newPath, fileRename.newName);
                    if (node_fs_1.default.existsSync(oldFilePath)) {
                        (0, shell_command_projection_cjs_1.retryRenameSync)(oldFilePath, newFilePath);
                        performedRenames.push({ oldPath: oldFilePath, newPath: newFilePath });
                    }
                }
                // #4698 Blocker 1 (round 2): rewrite depends_on references, AFTER
                // the artifact renames above so `rewrite.finalName` already exists
                // on disk at its final name. The backup is keyed by the file's
                // ORIGINAL pre-migration absolute path (`oldPath`, this directory's
                // own pre-rename path — still a valid STRING even though nothing
                // lives there right now) rather than its current path: the rollback
                // below reverses every entry in `performedRenames` (this directory's
                // rename AND its file renames) BEFORE it ever consults
                // `fileBackups`, so by the time that restore runs, this exact file
                // is already back at `oldPath`/`rewrite.oldName` — which is the only
                // path the backup can be keyed by for the restore to land correctly.
                // Content, unlike a path, is never touched by the rename reversal,
                // so keying by the post-rollback path is the only order that works.
                for (const rewrite of phaseEntry.dependsOnRewrites ?? []) {
                    const currentPath = node_path_1.default.join(newPath, rewrite.finalName);
                    if (node_fs_1.default.existsSync(currentPath)) {
                        const originalPath = node_path_1.default.join(oldPath, rewrite.oldName);
                        // `rewrite.to` is the frontmatter seam's own output
                        // (`spliceFrontmatter`, computed in computeDependsOnRewrites); it is
                        // only persisted over the exact content it was computed from, so a
                        // plan file edited since the plan was made is refused, never
                        // clobbered with a stale whole-file image. The check runs BEFORE
                        // the backup is recorded: the backup holds `rewrite.from`, which is
                        // only the file's real content once this check has passed — recording
                        // it first would make the rollback restore stale content over the
                        // edited file.
                        if (node_fs_1.default.readFileSync(currentPath, 'utf8') !== rewrite.from) {
                            throw new Error(`${JSON.stringify(node_path_1.default.join('phases', phaseEntry.newDir, rewrite.finalName))} changed since the migration plan was computed`);
                        }
                        if (!fileBackups.has(originalPath)) {
                            fileBackups.set(originalPath, { existed: true, content: Buffer.from(rewrite.from, 'utf8') });
                        }
                        writeInFlight.add(originalPath);
                        node_fs_1.default.writeFileSync(currentPath, rewrite.to, 'utf8');
                        writeInFlight.delete(originalPath);
                        migrationWrote.set(originalPath, Buffer.from(rewrite.to, 'utf8'));
                        editedFiles.push(node_path_1.default.join('phases', phaseEntry.newDir, rewrite.finalName));
                    }
                }
            }
        }
        // 2. Rewrite ROADMAP.md phase headings
        if (plan.roadmapEdits.length > 0) {
            const roadmapContent = node_fs_1.default.readFileSync(roadmapPath, 'utf8');
            const newRoadmapContent = rewriteRoadmapLines(roadmapContent, plan.roadmapEdits);
            snapshotFile(roadmapPath);
            writeInFlight.add(roadmapPath);
            node_fs_1.default.writeFileSync(roadmapPath, newRoadmapContent, 'utf8');
            writeInFlight.delete(roadmapPath);
            migrationWrote.set(roadmapPath, Buffer.from(newRoadmapContent, 'utf8'));
            editedFiles.push('ROADMAP.md');
        }
        // 3. Rewrite cross-refs in STATE.md and PROJECT.md
        // Two targets, two writes, one per seam (ADR-5057 §6): PROJECT.md's
        // content is rewritten by PlanningDoc, STATE.md goes through its own
        // read-modify-write seam (ADR-3408: lock, frontmatter sync and
        // preservation; body-only edit).
        const crossRefsFor = (fileName) => plan.crossRefEdits.filter((edit) => edit.file === fileName);
        const projectEdits = crossRefsFor('PROJECT.md');
        const projectPath = node_path_1.default.join(pDir, 'PROJECT.md');
        if (projectEdits.length > 0 && node_fs_1.default.existsSync(projectPath)) {
            const original = node_fs_1.default.readFileSync(projectPath, 'utf8');
            const rewritten = substituteCrossRefs(original, 'PROJECT.md', projectEdits);
            if (rewritten !== original) {
                snapshotFile(projectPath);
                writeInFlight.add(projectPath);
                node_fs_1.default.writeFileSync(projectPath, rewritten, 'utf8');
                writeInFlight.delete(projectPath);
                migrationWrote.set(projectPath, Buffer.from(rewritten, 'utf8'));
                editedFiles.push('PROJECT.md');
            }
        }
        const stateEdits = crossRefsFor('STATE.md');
        if (stateEdits.length > 0 && node_fs_1.default.existsSync(stateMdPath)) {
            const original = node_fs_1.default.readFileSync(stateMdPath, 'utf8');
            if (substituteCrossRefs(original, 'STATE.md', stateEdits) !== original) {
                let stateWritten = false;
                try {
                    stateWritten = readModifyWriteStateMd(stateMdPath, (current) => {
                        // #5120: snapshotted under the STATE.md lock, from the file this transform
                        // rewrites, so a writer that landed during the lock wait is in the snapshot.
                        snapshotFile(stateMdPath);
                        return substituteCrossRefs(current, 'STATE.md', stateEdits);
                    }, ctx, 
                    // #5120: the seam's atomic mode (temp file + rename; the prune precedent, #5831).
                    { resync: false, atomicWrite: true, onWritten: (written) => { stateMdWrittenBytes = written; } });
                }
                finally {
                    // #5120: the snapshot is kept only for a STATE.md this step wrote. A step
                    // that wrote nothing (a no-op under the lock, a lock it never acquired, or
                    // a write that failed: atomicWrite publishes by temp file and rename only,
                    // never by an in-place write, so a failed write leaves the target's prior
                    // bytes) has nothing to roll back, and the rollback must never put the
                    // snapshot over another writer's content.
                    if (!stateWritten)
                        fileBackups.delete(stateMdPath);
                }
                // #5120: listed only when this migration wrote it.
                if (stateWritten)
                    editedFiles.push('STATE.md');
            }
        }
        // 4. Update config.json to the convention named by this plan — but only
        // when the plan actually converted at least one IDENTITY (#4698 Blocker
        // 1/2). `plan.phases` holds DIRECTORY renames, not converted HEADINGS —
        // gating on `phases.length` alone left a roadmap with recognizable
        // headings but zero phase directories on disk (nothing to rename) with
        // its ROADMAP.md already rewritten to the target convention's text while
        // config stayed unset, and Blocker 2's own mixed/partial guard then
        // permanently refuses every retry (headings already read as the target
        // convention, config does not). An empty plan (e.g. a roadmap this
        // migrator failed to recognize) must still never stamp
        // phase_id_convention: computeBracketPlan's own idempotency guard treats
        // that stamp as proof the migration already finished, so a write here
        // with nothing converted would make the correct re-run (once the roadmap
        // is fixed) permanently unreachable. Applies identically to both targets
        // — legacy (milestone-prefixed) plans omit targetConvention and retain
        // the historical default.
        if (writesConfig) {
            // #7517: read and written under the lock config-set holds, so neither drops the other's write.
            planningWorkspace.withConfigFileLock(configPath, () => {
                // Read again: the file may have changed since the check before the renames (#7517).
                const configData = readMigrationConfig(configPath);
                configData['phase_id_convention'] = plan.targetConvention ?? 'milestone-prefixed';
                snapshotFile(configPath);
                const configText = JSON.stringify(configData, null, 2) + '\n';
                writeInFlight.add(configPath);
                try {
                    node_fs_1.default.writeFileSync(configPath, configText, 'utf8');
                    writeInFlight.delete(configPath);
                    migrationWrote.set(configPath, Buffer.from(configText, 'utf8'));
                }
                catch (err) {
                    throw new Error(`config.json write phase failed: ${err.message}`);
                }
            });
            editedFiles.push('config.json');
        }
    }
    catch (err) {
        // Surgical rollback: reverse the renames (newest first) and restore every
        // file we snapshotted (deleting files that did not previously exist). This
        // actually restores `.planning/` regardless of git tracking — so the
        // "rolled back" claim is truthful — and never touches anything else.
        // What is named comes from the state each step leaves, checked right after the step, not from which calls
        // threw (#5120). Names are relative to .planning/.
        const planningName = (filePath) => (0, shell_command_projection_cjs_1.toPosixPath)(node_path_1.default.relative(pDir, filePath));
        // An entry gone from both paths is named at its old path, marked missing (#5120).
        const reversed = [];
        const leftBehind = [];
        for (let i = performedRenames.length - 1; i >= 0; i--) {
            const { oldPath, newPath } = performedRenames[i];
            try {
                // #5120: never over another writer's entry at the old path; both then stay and it is named.
                if (node_fs_1.default.existsSync(newPath) && !(0, shell_command_projection_cjs_1.entryTakenByAnother)(newPath, oldPath))
                    (0, shell_command_projection_cjs_1.retryRenameSync)(newPath, oldPath);
            }
            catch { /* checked below */ }
            if (node_fs_1.default.existsSync(oldPath) && !node_fs_1.default.existsSync(newPath))
                reversed.push({ oldPath, newPath });
            else
                leftBehind.push({ at: node_fs_1.default.existsSync(newPath) ? newPath : oldPath, missing: !node_fs_1.default.existsSync(newPath), oldPath, newPath });
        }
        const whereNow = (p) => {
            for (const r of reversed) {
                if (p.startsWith(r.newPath + node_path_1.default.sep))
                    p = r.oldPath + p.slice(r.newPath.length); // allow-handrolled-containment: maps a path under a renamed directory back to the directory's old name for the error message; not a containment decision
            }
            return p;
        };
        const notReversed = leftBehind.map(({ at, missing }) => `${planningName(whereNow(at))}${missing ? ' (missing)' : ''}`);
        // #6351: a file is restored only while it still holds what the migration wrote, was torn by the migration's own
        // failed write, or is already back at its snapshot (which needs no write). Anything else was changed by another
        // writer after the migration touched it: overwriting it with the snapshot would silently destroy that edit, so it
        // is left as found and named below. A file another writer saved with bytes identical to what the migration
        // wrote is restored over (#5120).
        const notRestored = [];
        // #5120: a restore that was due and failed is named with its reason (#1542).
        const restoreFailed = [];
        // #5120: a snapshotted file that a rename left behind is named where it is, not
        // reported as removed by another writer. Snapshot keys are pre-migration paths, so a file rename's old path is
        // mapped back through the directory renames before it is compared.
        const preMigration = (p) => {
            for (const d of performedRenames) {
                if (p.startsWith(d.newPath + node_path_1.default.sep))
                    p = d.oldPath + p.slice(d.newPath.length); // allow-handrolled-containment: maps a path under a renamed directory back to its pre-migration name; not a containment decision
            }
            return p;
        };
        const stillMoved = (filePath) => {
            for (const r of leftBehind) {
                if (!r.missing && preMigration(r.oldPath) === filePath)
                    return { where: whereNow(r.at), reason: 'its rename was not reversed' };
            }
            for (const r of leftBehind) {
                if (!r.missing && filePath.startsWith(r.oldPath + node_path_1.default.sep))
                    return { where: r.newPath + filePath.slice(r.oldPath.length), reason: 'its directory was not moved back' }; // allow-handrolled-containment: maps a snapshot key under a renamed directory to where that directory is; not a containment decision
            }
            return null;
        };
        const readNow = (filePath) => {
            try {
                if (filePath === stateMdPath) {
                    const bytes = (0, shell_command_projection_cjs_1.platformReadBytesSync)(filePath);
                    return bytes === null ? { current: null, readFailure: 'removed' } : { current: bytes, readFailure: null };
                }
                return { current: node_fs_1.default.readFileSync(filePath), readFailure: null };
            }
            catch (readErr) {
                const code = readErr.code;
                return { current: null, readFailure: code === 'ENOENT' ? 'removed' : `unreadable (${code ?? 'unknown'})` };
            }
        };
        const holdsBackup = (filePath, backup) => {
            const { current, readFailure } = readNow(filePath);
            return backup.existed ? current !== null && current.equals(backup.content) : readFailure === 'removed';
        };
        for (const [filePath, backup] of fileBackups) {
            if (backup.existed && filePath === stateMdPath) {
                // #5120: STATE.md is checked and restored under the STATE.md lock through the seam's byte-exact restore
                // primitive (platformRestoreFileSync, #5831; ADR-3408 Amendment 4). It is restored only while it holds the
                // bytes this migration wrote, read back under the lock when it wrote them (onWritten); the outcome is decided
                // inside the lock (#5120).
                let outcome = 'failed';
                try {
                    withStateLock(stateMdPath, () => {
                        const { current, readFailure } = readNow(stateMdPath);
                        if (current !== null && current.equals(backup.content)) {
                            outcome = 'restored';
                            return;
                        }
                        const written = stateMdWrittenBytes;
                        if (current === null || written === null || !current.equals(written)) {
                            outcome = 'asFound';
                            notRestored.push(`STATE.md (${readFailure ?? (written === null ? 'unverified' : 'modified')})`);
                            return;
                        }
                        (0, shell_command_projection_cjs_1.platformRestoreFileSync)(stateMdPath, backup.content);
                        outcome = 'restored';
                    });
                }
                catch { /* outcome stays failed */ }
                if (outcome === 'failed')
                    restoreFailed.push('STATE.md (the restore failed)');
                continue;
            }
            const movedTo = stillMoved(filePath);
            if (movedTo !== null) {
                restoreFailed.push(`${planningName(movedTo.where)} (${movedTo.reason})`);
                continue;
            }
            if (holdsBackup(filePath, backup))
                continue;
            const restore = () => {
                const { current, readFailure } = readNow(filePath);
                const wrote = migrationWrote.get(filePath);
                const torn = writeInFlight.has(filePath);
                if (!torn && (current === null || wrote === undefined || !current.equals(wrote))) {
                    notRestored.push(`${planningName(filePath)} (${readFailure ?? 'modified'})`);
                    return;
                }
                try {
                    if (backup.existed)
                        node_fs_1.default.writeFileSync(filePath, backup.content);
                    else if (node_fs_1.default.existsSync(filePath))
                        node_fs_1.default.unlinkSync(filePath);
                }
                catch { /* checked below */ }
                if (!holdsBackup(filePath, backup))
                    restoreFailed.push(`${planningName(filePath)} (the restore failed)`);
            };
            // #7517: config.json is checked and restored under its file lock, as it was written. Step 4 has released
            // the lock by the time its error arrives here.
            if (filePath !== configPath) {
                restore();
                continue;
            }
            try {
                planningWorkspace.withConfigFileLock(configPath, restore);
            }
            catch {
                restoreFailed.push(`${planningName(filePath)} (the restore failed)`);
            }
        }
        const conflicts = (notRestored.length > 0
            ? `. NOT restored (changed by another writer after the migration wrote them, left as found): ${notRestored.join(', ')}`
            : '') + (restoreFailed.length > 0
            ? `. NOT restored: ${restoreFailed.join(', ')}`
            : '') + (notReversed.length > 0
            ? `. Renames NOT reversed: ${notReversed.join(', ')}`
            : '');
        throw new Error(`Migration failed and rolled back: ${err.message}${conflicts}`);
    }
    return { applied: true, renamedDirs, editedFiles };
}
module.exports = {
    computeMigrationPlan,
    applyMigration,
    computeDependsOnRewrites,
    // #4698 review round 28 precedent (ADR-1508): exported solely so the property
    // test drives the REAL roadmap transform `applyMigration` writes through —
    // which is now a composition of sectionizer seams (`updateHeading`,
    // `updateBullet`), not a line-indexer of its own. Not a new production seam.
    rewriteRoadmapLines,
};
