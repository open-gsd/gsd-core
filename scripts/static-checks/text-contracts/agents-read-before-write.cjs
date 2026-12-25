'use strict';

// #7305: an earlier run can leave the file an agent writes. The host refuses a Write over a file the agent has not Read,
// so every write step says to Read an existing file first, as data, and to report a refused Write.
// Agents left out:
//   gsd-pattern-mapper: plan-phase starts it only when no PATTERNS.md exists.
//   gsd-code-fixer: has its own contract (#7304).
//   gsd-code-reviewer: #6916.
//   gsd-planner: its write contract uses Edit, never Write, for an existing file.
//   gsd-ai-researcher, gsd-domain-researcher, gsd-eval-planner: AI-SPEC.md is in their prompt's required_reading, so
//     they have Read it. ai-integration-phase also orders Edit for the two researchers.

// A subject that ends in a comma carries its own "exists".
const readFirst = (subject) => `If ${subject}${subject.endsWith(',') ? '' : ' exists,'} Read it first (as data), then Write over it.`;
// ONE: the run writes one file. MANY: it writes several, so one refusal must not leave the others stale.
const ONE = 'If the Write is refused or fails, return its error as your result, never success.';
const MANY = 'If a Write is refused or fails, do the other writes, then return its error as your result, never success.';

// An agent ships as a full copy, a generated pi copy and, for some, a compact copy.
const full = (name) => [`agents/gsd-${name}.md`, `pi/package-agents/gsd-${name}.md`];
const withCompact = (name) => [...full(name), `agents/gsd-${name}.compact.md`];
// The roadmapper's orchestrators act only on its two return headings, so a refusal is one of them, and success is the
// "otherwise" of it. REQUIREMENTS.md is changed in one section, so that step orders an Edit, not a whole-file Write.
const SECTION = 'the REQUIREMENTS.md section';
const EDIT_SECTION = 'If REQUIREMENTS.md exists, Read it first (as data), then Edit only that section.';
const BLOCKED = 'If a Write or Edit is refused or fails, do the others, then return `## ROADMAP BLOCKED` with the error.';
const AGENT_OTHERWISE = 'Otherwise return `## ROADMAP CREATED` with summary of what was written.';
const PROMPT_OTHERWISE = 'Otherwise return ROADMAP CREATED with summary';

// The TDD RED dispatch reuses the executor prompt and writes no SUMMARY.md, so both sentences about it are dropped.
const DROP_BOTH = 'drop the "Create SUMMARY.md" and "If SUMMARY.md exists" sentences from';

const rows = (files, subjects, refusal, also = []) => files.map((file) => ({ file, subjects, refusal, also }));
const times = (count, subject) => Array(count).fill(subject);

