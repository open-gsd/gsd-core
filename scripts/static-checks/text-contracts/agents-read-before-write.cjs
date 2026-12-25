'use strict';

// #7305: an earlier run can leave the file an agent writes. The host refuses a Write over a file the agent has not Read,
// so every write step says to Read an existing file first and to report a refused Write. gsd-pattern-mapper is not here:
// plan-phase starts it only when no PATTERNS.md exists. gsd-code-fixer has its own contract (#7304).

const readFirst = (subject) => `If ${subject} exists, Read it first, then Write over it.`;
const REPORT_REFUSAL = 'If the Write is refused or fails, return its error as your result, never success.';

// An agent ships as a full copy, a generated pi copy and, for some, a compact copy.
const full = (name) => [`agents/gsd-${name}.md`, `pi/package-agents/gsd-${name}.md`];
const withCompact = (name) => [...full(name), `agents/gsd-${name}.compact.md`];
const rows = (files, subjects, refusal = true) => files.map((file) => ({ file, subjects, refusal }));

// file: the shipped copy. subjects: one entry per write step that must carry the Read-first sentence, so a repeated
// entry is that many steps. refusal: whether each of those steps must also carry the refused-Write sentence.
// gsd-research-synthesizer has no refusal: its own rule 5 says what a failed Write does.
const TABLE = [
  ...rows(full('behavior-verifier'), ['DEEP-VERIFY.md', 'DEEP-VERIFY-CHECKPOINTS.md']),
  ...rows(['capabilities/deep-verify/fragments/verify-pre.md'], ['DEEP-VERIFY.md', 'DEEP-VERIFY-CHECKPOINTS.md']),
  ...rows(withCompact('dom-verifier'), ['DOM-VERIFY.md']),
  ...rows(['capabilities/live-dom-uat/fragments/execute-wave-post.md'], ['DOM-VERIFY.md']),
  ...rows(withCompact('ui-auditor'), ['UI-REVIEW.md']),
  ...rows(withCompact('eval-auditor'), ['EVAL-REVIEW.md']),
  ...rows(withCompact('codebase-mapper'), ['a document']),
  ...rows(['gsd-core/workflows/map-codebase.md'], ['a document', 'a document', 'a document', 'a document']),
  ...rows(full('verifier'), ['VERIFICATION.md']),
  ...rows(['gsd-core/workflows/execute-phase/steps/verify-phase-goal.md'], ['VERIFICATION.md']),
  ...rows(['gsd-core/workflows/quick/steps/quick-verification.md', 'gsd-core/workflows/quick-batch/steps/verification-wave.md'], ['${quick_id}-VERIFICATION.md']),
  ...rows(withCompact('ui-researcher'), ['UI-SPEC.md']),
  ...rows(['gsd-core/workflows/ui-phase.md'], ['UI-SPEC.md']),
  ...rows(full('phase-researcher'), ['RESEARCH.md']),
  ...rows(['capabilities/research/fragments/plan-pre.md'], ['RESEARCH.md']),
  ...rows(['gsd-core/workflows/quick/steps/research-phase.md', 'gsd-core/workflows/quick-batch/steps/research-phase.md'], ['${quick_id}-RESEARCH.md']),
  ...rows(withCompact('research-synthesizer'), ['SUMMARY.md'], false),
  ...rows(['gsd-core/workflows/new-project.md'], ['SUMMARY.md'], false),
  ...rows(['gsd-core/workflows/new-milestone.md'], ['SUMMARY.md'], false),
  ...rows(withCompact('project-researcher'), ['an output file']),
  ...rows(['gsd-core/workflows/new-project/detail/elaboration.md'], ['STACK.md', 'FEATURES.md', 'ARCHITECTURE.md', 'PITFALLS.md']),
  ...rows(['gsd-core/workflows/new-milestone.md'], ['{FILE}']),
  ...rows(withCompact('doc-synthesizer'), ['an intel file', 'INGEST-CONFLICTS.md', 'SYNTHESIS.md']),
  ...rows(withCompact('doc-verifier'), ['the result file']),
  ...rows(withCompact('intel-updater'), ['an intel file']),
  ...rows(withCompact('doc-classifier'), ['OUTPUT_FILE']),
];

const occurrences = (text, phrase) => text.split(phrase).length - 1;
const atLeast = (phrase, wanted) => (text) => {
  const got = occurrences(text, phrase);
  return got >= wanted || `${got} of ${wanted} write steps say ${JSON.stringify(phrase)}`;
};

// A file with several rows is judged once: its Read-first sentences per subject, its refused-Write sentences in total.
function wantedByFile() {
  const byFile = new Map();
  for (const { file, subjects, refusal } of TABLE) {
    const want = byFile.get(file) || { phrases: new Map(), refusals: 0 };
    for (const subject of subjects) {
      const phrase = readFirst(subject);
      want.phrases.set(phrase, (want.phrases.get(phrase) || 0) + 1);
    }
    if (refusal) want.refusals += subjects.length;
    byFile.set(file, want);
  }
  return byFile;
}

module.exports = {
  id: 'agents-read-before-write',
  issue: '#7305',
  table: TABLE,
  readFirst,
  refusalSentence: REPORT_REFUSAL,
  wantedByFile,
  check(ctx) {
    for (const [file, { phrases, refusals }] of wantedByFile()) {
      const doc = ctx.doc(file);
      for (const [phrase, wanted] of phrases) {
        doc.satisfies(atLeast(phrase, wanted), `${file} must say to Read an existing file before the Write`);
      }
      if (refusals > 0) {
        doc.satisfies(atLeast(REPORT_REFUSAL, refusals), `${file} must say to report a refused Write`);
      }
    }
  },
};
