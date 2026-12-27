'use strict';

// /gsd-audit-milestone takes each phase's verification verdict from its owner, `verification.status` (#6812). Step 2
// reads the owner once per phase, with a hard stop on a failure, and takes the status and the next step from that one
// answer, so they describe the same files; it lists the owner's closed set (VERIFICATION_STATUS). `VERIFICATION` and
// `VERIFICATION_STATUS` are each assigned by those reads alone, and nothing in the workflow reads the report's own status
// (a `Status: passed` bullet or a `frontmatter.get --field status`). The step 5d matrix keys every row on a member of
// that set and has a row for each, with the verdict the matrix fixes for the members whose verdict depends on nothing
// else, and only a member that completes the phase (`verificationCompletesPhase`) gives satisfied: `passed`, and
// #6943's `skipped` (ADR-3180 Amendment 12), which has no report, so only where its SUMMARY lists the requirement; under
// `passed`, a `? NEEDS HUMAN` requirement row gives partial, with no catch-all `passed` row above it. The output schema's
// `verification_status` lists the same set plus the audit's own `orphaned`. The set is read from the owner, so a member
// it gains or loses is a finding here until the workflow follows. #6978: step 2 resolves each phase with
// `find-phase --milestone "v${VERSION#v}"`, stopping on a failure, so the phase-lookup owner scopes the answer to the
// audited milestone; step 2 does not filter that answer by matching PHASE_DIR against a milestone archive itself.

const { loadLib } = require('./lib/load-lib.cjs');

const WORKFLOW = 'gsd-core/workflows/audit-milestone.md';
const OWNER = 'gsd-core/bin/lib/verification.cjs';
const TABLE = 'gsd-core/bin/lib/markdown-table.cjs';

// The one owner read of a phase, stopping on a failure, and the read of its answer's `field` into `name`, stopping on a
// failure.
const OWNER_READ = /^VERIFICATION=\$\(gsd_run query verification\.status "[^"\n]+" \$\{GSD_WS:\+--ws=\$\{GSD_WS##\* \}\}\) \|\| \{ [^\n]*exit 1; \}$/m;
const OWNER_CALL = /gsd_run query verification\.status\b/g;
// #6978: the phase lookup, scoped to the audited milestone (its version as the quoted v-prefixed `VERSION`), stopping
// on a failure; and a filter of its answer by archive (a `case` on PHASE_DIR, or a milestone-archive glob).
const FIND_READ = /^FOUND=\$\(gsd_run query find-phase [^\n]*--milestone "v\$\{VERSION#v\}"[^\n]*\) \|\| \{ [^\n]*exit 1; \}$/m;
const ARCHIVE_FILTER = /\bcase "?\$\{?PHASE_DIR\}?"? in\b|\*\/milestones\/v/;
const fieldRead = (name, field) => new RegExp(`^${name}=\\$\\(_gsd_field "\\$VERIFICATION" ${field}\\) \\|\\| \\{ [^\\n]*exit 1; \\}$`, 'm');
const STATUS_READ = fieldRead('VERIFICATION_STATUS', 'status');
const NEXT_READS = [fieldRead('NEXT_ACTION', 'next_action'), fieldRead('NEXT_COMMAND', 'next_command')];
// Reads of the report's own status: a status bullet (bold or not) naming a status (quoted or not), or a frontmatter read
// of the field.
const RAW_STATUS_BULLET = /^[ \t]*[-*][ \t]+(?:\*\*)?Status(?::\*\*|\*\*:|:)[ \t]*[`"']?(?:passed|gaps_found)\b/im;
const RAW_STATUS_QUERY = /frontmatter\.get\b[^\n]*--field[ =]status\b/;
// The audit's own marker for a requirement no phase verified (step 5e), the one schema value outside the owner's set.
const ORPHANED = 'orphaned';
// The requirement rows of a `passed` report that override the report's status, with the verdict each gives.
const REPORT_ROWS = { '? NEEDS HUMAN': 'partial' };
// The catch-all Report Row cells: `any`, and `other` (any Status not named above it), so a `passed` row with one of them
// above a named report row catches that row first.
const CATCH_ALL = ['any', 'other'];

// The final verdict of a row: the bold word its last cell starts with.
const verdictOf = (row) => (/^\*\*([a-z]+)\*\*/.exec(row[row.length - 1]) || [])[1];

// The difference between two lists read as sets, or true when they hold the same values.
function sameSet(found, expected) {
  const extra = found.filter((value) => !expected.includes(value));
  const absent = expected.filter((value) => !found.includes(value));
  if (extra.length === 0 && absent.length === 0) return true;
  return [absent.length > 0 ? `missing ${absent.join(', ')}` : '', extra.length > 0 ? `not in the set: ${extra.join(', ')}` : '']
    .filter(Boolean)
    .join('; ');
}

// The 5d matrix body rows as cells with backticks dropped: the rows after its delimiter row (the header and the
// delimiter are not keyed on a status). A table without a delimiter row has no body rows.
function matrixRows(text, { splitTableRow, isDelimiterRow }) {
  const rows = text
    .split('\n')
    .filter((line) => /^\|.*\|$/.test(line.trim()))
    .map((line) => splitTableRow(line).map((cell) => cell.replace(/`/g, '')));
  const delimiter = rows.findIndex(isDelimiterRow);
  return delimiter === -1 ? [] : rows.slice(delimiter + 1);
}