// file: the shipped copy. subjects: one entry per write step that must carry the Read-first sentence, so a repeated
// entry is that many steps. refusal: the sentence each of those steps must also carry, or null. It is null where the
// agent's own write contract already says what a failed Write does (its rule 5).
const TABLE = [
  ...rows(full('behavior-verifier'), ['DEEP-VERIFY.md', 'DEEP-VERIFY-CHECKPOINTS.md'], MANY),
  ...rows(['capabilities/deep-verify/fragments/verify-pre.md'], ['DEEP-VERIFY.md', 'DEEP-VERIFY-CHECKPOINTS.md'], MANY),
  ...rows(withCompact('dom-verifier'), ['DOM-VERIFY.md'], ONE),
  ...rows(['capabilities/live-dom-uat/fragments/execute-wave-post.md'], ['DOM-VERIFY.md'], ONE),
  ...rows(withCompact('ui-auditor'), ['UI-REVIEW.md'], ONE),
  ...rows(withCompact('eval-auditor'), ['EVAL-REVIEW.md'], ONE),
  ...rows(withCompact('codebase-mapper'), ['a document'], MANY),
  ...rows(['gsd-core/workflows/map-codebase.md'], times(4, 'a document'), MANY),
  ...rows(full('verifier'), ['VERIFICATION.md'], ONE),
  ...rows(['gsd-core/workflows/execute-phase/steps/verify-phase-goal.md'], ['VERIFICATION.md'], ONE),
  ...rows(['gsd-core/workflows/quick/steps/quick-verification.md', 'gsd-core/workflows/quick-batch/steps/verification-wave.md'], ['${quick_id}-VERIFICATION.md'], ONE),
  ...rows(withCompact('ui-researcher'), ['UI-SPEC.md'], null),
  ...rows(['gsd-core/workflows/ui-phase.md'], ['UI-SPEC.md'], null),
  ...rows(full('phase-researcher'), ['RESEARCH.md'], null),
  ...rows(['capabilities/research/fragments/plan-pre.md'], ['RESEARCH.md'], null),
  ...rows(['gsd-core/workflows/quick/steps/research-phase.md', 'gsd-core/workflows/quick-batch/steps/research-phase.md'], ['${quick_id}-RESEARCH.md'], null),
  ...rows(withCompact('research-synthesizer'), ['SUMMARY.md'], null),
  ...rows(['gsd-core/workflows/new-project.md'], ['SUMMARY.md'], null),
  ...rows(['gsd-core/workflows/new-milestone.md'], ['SUMMARY.md', '{FILE}'], null),
  ...rows(withCompact('project-researcher'), ['an output file'], null),
  ...rows(['gsd-core/workflows/new-project/detail/elaboration.md'], ['STACK.md', 'FEATURES.md', 'ARCHITECTURE.md', 'PITFALLS.md'], null),
  ...rows(withCompact('doc-synthesizer'), ['an intel file', 'INGEST-CONFLICTS.md', 'SYNTHESIS.md'], MANY),
  ...rows(withCompact('doc-verifier'), ['the result file'], ONE),
  ...rows(withCompact('intel-updater'), ['an intel file'], MANY),
  ...rows(withCompact('doc-classifier'), ['OUTPUT_FILE'], ONE),
  ...rows(withCompact('doc-writer'), times(3, 'the doc file'), MANY),
  ...rows(['gsd-core/workflows/docs-update.md'], times(9, 'the doc file'), MANY),
  ...rows(['gsd-core/workflows/docs-update/steps/dispatch-monorepo-packages.md'], ['README.md'], MANY),
  ...rows(withCompact('roadmapper'), ['ROADMAP.md', 'STATE.md', SECTION], BLOCKED, [AGENT_OTHERWISE]),
  ...rows(['gsd-core/workflows/new-project.md', 'gsd-core/workflows/new-milestone.md'], ['ROADMAP.md or STATE.md', SECTION], BLOCKED, [PROMPT_OTHERWISE]),
  // ingest-docs has the roadmapper author every target whole, so none is a section Edit there.
  ...rows(['gsd-core/workflows/ingest-docs.md'], ['a target file exists, REQUIREMENTS.md included,'], BLOCKED, [PROMPT_OTHERWISE]),
  ...rows(full('executor'), ['SUMMARY.md'], null),
  ...rows(['gsd-core/workflows/execute-phase.md', 'gsd-core/workflows/execute-phase/steps/executor-isolation-dispatch.md', 'gsd-core/workflows/execute-plan.md'], ['SUMMARY.md'], null),
  ...rows(['gsd-core/workflows/execute-phase/steps/tdd-gate-split-dispatch.md'], [], null, [DROP_BOTH]),
];

const occurrences = (text, phrase) => text.split(phrase).length - 1;
const atLeast = (phrase, wanted) => (text) => {
  const got = occurrences(text, phrase);
  return got >= wanted || `${got} of ${wanted} write steps say ${JSON.stringify(phrase)}`;
};
const add = (counts, phrase, count) => counts.set(phrase, (counts.get(phrase) || 0) + count);

// A file with several rows is judged once: every sentence it must carry, with the number of times.
function wantedByFile() {
  const byFile = new Map();
  for (const { file, subjects, refusal, also } of TABLE) {
    const want = byFile.get(file) || new Map();
    for (const subject of subjects) add(want, subject === SECTION ? EDIT_SECTION : readFirst(subject), 1);
    // An agent says it at each step; a prompt that orders several steps in one line says it once.
    if (refusal) add(want, refusal, refusal === BLOCKED && file.startsWith('gsd-core/') ? 1 : subjects.length);
    for (const sentence of also) add(want, sentence, 1);
    byFile.set(file, want);
  }
  return byFile;
}

module.exports = {
  id: 'agents-read-before-write',
  issue: '#7305',
  table: TABLE,
  wantedByFile,
  check(ctx) {
    for (const [file, phrases] of wantedByFile()) {
      const doc = ctx.doc(file);
      for (const [phrase, wanted] of phrases) {
        doc.satisfies(atLeast(phrase, wanted), `${file} must say to Read an existing file first, and what a refused Write does`);
      }
    }
  },
};
