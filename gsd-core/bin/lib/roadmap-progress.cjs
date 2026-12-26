"use strict";
/**
 * Roadmap Progress Module (#5761, Phase 1 of epic #5692): the single owner of
 * "which table is this ROADMAP's Progress table, and what is its milestone
 * slice".
 *
 * Before this module the question was answered by six locators/scopers that
 * disagreed on `## Progress Tracker`, on a `## Progress` inside a fenced block,
 * and on the headingless fallback. Every READER now asks `locateRoadmapProgress`
 * (or, for the "does this span hold the Progress section" probe,
 * `findProgressSection`); a second hand-written `## Progress` regex or
 * table-locating call in a reader is the DEFECT.GENERATIVE-FIX shape.
 *
 * The rule, defined once:
 *   - The Progress section is the first level-2 ATX heading, outside fenced
 *     code, whose text starts with the word `Progress` (`## Progress`,
 *     `## Progress Tracker`). It runs to the next level-1/2 heading outside
 *     fenced code.
 *   - The table is the first table in that section whose header is a SUPERSET
 *     of the requested column set (ADR-2143 §3: addressed by NAME, never
 *     ordinal). A section with no matching table yields no table; it does not
 *     fall through to the rest of the document (#2012 decoy avoidance).
 *   - A document with no Progress heading is scanned whole (a headingless
 *     milestone slice, #1445, keeps resolving).
 *   - Two readers had a wider pre-owner reach and ask for it by name, so the
 *     rule stays single (#5692: no behavior change for existing ROADMAP.md
 *     files): `levels: [1, 2]` for the archive-span probe, which always took a
 *     level-1 `# Progress`, and `sectionMiss: 'document'` for the workstream
 *     inventory, which always read a table outside a table-less section.
 *   - The milestone slice (#5165): when the caller names a milestone and the
 *     table carries a `Milestone` column, only that milestone's rows.
 *
 * The writers (`roadmap.cts` update-plan-progress / phase add, `phase.cts`
 * complete / remove) cut their slice with `editRoadmapProgress` (#5762), the
 * write side of the same rule, so a writer edits only the section the readers
 * read. `phase.cts`'s `cmdPhaseComplete` already-complete check still slices
 * the Milestone column itself, with a blank-milestone-matches-nothing rule this
 * owner deliberately does not share.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.PHASE_CELL_LEAD_SRC = void 0;
exports.isProgressHeadingTitle = isProgressHeadingTitle;
exports.normalizeMilestoneToken = normalizeMilestoneToken;
exports.milestoneCellRelation = milestoneCellRelation;
exports.milestoneRowMatch = milestoneRowMatch;
exports.customPhaseIdTest = customPhaseIdTest;
exports.milestoneVersionOf = milestoneVersionOf;
exports.parseProgressPhaseCell = parseProgressPhaseCell;
exports.progressPhaseCellRe = progressPhaseCellRe;
exports.progressRowPhaseId = progressRowPhaseId;
exports.findProgressSection = findProgressSection;
exports.editRoadmapProgress = editRoadmapProgress;
exports.progressSections = progressSections;
exports.roadmapProgressTables = roadmapProgressTables;
exports.milestoneProgressSection = milestoneProgressSection;
exports.milestoneProgressSource = milestoneProgressSource;
exports.locateRoadmapProgress = locateRoadmapProgress;
const markdown_table_cjs_1 = require("./markdown-table.cjs");
const markdown_sectionizer_cjs_1 = require("./markdown-sectionizer.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6643: phase-id.cjs is an export= CommonJS module
const phaseIdMod = require("./phase-id.cjs");
/** The `phase_id_convention` whose phase id carries one `-NN` segment (`3-01`, #5626). */
const MILESTONE_PREFIXED_CONVENTION = 'milestone-prefixed';
/** The canonical column set both RoadmapProgress variants carry. */
const CANONICAL_COLUMNS = ['Phase', 'Plans Complete', 'Status', 'Completed'];
/**
 * The ONE textual expression of "this heading is titled Progress": the title
 * starts with the word `Progress`, any suffix admitted (`Progress`,
 * `Progress Tracker`, `Progress (v2.1)`), case-insensitive. `findProgressSection`
 * adds the level-2 anchor; the bracket writers (`phase.cts`) reuse the title
 * test at their own levels (#4304).
 */