// The problems of the matrix rows against the owner's set `S`; `completes` is the owner's completion predicate.
function matrixProblems(rows, S, completes = (status) => status === S.PASSED) {
  const members = Object.values(S);
  // The members whose requirement verdict is fixed by the status alone; `passed`, `missing` and `skipped` also
  // depend on the report row or SUMMARY.
  const fixed = {
    [S.GAPS_FOUND]: 'unsatisfied',
    [S.HUMAN_NEEDED]: 'partial',
    [S.STALE]: 'partial',
    [S.UNPARSEABLE]: 'unsatisfied',
    [S.PHASE_DIR_NOT_FOUND]: 'unsatisfied',
  };
  const problems = [];
  for (const row of rows) {
    if (!members.includes(row[0])) problems.push(`row keyed on ${row[0]}, outside the set`);
    else if (verdictOf(row) !== 'satisfied') continue;
    else if (!completes(row[0])) problems.push(`a ${row[0]} row gives satisfied`);
    // A completing member other than passed has no report: its SUMMARY is the only evidence (#6943).
    else if (row[0] !== S.PASSED && row[2] !== 'listed') problems.push(`a ${row[0]} row gives satisfied without its SUMMARY listing the requirement`);
  }
  for (const m of members) {
    const own = rows.filter((row) => row[0] === m);
    if (own.length === 0) problems.push(`no row for ${m}`);
    else if (fixed[m] && own.some((row) => verdictOf(row) !== fixed[m])) problems.push(`${m} must give ${fixed[m]}`);
  }
  for (const [reportRow, verdict] of Object.entries(REPORT_ROWS)) {
    const at = rows.findIndex((row) => row[0] === S.PASSED && row[1] === reportRow);
    if (at === -1) problems.push(`no ${S.PASSED} row for a ${reportRow} requirement`);
    else if (verdictOf(rows[at]) !== verdict) problems.push(`a ${reportRow} requirement under ${S.PASSED} must give ${verdict}`);
    else if (rows.slice(0, at).some((row) => row[0] === S.PASSED && CATCH_ALL.includes(row[1]))) {
      problems.push(`a catch-all ${S.PASSED} row above the ${reportRow} row catches it first`);
    }
  }
  return problems;
}

// The contract with the owner and the table splitter loaded through the given loaders: a library that cannot be
// loaded is one finding naming it, and the workflow is not read.
function buildCheck({
  loadOwner = () => require('../../../gsd-core/bin/lib/verification.cjs'),
  loadTable = () => require('../../../gsd-core/bin/lib/markdown-table.cjs'),
} = {}) {
  return function check(ctx) {
    const owner = loadLib(loadOwner, OWNER);
    const table = loadLib(loadTable, TABLE);
    if (owner.error) ctx.fail(OWNER, owner.error);
    if (table.error) ctx.fail(TABLE, table.error);
    if (owner.error || table.error) return;
    const S = owner.lib.VERIFICATION_STATUS;
    const members = Object.values(S);
    const doc = ctx.doc(WORKFLOW);

    doc
      .slice('## 2. Read All Phase Verifications', '## 3. ')
      .has(FIND_READ, 'step 2 must resolve each phase with find-phase --milestone "v${VERSION#v}", stopping on a failure')
      .lacks(ARCHIVE_FILTER, "step 2 must not filter find-phase's answer by milestone archive; --milestone scopes it")
      .has(OWNER_READ, 'step 2 must read each phase from verification.status into VERIFICATION, stopping on a failure')
      .has(STATUS_READ, "step 2 must take the status from the owner's answer, stopping on a failure")
      .has(NEXT_READS[0], "step 2 must take next_action from the owner's answer, stopping on a failure")
      .has(NEXT_READS[1], "step 2 must take next_command from the owner's answer, stopping on a failure")
      .satisfies((text) => {
        const line = /^`VERIFICATION_STATUS` is one of ([^.\n]*)\./m.exec(text);
        if (!line) return 'no "`VERIFICATION_STATUS` is one of" line';
        return sameSet([...line[1].matchAll(/`([^`]+)`/g)].map((m) => m[1]), members);
      }, "step 2 must list exactly the owner's closed set");

    doc.slice('### 5d. Status Determination Matrix', '### 5e.').satisfies((text) => {
      const problems = matrixProblems(matrixRows(text, table.lib), S, owner.lib.verificationCompletesPhase);
      return problems.length === 0 || problems.join('; ');
    }, "the 5d matrix must key every row on the owner's closed set, with a row per member and the passed report rows");

    doc
      .lacks(RAW_STATUS_BULLET, "the workflow must not read the report's own Status line")
      .lacks(RAW_STATUS_QUERY, "the workflow must not read the report's own status field")
      .satisfies((text) => {
        // No assignment or call at all is step 2's finding (the read is gone).
        const counts = [
          ['VERIFICATION is assigned', /\bVERIFICATION=/g],
          ['VERIFICATION_STATUS is assigned', /\bVERIFICATION_STATUS=/g],
          ['verification.status is called', OWNER_CALL],
        ].map(([what, pattern]) => [what, (text.match(pattern) || []).length]);
        const over = counts.filter(([, count]) => count > 1).map(([what, count]) => `${what} ${count} times`);
        return over.length === 0 || over.join('; ');
      }, 'the owner must be read once per phase, and VERIFICATION and VERIFICATION_STATUS assigned by step 2 alone')
      .satisfies((text) => {
        const line = /^ *verification_status: "([^"\n]*)"$/m.exec(text);
        if (!line) return 'no verification_status line';
        return sameSet(line[1].split('|').map((value) => value.trim()), [...members, ORPHANED]);
      }, "the schema's verification_status must list exactly the owner's closed set and orphaned");
  };
}

module.exports = {
  id: 'audit-milestone-verification-owner',
  issue: '#6812',
  walkers: { matrixRows, matrixProblems, sameSet, buildCheck },
  check: buildCheck(),
};
