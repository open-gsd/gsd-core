'use strict';

// #6534 (ADR-6178 D2, D5): the `discuss:*` and `verify:*` call sites of /gsd-quick, and the gates that a flag passes on
// its way to them. tests/quick-execution-contexts.test.cjs runs the call lines, and the generator checks each marker's
// call and kinds; this contract holds what only the text decides.
//  - Each gated step file opens with its skip guard, and quick.md maps `--discuss`, `--validate` and `--full` to the
//    mode variables that the guards read, and hands the same flags to `init.quick`.
//  - `discuss:pre` runs before the first question. `discuss:post` runs last, also after "All clear".
//  - `verify:pre` runs before the verifier. `verify:post` runs after it, on its `passed` verdict only.
//  - A contribution goes into the orchestrator's own context, never into the `gsd-verifier` prompt.
//  - Each new verifier run is a new pass through both `verify:*` points, and a gate stop names all the points.

const QUICK = 'gsd-core/workflows/quick.md';
const DISCUSSION = 'gsd-core/workflows/quick/steps/discussion-phase.md';
const VERIFICATION = 'gsd-core/workflows/quick/steps/quick-verification.md';

const FLAG_RULES = [
  '- `--full` flag → store `$FULL_MODE=true`, `$DISCUSS_MODE=true`, `$RESEARCH_MODE=true`, `$VALIDATE_MODE=true`',
  '- `--validate` flag → store `$VALIDATE_MODE=true`',
  '- `--discuss` flag → store `$DISCUSS_MODE=true`',
  'if `$DISCUSS_MODE` and `$RESEARCH_MODE` and `$VALIDATE_MODE` are all true, set `$FULL_MODE=true`',
];
const INIT_RE = /^INIT=\$\(gsd_run query init\.quick [^\n]* \$DISCUSS_PARAM \$RESEARCH_PARAM \$VALIDATE_PARAM \$FULL_PARAM\)/m;
const INTO_ORCHESTRATOR_RE = /`kind == "contribution"` and `into == "orchestrator"`[^.]* into your own context, behind one `<quick_context>` block/;

const squash = (s) => s.replace(/\s+/g, ' ');
const callAt = (text, point) => text.search(new RegExp(`gsd_run loop render-hooks ${point} [^\\n]*--context quick(?=\\s)`));
/** Whether every index is found and each one is below the next. */
const inOrder = (...at) => at.every((v, i) => v !== -1 && (i === 0 || at[i - 1] < v));