function isProgressHeadingTitle(text) {
    return /^Progress\b/i.test(text.trim());
}
/**
 * #5165: a milestone token compared by identity, not spelling — `v1.1`, `V1.1`
 * and ` 1.1 ` name one milestone. A hand-decorated Progress cell
 * (`**v1.1**`, `` `v1.1` ``, `v1.1 (current)`) still names its first
 * whitespace-separated token. Absent/blank tokens normalize to `''`.
 */
function normalizeMilestoneToken(value) {
    // `[v1.1](ROADMAP.md#v11)` names its link text.
    const unlinked = (milestoneVersionOf(value) ?? '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
    const first = unlinked.split(/\s+/)[0] ?? '';
    return first.replace(/^[*_`]+|[*_`:,;]+$/g, '').replace(/^v/i, '').toLowerCase();
}
/**
 * `v`, digits and dots, then the suffix (`-A`, `-beta`, `rc.1.2`, `-2024.1`); no part of a token matches on its own. A
 * suffix ends before another `v` version. A `-` or `_` and a number of up to three digits right after the digits is the
 * end of a range (`v3-4`, `v3.0-4.0`), not a suffix.
 */
const V_VERSION_RE = /(?<![A-Za-z0-9.])v(\d+(?:\.\d+)*)((?:[A-Za-z0-9]|(?![-_](?<=v[\d.]+[-_])\d{1,3}(?:\.\d+)*(?![A-Za-z0-9_]))[-+._](?!v\d)(?=[A-Za-z0-9]))*)/gi;
/** The other end of a range (`-v5.0`, `-4`, ` - 4.0`, ` to v5.0`), read where the version before it ends. */
const RANGE_END_RE = /(?:[-_–—]|[ \t]*[-–—][ \t]*(?=v)|[ \t]+(?:[-–—]|to)[ \t]+(?=v|\d+\.\d))v?(\d{1,3}(?:\.\d+)*)(?![A-Za-z0-9_])/iy;
function milestoneVersion(digits, suffix) {
    const parts = digits.split('.').map(Number);
    const numbers = parts.join('.');
    while (parts.length > 1 && parts.at(-1) === 0)
        parts.pop();
    const base = parts.join('.');
    // `v4` equals `v4.0` only when neither has a suffix.
    const tail = suffix.toLowerCase();
    return { id: tail === '' ? base : `${numbers}${tail}`, base, suffix: tail };
}
/** A value with HTML tags and link urls taken out, and what is left of it once bold, backticks and brackets go too. */
function readableMilestoneValue(value) {
    // An unclosed `](` is matched once, to the end, and kept: a run of them is not rescanned from each.
    const text = value.replace(/<[^<>]*>/g, ' ').replace(/\]\([^)]*(\))?/g, (link, close) => (close === undefined ? link : ']'));
    return { text, whole: text.replace(/[*_`~[\]]/g, '').trim() };
}
/**
 * The versions a `Milestone` value holds (every `v` token, else the whole value when it is a dotted number, `3.0`) and
 * the ranges among them, each as its two ends.
 */
function milestoneVersionsIn(value) {
    const { text, whole } = readableMilestoneValue(value);
    // Emphasis underscores are not part of a token, and would hide the `v` behind them (`__v3.0__`).
    const bare = text.replace(/(?<![A-Za-z0-9])_+|_+(?![A-Za-z0-9])/g, ' ');
    const named = [];
    const ranges = [];
    for (const m of bare.matchAll(V_VERSION_RE)) {
        const start = milestoneVersion(m[1], m[2]);
        named.push(start);
        RANGE_END_RE.lastIndex = m.index + m[0].length;
        for (let end = RANGE_END_RE.exec(bare); end !== null; end = RANGE_END_RE.exec(bare)) {
            const other = milestoneVersion(end[1], '');
            named.push(other);
            ranges.push([start.base, other.base]);
        }
    }
    if (named.length === 0 && /^\d+(?:\.\d+)+$/.test(whole))
        named.push(milestoneVersion(whole, ''));
    return { named, ranges };
}
/** Numeric order of two version bases (`4` < `4.1` < `10`). */
function compareVersionBases(a, b) {
    const x = a.split('.').map(Number);
    const y = b.split('.').map(Number);
    for (let n = 0; n < Math.max(x.length, y.length); n++) {
        const d = (x[n] ?? 0) - (y[n] ?? 0);
        if (d !== 0)
            return d;
    }
    return 0;
}
/**
 * #6643: which milestone a Progress row's `Milestone` cell names, seen from `current`: `this` one, an `other` one (only a
 * cell that clearly holds a different version), or none it can be told apart by (`unnamed`: empty, `-`, `Core`, `M4`,
 * `4.5 weeks`, or the current number with a suffix on one side only, `v8.0` from `v8.0-B`).
 */
function milestoneCellRelation(cell, current) {
    const [want] = milestoneVersionsIn(current).named;
    if (want === undefined) {
        const token = normalizeMilestoneToken(cell);
        return token !== '' && token === normalizeMilestoneToken(current) ? 'this' : 'unnamed';
    }
    const { named, ranges } = milestoneVersionsIn(cell ?? '');
    // A range also covers the milestones between its ends.
    if (named.some((v) => v.id === want.id)
        || ranges.some(([from, to]) => compareVersionBases(from, want.base) < 0 && compareVersionBases(want.base, to) < 0))
        return 'this';
    if (named.length === 0) {
        // A lone integer (`4`) is read only as the current milestone's own number, never as another's.
        const { whole } = readableMilestoneValue(cell ?? '');
        return want.suffix === '' && /^\d+$/.test(whole) && milestoneVersion(whole, '').id === want.id ? 'this' : 'unnamed';
    }
    return named.some((v) => v.base === want.base && (v.suffix === '' || want.suffix === '' || v.suffix === want.suffix))
        ? 'unnamed'
        : 'other';
}
/**
 * #6643: the one row match of the writers (`phase complete`, `phase remove`, `roadmap update-plan-progress`), for the
 * rows `isPhaseRow` picks in `text`. A row that names `milestone` is the phase's row alone; else every row that does not
 * clearly name another milestone. With the milestone unknown, two rows of a `Milestone` table cannot be told apart:
 * none matches and `ambiguous` is set.
 */
function milestoneRowMatch(text, isPhaseRow, milestone) {
    const found = [];
    (0, markdown_table_cjs_1.updateTableCell)(text, (row) => {
        if (isPhaseRow(row))
            found.push({ ...row });
        return false;
    }, 'Phase', (current) => current);
    if (milestone === null) {
        const ambiguous = found.filter((row) => row['Milestone'] !== undefined).length > 1;
        return { match: ambiguous ? () => false : isPhaseRow, ambiguous };
    }
    const relation = (row) => milestoneCellRelation(row['Milestone'], milestone);
    const named = found.some((row) => relation(row) === 'this');
    return {
        match: (row) => isPhaseRow(row) && (named ? relation(row) === 'this' : relation(row) !== 'other'),
        ambiguous: false,
    };
}
/**
 * #6643: whether a digit-led cell such as `2FA` or `01-setup` is a custom phase id: the project names its phases that
 * way (`phase_naming: custom`), or a phase heading of `roadmap` declares the id.
 */
function customPhaseIdTest(roadmap, phaseNaming) {
    if (typeof phaseNaming === 'string' && phaseNaming.toLowerCase() === 'custom')
        return () => true;
    const declared = new Set((0, markdown_sectionizer_cjs_1.tokenizeHeadings)(roadmap).flatMap((h) => {
        const m = /^(?:\[[^\]]*\][ \t]*)?Phase[ \t]+([\w-]+)/i.exec(h.text.trim());
        return m === null ? [] : [m[1].toLowerCase()];
    }));
    return (id) => declared.has(id.toLowerCase());
}
/**
 * #5165: a STATE.md `milestone:` frontmatter value as a trimmed version string,
 * or null when it is absent, blank or not scalar text.
 */
function milestoneVersionOf(value) {
    if (typeof value !== 'string' && typeof value !== 'number')
        return null;
    const text = String(value).trim();
    return text === '' ? null : text;
}
// ─── Phase cell grammar (#6643) ──────────────────────────────────────────────
// The ONE definition of how a Progress-table `Phase` cell spells a phase: `N`, `N.`, `N:`, `Phase N`,
// `Phase N.`, `Phase N:` (a decimal id such as `3.1` or a letter-suffixed one such as `3A` is one id), each
// optionally followed by the phase's name (a joining dash is not part of it). The id is the phase-id owner's
// token grammar for the project's convention and is matched whole, so `3` is not `30`, not `3.1` and not `3A`.
// Readers (state.json phases, the progress percent, `roadmap analyze`, the workstream inventory) and writers (`phase complete`, `roadmap update-plan-progress`, the order scan
// of `phase add`/`insert`/`complete`) all go through the helpers below, so the writer that accepts a spelling
// can never be one the readers do not count. The one difference: the writers refuse a word-prefixed cell (`Phase 3`).
/** The optional `Phase ` word a hand-written cell puts before the id. */
const PHASE_CELL_WORD_SRC = 'Phase[ \\t]+';
/** An optional `.` or `:` after the id; the id must then end the cell or be followed by whitespace. */
const PHASE_CELL_SEPARATOR_SRC = '[.:]?(?=\\s|$)';
// The id is the phase-id owner's token grammar for the project's convention (`phaseNumberTokenSource`: `3`, `3A`, `3.1`,
// and under `milestone-prefixed` one `-NN` segment, `3-01`), so a cell the id owner calls a phase id is one here.
// The writers' row finder (`progressPhaseCellRe`) uses the same decoration strip and separator.
const phaseCellParseRe = (convention) => new RegExp(`^(?:${PHASE_CELL_WORD_SRC})?(${phaseIdMod.phaseNumberTokenSource(convention)})${PHASE_CELL_SEPARATOR_SRC}\\s*([\\s\\S]*)$`, 'i');
const PHASE_CELL_PARSE_RE = phaseCellParseRe(null);
const PHASE_CELL_MILESTONE_PARSE_RE = phaseCellParseRe(MILESTONE_PREFIXED_CONVENTION);
// A `phase_naming: custom` id that starts with a digit and carries a letter (`2FA`, `7B-2`; valid per docs/reference/custom-phase-ids.md)
// is not in the numeric grammar above. It must end on a word character and hold a letter, so a numeric spelling the grammar
// refuses (`3-01` under the default convention, `3-`, `3)`) stays refused. `isCustomId` says whether the project has the id.
const PHASE_CELL_DIGIT_CUSTOM_PARSE_RE = new RegExp(`^(?:${PHASE_CELL_WORD_SRC})?(\\d(?=[\\w-]*[A-Za-z])[\\w-]{0,62}\\w)${PHASE_CELL_SEPARATOR_SRC}\\s*([\\s\\S]*)$`, 'i');
// The readers' `leadingInteger` fallback, the read the state contract had before the grammar: a digit-led cell is that
// number followed by its name (`3) C`, `3—C`, `01-setup`; `3-01. C` under a convention without `-NN` ids is phase 3, #5626).
const PHASE_CELL_LEADING_PARSE_RE = /^(\d+(?:\.\d+)*)(?:\s*[.:)–—-])?\s*([\s\S]*)$/;
const PHASE_CELL_LEADING_MILESTONE_PARSE_RE = /^(\d+(?:-\d+)?(?:\.\d+)*)(?:\s*[.:)–—-])?\s*([\s\S]*)$/;
/** A dash, en dash or em dash (and the space after it) joining the id to the name: `3 - X`, `3 – X`, `Phase 3 — notes`. */
const PHASE_CELL_NAME_DASH_RE = /^[-–—]\s*/;
// A hand-decorated cell (`**3.** C`, `**Phase 3:** C`, `~~3. C~~`, `[3. C](#p3)`) names the same phase as its bare
// spelling (the way workstream-inventory's prose reader and `normalizeMilestoneToken` already read decoration).
/** Stands for an empty or whitespace-only link while the cell is stripped; the strip removes any `\u0001` the cell itself holds first, so only a link can leave one. */
const EMPTY_LINK_MARK = '\u0001';
/**
 * The cell without markdown decoration: link wrappers `[text](url)` reduced to their text, `**`/`__`/`~~`
 * dropped, and a single `*`/`_` emphasis mark dropped at the start or right after the id's `.`/`:`/digit.
 */
function stripPhaseCellDecoration(cell) {
    return cell
        .trim()
        .replace(/\u0001/g, '')
        // Neither the link text nor the url may contain a bracket/paren opener, so a run of `[` or `[a](` is scanned once, not once per start.
        // A link whose text is only whitespace is an empty link (`[ ](z)3` is `3`, `3[\t](z)` is `3`). Between an id and the word
        // that follows it, it is a separator (`3[ ](#p3)Three` is `3 Three`, not the id `3Three`).
        .replace(/\[([^\][]*)\]\(([^()]*)\)/g, (_link, text) => (text.trim() === '' ? EMPTY_LINK_MARK : text))
        .replace(/\*\*|__|~~/g, '')
        // Read as that separator once the `**`/`__`/`~~` pairs are gone, so a pair beside the link does not block it (`3[ ](z)**X**`,
        // `**3**[ ](z)X`, `3**[ ](z)X`): only after a digit, a letter (not `_`) or `.`/`:` that is not the `Phase` word, and before a word
        // character that is not `_`, so a single `*`/`_` or a bracket beside the link is left to the steps below (`3*[ ](z)X` and `3_[ ](z)X` read as
        // `3*X` and `3_X`, `3[ ](z)_X` as `3_X`, as their bare spellings do).
        .replace(/(?<=[^\W_]|[.:])(?<!\bPhase)\u0001+(?=[^\W_])/gi, ' ')
        .replace(/\u0001+/g, '')
        // `*` cannot be part of an id, so a single one between a number (`3`, `3.1`, `3-01`) and the letter that follows is decoration or a
        // separator: `3*X` reads as phase 3 named `X`. `_` can be part of a custom id, so it stays: `3_X` is its own id, not phase 3.
        .replace(/^((?:Phase[ \t]+)?\d+(?:[.-]\d+)*)\*(?=[A-Za-z])/i, '$1 ')
        // A mark pair around an id that opens the cell (`_2FA_ N`, `_2FA._ N`) goes as a pair, so the closing one is not left on the id.
        .replace(/^([*_])(\d(?:[\w.-]*[A-Za-z0-9])?)([.:]?)\1(?=[.:]?(?:\s|$))/, '$2$3')
        .replace(/^[*_]+/, '')
        .replace(/(?<=[\d.:])[*_]+(?=\s|$)/g, '')
        .trim();
}
/**
 * The id and name in a Progress `Phase` cell; null when the cell is not one of the accepted spellings. The name
 * is what follows the id without the dash that joins them (`3 - X`, `3 – X`, `Phase 3 — notes` all name `X` / `notes`).
 */
function parseProgressPhaseCell(cell, options = {}) {
    const prefixed = options.convention === MILESTONE_PREFIXED_CONVENTION;
    const stripped = stripPhaseCellDecoration(cell);
    const custom = PHASE_CELL_DIGIT_CUSTOM_PARSE_RE.exec(stripped);
    const m = (prefixed ? PHASE_CELL_MILESTONE_PARSE_RE : PHASE_CELL_PARSE_RE).exec(stripped)
        ?? (custom !== null && (options.isCustomId?.(custom[1]) ?? true) ? custom : null)
        ?? (options.leadingInteger === true ? (prefixed ? PHASE_CELL_LEADING_MILESTONE_PARSE_RE : PHASE_CELL_LEADING_PARSE_RE).exec(stripped) : null);
    return m === null ? null : { id: m[1], name: m[2].replace(PHASE_CELL_NAME_DASH_RE, '').trim() };
}
// What precedes the id in a cell the parser names a phase, as one regex over the RAW cell. The renumberer (`phase remove`) shares it to
// find where the id starts. The parser's pipeline (`stripPhaseCellDecoration`), and what the regex mirrors:
//   - a whole link `[text](url)` (text without brackets, url without parentheses) is its text, and nothing else with a `[` or `]` is read;
//   - `**`, `__`, `~~` pairs are dropped wherever they sit; a lone `~` is never dropped;
//   - a run of `*`/`_` at the very start is dropped (`*3`).
// Every loop below starts on a character no sibling alternative starts with (`~~`, `[*_]`, `\\*\\*`, `__`, `[`), so a run of
// decoration has one way to match and a failing cell backtracks once per character, not once per split of the run.
/**
 * What the reader drops before the id when a link is involved: a `[` that opens a whole link (`[text](url)`: the text holds no
 * bracket, and the url closes it), an empty link `[](url)`, and the space between decoration and such an opener (`* [3](x)`).
 * A bare `[`, a `[3]` and a `[[3](x)` are not read.
 */
const PHASE_CELL_LINK_OPEN_SRC = '(?:\\[\\s*\\]\\([^()]*\\)|\\[(?=[^\\][]*\\]\\([^()]*\\)))';
const PHASE_CELL_LINK_GAP_SRC = '[ \\t]+(?=\\[)';
/** The regex source of what precedes the id in a cell the writers find: leading decoration and link openers, never the `Phase` word. */
exports.PHASE_CELL_LEAD_SRC = `(?:~~|[*_]|${PHASE_CELL_LINK_OPEN_SRC}|${PHASE_CELL_LINK_GAP_SRC})*[ \\t]*`;
/**
 * A matcher for the cell of the phase whose id has regex source `idSource` (the writers' row finder; case-insensitive): the
 * parser's decoration strip and separator, with that id in place of the token grammar. A word-prefixed cell (`Phase 3`) is
 * deliberately not writable (#4247, #4947): readers count it, writers leave it as written.
 */
function progressPhaseCellRe(idSource) {
    const re = new RegExp(`^(${idSource})${PHASE_CELL_SEPARATOR_SRC}`, 'i');
    return { test: (cell) => re.test(stripPhaseCellDecoration(cell)) };
}
/** The phase id in the first cell of a raw Progress table line; null for a line that is not a phase row. */
function progressRowPhaseId(line, options = {}) {
    if (!line.trimStart().startsWith('|'))
        return null;
    return parseProgressPhaseCell((0, markdown_table_cjs_1.splitTableRow)(line)[0] ?? '', options)?.id ?? null;
}
/**
 * The Progress section of `content`: the first level-2 heading (`levels` widens
 * this) outside fenced code and HTML comments whose text starts with the word
 * `Progress`, up to the next level-1/2 heading. Null when there is no such heading.
 */
function findProgressSection(content, options = {}) {
    const headings = (0, markdown_sectionizer_cjs_1.tokenizeHeadings)(content);
    const { active, exclude, levels = [2] } = options;
    const hidden = content.includes('<!--') ? (0, markdown_table_cjs_1.hiddenLineStarts)(content) : null;
    const isProgress = (h) => levels.includes(h.level) && isProgressHeadingTitle(h.text) && !hidden?.has(h.offset) && !(exclude && exclude(h.offset));
    // #5553: with an active-milestone range, the first Progress heading INSIDE it wins over an
    // earlier one (a shipped plain section's own table); with none in range, the first overall.
    const inActive = active ? headings.findIndex((h) => isProgress(h) && h.offset >= active.start && h.offset < active.end) : -1;
    const index = inActive !== -1 ? inActive : headings.findIndex(isProgress);
    if (index === -1)
        return null;
    return (0, markdown_sectionizer_cjs_1.headingSliceRange)(content, headings, index, headings[index].level);
}
/**
 * The WRITE side of the same rule (#5762): run `edit` on the Progress section
 * `findProgressSection` locates and splice the result back byte-exact, so a
 * writer can only ever edit the section the readers read.
 *
 * A document with no Progress heading is what the readers scan whole;
 * `headingless: 'whole'` (default) gives `edit` that same whole document,
 * `'skip'` leaves it untouched (a destructive writer that must not guess a
 * table by column names alone).
 */
function editRoadmapProgress(content, edit, options = {}) {
    const section = findProgressSection(content, { active: options.active });
    if (!section)
        return options.headingless === 'skip' ? content : edit(content);
    return (0, markdown_sectionizer_cjs_1.editHeadingSlice)(content, section, edit);
}
/** Each level-2 Progress section of `roadmap` in document order; `at` is its heading's offset. */
function progressSections(roadmap) {
    return (0, markdown_sectionizer_cjs_1.tokenizeHeadings)(roadmap).filter((h) => h.level === 2 && isProgressHeadingTitle(h.text)).flatMap((h) => {
        const section = findProgressSection(roadmap, { exclude: (offset) => offset !== h.offset });
        return section ? [{ at: h.offset, text: roadmap.slice(section.start, section.end) }] : [];
    });
}
/** #6643: the Progress table of every such section (state.json lists the phases of all); else a headingless document's. */
function roadmapProgressTables(roadmap) {
    const sections = progressSections(roadmap);
    return (sections.length > 0 ? sections.map((s) => s.text) : [roadmap]).flatMap((text) => locateRoadmapProgress(text).table ?? []);
}
/**
 * #6643: the Progress section that counts for `milestone`, for the count reader (`milestoneProgressSource`) and the
 * writers (`progressWriteRange`): the first level-2 Progress section of `roadmap` whose table has a `Milestone` row
 * `names` accepts. The reader compares tokens (the rows it then counts); the writers pass `milestoneCellRelation`.
 * `at` is its heading's offset; null when no section has such a row.
 */
function milestoneProgressSection(roadmap, milestone, names = (cell) => normalizeMilestoneToken(cell) === normalizeMilestoneToken(milestone)) {
    if (normalizeMilestoneToken(milestone) === '')
        return null;
    return progressSections(roadmap).find(({ text }) => {
        const { table, rows } = locateRoadmapProgress(text);
        return table?.columns.includes('Milestone') === true && rows.some((row) => names(row['Milestone']));
    }) ?? null;
}
/**
 * #6920: the text a milestone's row count reads: `window` when it holds its own Progress table,
 * else `milestoneProgressSection`'s, else `window`.
 */
function milestoneProgressSource(roadmap, window, milestone) {
    if (locateRoadmapProgress(window).table !== null)
        return window;
    return milestoneProgressSection(roadmap, milestone)?.text ?? window;
}
/** Which table is the Progress table, and what is its milestone slice. */
function locateRoadmapProgress(content, options = {}) {
    const section = findProgressSection(content);
    const scoped = section ? content.slice(section.start, section.end) : content;
    // `sectionMiss: 'document'` widens each column set's probe from the section to the whole
    // document, set by set, so an earlier set found anywhere still beats a later set in the section.
    const widen = section !== null && options.sectionMiss === 'document';
    let table = null;
    for (const columns of options.columns ?? [CANONICAL_COLUMNS]) {
        table = (0, markdown_table_cjs_1.findTableWithColumns)(scoped, [...columns]) ?? (widen ? (0, markdown_table_cjs_1.findTableWithColumns)(content, [...columns]) : null);
        if (table)
            break;
    }
    if (!table)
        return { table: null, rows: [], section };
    const want = normalizeMilestoneToken(options.milestone);
    const rows = want !== '' && table.columns.includes('Milestone')
        ? table.rows.filter((r) => normalizeMilestoneToken(r['Milestone']) === want)
        : table.rows;
    return { table, rows, section };
}
