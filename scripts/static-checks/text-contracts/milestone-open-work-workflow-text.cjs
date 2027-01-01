'use strict';

// The workflow side of the #5482 close backstop: `milestone complete --confirm` refuses on a blocking ship:pre gate, so
// ship.md names the two gates the engine skips, complete-milestone.md previews the close and branches on the refusal reason,
// and audit-milestone step 5.6 lists the open work in the report. On the CLI side, the keys are pinned in
// tests/cli-surface-host-router-locks.test.cjs and the reason a real run returns in tests/milestone-archive.process.test.cjs.

const { isDeepStrictEqual } = require('node:util');
const { collectSection, extractFencedBlock, matchFenceDelimiter } = require('../../../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { splitLines } = require('../../../gsd-core/bin/lib/text-lines.cjs');
const { SHIP_MD_OWNED_GATE_CAPS, SHIP_GATE_WARNING_KIND } = require('../../../gsd-core/bin/lib/milestone.cjs');
const { codeSpans, openWorkStep, openWorkYamlFields, successCriteria } = require('./lib/audit-milestone-open-work-step.cjs');

const WOULD_REFUSE_FIELDS = ['cap_id', 'phase', 'reason', 'details', 'gate_message'];
// The keys of a skipped_phase gate_warnings entry that the audit maps to open_work keys, as one run of code spans of step 5.6.
const WARNING_KEYS = ['cap_id', 'detail', 'kind', 'phase'];
const MAPPING_SPANS = ['reason', 'kind', 'gate_message', 'detail', 'kind', 'details', 'null'];
// A result over 50,000 characters arrives as `@file:<path>` (src/io.cts output()), so both previews unwrap it.
const UNWRAP = 'if [[ "$PREVIEW" == @file:* ]]; then PREVIEW=$(cat "${PREVIEW#@file:}"); fi';
const PREFLIGHT = /milestone\.complete "v\[X\.Y\]" --dry-run --check-gates(?!.{0,200}--release-map)/;

function closePreflight(text) {
  const lines = splitLines(text);
  const at = (needle) => lines.findIndex((l) => l.includes(needle));
  const pre = lines.findIndex((l) => PREFLIGHT.test(l));
  const review = at('PROJECT_MD_REVIEW');
  if (pre < 0) return 'a milestone.complete --dry-run preflight line must exist';
  if (!(pre < at('If user chooses [A]'))) return 'the preflight must precede the acknowledge and Known Gaps writes';
  if (!(pre < review)) return 'the preflight must precede the PROJECT.md review';
  if (!(pre < at('complete-milestone/steps/release-map.md'))) return 'the preflight must precede the release-map tags';
  if (lines[pre + 1] !== UNWRAP) return 'the preflight must unwrap an @file: result';
  return lines.slice(pre, review).some((l) => l.includes('would_refuse')) || 'the preflight must read would_refuse';
}

// Every command line that closes a milestone must name the same workstream; prose mentions do not match.
const WS_TOKEN = '${GSD_WS:+--ws=${GSD_WS##* }}';
const SCOPED_CALL = /^\s{0,12}(?:[A-Z_]{1,30}=\$\(|if ! )?gsd_run query milestone[. ]complete\b/;
const SCOPED_CALL_COUNTS = {
  'gsd-core/workflows/complete-milestone.md': 3,
  'gsd-core/workflows/complete-milestone/steps/release-map.md': 1,
};

function refusalReason(text) {
  const line = splitLines(text).find((l) => l.includes('If the command fails with reason'));
  if (!line) return 'the close step must branch on the refusal reason';
  return /fails with reason `milestone_gate_blocked`/.test(line) && !/starting/.test(line) || `the line names another reason: ${line.slice(0, 80)}`;
}

function auditStep(md) {
  const step = openWorkStep(md);
  if (!step) return 'an audit step 5.6 must list open work';
  const spans = codeSpans(step);
  const fields = openWorkYamlFields(md);
  const missing = ['would_refuse', 'gaps_found', 'gaps.open_work', 'gate_warnings', ...Object.values(SHIP_GATE_WARNING_KIND), ...WARNING_KEYS, ...fields].filter((token) => !spans.includes(token));
  if (missing.length > 0) return `step 5.6 does not name ${missing.join(', ')}`;
  if (!isDeepStrictEqual(fields, WOULD_REFUSE_FIELDS)) return `the open_work item of the step-6 YAML has ${fields.join(', ')}`;
  // The block recomputes GSD_WS (shell state does not persist), so the preview gates the audited workstream.
  const run = splitLines(String(extractFencedBlock(step, 'bash')));
  // The parse line and its stop equal those of the file's first step, which the --ws tests pin.
  const lines = splitLines(md);
  const at = lines.findIndex((l) => l.startsWith('GSD_WS='));
  if (!run[0].endsWith("<<'GSD_ARGS_END' || true") || run[1] !== '$ARGUMENTS' || !isDeepStrictEqual(run.slice(4, 6), lines.slice(at, at + 2)) || run[6] !== 'PREVIEW=$(gsd_run query milestone complete {version} --dry-run --check-gates ${GSD_WS:+--ws=${GSD_WS##* }}) || exit' || run[7] !== UNWRAP) return 'step 5.6 must run the close dry-run with --check-gates and the audited workstream';
  const start = spans.indexOf('reason');
  if (!isDeepStrictEqual(spans.slice(start, start + MAPPING_SPANS.length), MAPPING_SPANS)) return `the mapping of a gate_warnings entry to open_work is not ${MAPPING_SPANS.join(', ')}`;
  return true;
}

function auditReport(md) {
  const section = collectSection(md, (h) => h.text === 'Open Work');
  if (!section) return 'the gaps_found output needs an Open Work section';
  const line = extractFencedBlock(section.body, 'text');
  if (!line) return 'the Open Work report line sits in a text code fence';
  const absent = WOULD_REFUSE_FIELDS.filter((f) => !line.includes(`{${f}}`));
  if (absent.length > 0) return `the report line lacks ${absent.join(', ')}`;
  // gate_message and details are untrusted command output: the report line shows them inside a code fence.
  const unfenced = collectSection(md, (h) => h.text === 'Open Work', { stripFences: true }).body;
  const exposed = ['gate_message', 'details'].filter((f) => unfenced.includes(`{${f}}`));
  if (exposed.length > 0) return `${exposed.join(', ')} sit outside a code fence in the Open Work section`;
  // The passed and tech_debt outputs still list an unchecked gate (not_check_predicate) as a warning.
  const silent = ['**If passed:**', '**If tech_debt'].filter((start) => {
    const rest = splitLines(md.slice(md.indexOf(start)));
    const output = rest.slice(0, rest.findIndex((l) => l.startsWith('## ▶'))).join('\n');
    return !md.includes(start) || !['`{cap_id}`', '`not_check_predicate`'].every((token) => output.includes(token));
  });
  if (silent.length > 0) return `the ${silent.join(' and ')} output must warn of each not_check_predicate gate`;
  return successCriteria(md).some((l) => ['ship:pre', 'gaps_found', 'not_check_predicate'].every((token) => codeSpans(l).includes(token))) || 'a success criterion must tie the ship:pre listing to gaps_found and exempt not_check_predicate';
}

module.exports = {
  WARNING_KEYS,
  WOULD_REFUSE_FIELDS,
  id: 'milestone-open-work-workflow-text',
  issue: '#5482',
  check(ctx) {
    ctx.doc('gsd-core/workflows/ship.md').satisfies((text) => {
      const named = [...text.matchAll(/capId == "([a-z-]{1,40})"/g)].map((m) => m[1]).sort();
      return isDeepStrictEqual(named, [...SHIP_MD_OWNED_GATE_CAPS].sort()) || `named ${named.join(', ')}`;
    }, 'ship.md step 6 must hand-enforce exactly security and broken-windows, the two capabilities the engine skips');
    ctx.doc('gsd-core/workflows/complete-milestone.md')
      .satisfies(closePreflight, 'the workflow must preview the close and stop on would_refuse before PROJECT.md, tags or archive')
      .satisfies(refusalReason, 'the close step must branch on milestone_gate_blocked')
      .satisfies((text) => splitLines(text).filter((l) => codeSpans(l).includes('would_refuse')).some((l) => codeSpans(l).includes('gate_warnings')) || false,
        'the close preview must name a non-empty gate_warnings next to would_refuse');
    for (const [doc, count] of Object.entries(SCOPED_CALL_COUNTS)) {
      ctx.doc(doc).satisfies((text) => {
        let parsed = false; // shell state does not persist: each fence with a call parses GSD_WS itself
        const calls = [];
        const bad = [];
        for (const l of splitLines(text)) {
          if (matchFenceDelimiter(l)) parsed = false;
          else if (l.trimStart().startsWith('GSD_WS=')) parsed = true;
          if (!SCOPED_CALL.test(l)) continue;
          calls.push(l);
          if (!parsed || !l.includes(WS_TOKEN) || (l.includes('--confirm') && !l.includes('--json-errors'))) bad.push(l);
        }
        return (calls.length === count && bad.length === 0) || `${calls.length} calls, unscoped or unframed: ${bad.join(' / ')}`;
      }, 'every close call must forward --ws, and each --confirm call must pass --json-errors');
    }
    const audit = ctx.doc('gsd-core/workflows/audit-milestone.md');
    audit.satisfies(auditStep, 'audit step 5.6 must list the open work and map each gate_warnings key to its open_work key')
      .satisfies(auditReport, 'the open-work entries need a slot in the report line and the success criteria');
  },
};