module.exports = {
  id: 'quick-mode-gated-hooks',
  issue: '#6534',
  check(ctx) {
    for (const [file, variable] of [[DISCUSSION, 'DISCUSS_MODE'], [VERIFICATION, 'VALIDATE_MODE']]) {
      ctx.doc(file).satisfies((text) => text.split('\n')[2] === `Skip this step entirely if NOT \`$${variable}\`.`,
        `line 3 must be the skip guard on $${variable}`);
    }

    ctx.doc(QUICK).slice('**Step 1: Parse arguments', '**Step 2: Initialize**').satisfies((text) => {
      const missing = FLAG_RULES.filter((rule) => !text.includes(rule));
      return missing.length === 0 || `missing: ${missing.join(' / ')}`;
    }, 'Step 1 must map --discuss, --validate and --full to the mode variables that the step guards read');

    ctx.doc(QUICK).slice('**Step 2: Initialize**', '**Step 3:')
      .has(INIT_RE, 'Step 2 must pass --discuss, --research, --validate and --full to init.quick, which selects the step files');

    ctx.doc(QUICK).satisfies((text) => {
      const wrong = [['discussion-phase', '--discuss'], ['quick-verification', '--validate']].filter(([id, flag]) => !text.includes(
        `<!-- gsd:section id="${id}" when="flag:${flag}" -->\nIf \`section_manifest\` is \`null\` or \`"${id}"\` is in its \`included\` list: read and execute \`gsd-core/workflows/quick/steps/${id}.md\`.`));
      return wrong.length === 0 || `wrong: ${wrong.map(([id]) => id).join(', ')}`;
    }, 'each mode-gated step file must load in its own section, on its own flag');

    ctx.doc(DISCUSSION).satisfies((text) => {
      const pre = callAt(text, 'discuss:pre');
      const areas = text.indexOf('**4.5a. Identify gray areas**');
      if (!inOrder(pre, areas)) return 'discuss:pre is not before 4.5a';
      if (!INTO_ORCHESTRATOR_RE.test(squash(text.slice(pre, areas)))) return 'its contributions do not reach the orchestrator';
      const post = callAt(text, 'discuss:post');
      if (!inOrder(text.indexOf('Report: `Context captured:'), text.indexOf('**4.5e. '), post)) return 'discuss:post is not last, in 4.5e';
      if (/kind == "contribution"/.test(text.slice(post))) return 'discuss:post takes a contribution';
      return /If the user selects "All clear", skip 4\.5c and 4\.5d and go to 4\.5e\./.test(text) || '"All clear" skips discuss:post';
    }, 'discuss:pre must run before the first question, with contributions into the orchestrator, and discuss:post last, also after "All clear"');

    ctx.doc(VERIFICATION).satisfies((text) => {
      const pre = callAt(text, 'verify:pre');
      const prompt = text.indexOf('Agent(\n');
      const spawn = text.indexOf('subagent_type="gsd-verifier"');
      if (!inOrder(pre, prompt, spawn)) return 'verify:pre is not before the verifier';
      const block = squash(text.slice(pre, prompt));
      if (!INTO_ORCHESTRATOR_RE.test(block)) return 'its contributions do not reach the orchestrator';
      if (!block.includes('Never put them into the `gsd-verifier` prompt')) return 'nothing keeps them out of the verifier prompt';
      return !/quick_context|quickContext|QUICK_VERIFY_PRE_JSON|contribution|fragment/i.test(text.slice(prompt, spawn)) || 'the verifier prompt carries hook content';
    }, 'verify:pre must run before the verifier, with contributions into the orchestrator and never into the gsd-verifier prompt');

    ctx.doc(VERIFICATION).satisfies((text) => {
      const post = callAt(text, 'verify:post');
      const table = text.indexOf('| `$STATUS` | Action |');
      if (!inOrder(text.indexOf('subagent_type="gsd-verifier"'), table, post)) return 'verify:post is not after the verifier and the routing table';
      const fence = text.slice(text.lastIndexOf('```bash', post), text.indexOf('\n```', post)).split('\n');
      if (!fence.some((l) => l.startsWith('STATUS=$(gsd_run query verification.status "${QUICK_DIR}" --pick status '))) return 'its block does not read the verdict';
      if (!fence.some((l) => l.startsWith('QUICK_VERIFY_POST_JSON=""; [ -n "$QUICK_RESUMED" ] || [ "$STATUS" != passed ] || QUICK_VERIFY_POST_JSON=$('))) return 'the call does not need the passed verdict';
      const rows = text.slice(table, text.indexOf('\n\n', table)).split('\n').filter((l) => l.includes('verify:post'));
      if (rows.length !== 1 || !rows[0].startsWith('| `passed` |')) return `routed from: ${rows.map((l) => l.split('|')[1].trim()).join(', ') || 'no status'}`;
      if (!rows[0].startsWith('| `passed` | Run **Annotated `verify:post`** below, then store ')) return 'the passed row does not run it';
      if (!rows[0].includes('store `$VERIFICATION_STATUS = "Verified"` if the status is still `passed`')) return 'the passed row ignores the second read';
      const dispatch = text.indexOf('from `QUICK_VERIFY_POST_JSON` per', post);
      const reread = dispatch === -1 ? '' : squash(text.slice(dispatch));
      if (!/run the canonical status query above again\. If the new `\$STATUS` is not `passed`, take its row in the table\./.test(reread)) return 'the status is not read again after its hooks';
      if (!reread.includes('Dispatch no `verify:post` hook again for this verifier run.')) return 'the second read can dispatch its hooks again';
      if (!squash(text.slice(table, post)).includes('After each other status, and after "Accept as-is", dispatch nothing')) return 'the text does not limit it to passed';
      return !/kind == "contribution"/.test(text.slice(post)) || 'verify:post takes a contribution';
    }, 'verify:post must run after the verifier and only on its passed verdict');

    ctx.doc(VERIFICATION).satisfies((text) => {
      const s = squash(text);
      return (s.includes('Then this verification runs again from its start, with its annotated `verify:*` hooks')
        && s.includes('"Re-run the verifier" also runs this step again from its start')) || 'a new verifier run skips the verify:* hooks';
    }, 'each new verifier run must pass through verify:pre and verify:post again');

    ctx.doc(QUICK).satisfies((text) => {
      const at = text.indexOf('**Gate stop (ADR-6178 D2):** A failing');
      const paragraph = squash(text.slice(at, text.indexOf('\n\n', at)));
      const missing = ['at `discuss:*`, `plan:pre`, `verify:*` or here', 'After a stop at `discuss:*`, the research, Step 5 and Step 6 do not run', 'After a stop at `verify:*`, Step 7 and Step 8 do not run']
        .filter((part) => !paragraph.includes(part));
      return (at !== -1 && missing.length === 0) || `missing: ${missing.join(' / ')}`;
    }, 'the gate stop must cover the discuss:* and verify:* points');
  },
};
