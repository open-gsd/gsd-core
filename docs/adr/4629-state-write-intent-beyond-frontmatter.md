# ADR-4629: STATE.md write intent beyond frontmatter — bounded, verified writes

- **Status:** Proposed
- **Date:** 2026-09-11
- **Issue:** [#4629](https://github.com/open-gsd/gsd-core/issues/4629) is the scope authority (`epic` +
  `approved-enhancement` + `area: core`); this ADR carries its number, per the ADR-3180/3408/3473 convention.
- **Supersedes:** nothing.
- **Relationship to prior work:** the **fourth** application of ADR-3180's single-owner mechanism, and a
  **successor to ADR-3408** in the way ADR-3473 was — a new ADR carrying its own epic number that extends
  the mechanism to a surface the prior one scoped out, not an amendment to a closed epic. ADR-3180 owned
  read-side derivations; ADR-3408 owned the STATE.md **frontmatter** write path; ADR-3473 owned
  parsing/enumeration/return contracts and added "retire the guard once the seam makes it redundant." This
  ADR owns **the STATE.md write path past frontmatter** — body/section writes, prose-derived intent,
  cross-field invariants, and the completion-ratio **composition** — and adds the one property none of the
  four cover: **bounded mutation**. It explicitly **reverses ADR-1769 Decision 2's rejected option (iii)**.
  On the aggregate concern it does **not** supersede ADR-3180 §7.6 (which owns the rounding kernel and the
  scope discriminator); it **adds the composition rule §7.6 never wrote down** and inherits §7.6's guard.

Symbol names are the durable anchors; line references are approximate ranges and drift.

## Context

Nine `confirmed-bug` issues, all closed as duplicates into #4629, share one signature: **a STATE.md write
persists something other than what the verb meant, and the success payload does not show it.** ADR-3408 §5
tabled this shape one layer down (frontmatter). The nine are the residue ADR-1769 Decision 2 left when it
chose 10 named transitions over all 16 writers — this ADR is the record that the rejection was wrong for
that residue, so an implementer reading ADR-1769 (and not this ADR) does not re-derive the narrower scope.

Prior art that already owns adjacent surface, which #4629's body did not cite:

| ADR | Decided | Status |
|---|---|---|
| ADR-1769 | intent-based transitions over scattered RMW callbacks; `transitionCore(content, intent, deps)` | Accepted (10 transitions migrated) |
| ADR-1817 | STATE.md rebuild derivability contract | Accepted |
| ADR-3180 §7.6 | completion-ratio **rounding kernel** + scope discriminator (rules 1–4) | Accepted |
| ADR-3408 | one write seam (`readModifyWriteStateMd`, `src/state.cts:4465`); report from `postFm` (§8.4, `reconcileReportedFields`) — **frontmatter only** | Accepted; phases #3468–#3471 closed |
| ADR-3473 | enforcement by construction; retire the guard once the seam makes it redundant (§8.6) | Accepted; phases landed |

## Decisions

**1. Extend the intent surface to the residual writers (the ADR-1769 D2 reversal).** Residual
`readModifyWriteStateMd` callers on the opaque `transformFn: (content) => string` contract migrate to a
declared-intent path. The interface-balloon cost ADR-1769 weighed is now outweighed by measured defects.

**2. `StateWriteIntent` EXTENDS `StateTransaction`; not a parallel type.** `src/state-transition.cts:432`
already carries a frozen transaction (`snapshot`, `bodyDeltas`, `resync`, `explicitProgressField`,
`explicitPercentRefresh`, `deriveProgressKeys`). Body/section intent and required-vs-best-effort assertions extend that type.

**3. Bounded mutation is a first-class verified property, checked against a DECLARED intent scope.** #4551
and #4419 are collateral-damage defects: the intended field/section changed; damage is elsewhere. Only a
snapshot → apply → diff asserting the write stayed within its declared scope catches them (#4535's protocol).
A writer declares its scope: most declare a narrow one (named fields/sections). A writer that legitimately
rewrites broadly declares a **broad-scope intent** and is checked against *that* — it is audited, not
exempted. `milestoneSwitch` (a `kind:'open'` transition that rewrites the whole frontmatter by contract) is
the worked case: it declares a whole-frontmatter scope, so bounded mutation still verifies its write matches
its stated intent. The two `kind:'rebuild'` writeStateMd callers (`cmdStateSync`, `REGENERATE_STATE`) are the
maximal case — unbounded by contract (ADR-3408 §8.3), and §8.3 says so rather than implying the type exempts
more than the two writers it names.

**4. Report scope extends the measured-delta contract to body/section — it does not rebuild it.** ADR-3408
§8.4 computes `updated`/`failed` from `postFm` after preservation via `reconcileReportedFields` (seven
commands), for frontmatter. This extends measured-delta reporting to declared body/section edits through the
same helper.

**5. Enforcement by construction — no re-introduced ratchet; the scan surface is declared.** A seeded
`local/no-adhoc-state-write` allowlist is rejected (Alternatives). Enforcement rides the type system
(`writeStateMd` requiring a `StateTransaction`) plus the existing terminal Axis-2 guard
(`findRawStateWrites` / `targetsStatePath`, `scripts/lint-state-write-path-drift.cjs`),
extended. Its scan surface is declared (§ Scan surface). Axis 2 reads the syntax tree (#5279,
`scripts/raw-state-write/`, outside `scripts/lib/` because that folder is shipped to users): a target whose value is known is judged by that value, a target that is
unknown on some path is reported when the call as written names the state path, a file it cannot parse or finish
is reported, and what it does not follow is listed in the guard's header: a value that comes out of any call
or operation the header does not name is unknown, and once it is in a variable a write to it is not reported.

**6. The completion-ratio composition + the write-side aggregates get an owner — scoped, not wholesale.**
`progress.*` is NOT claimed wholesale: ADR-3180 §7.6 already owns the rounding kernel and scope discriminator,
and `scripts/lint-completion-ratio-drift.cjs` already guards re-derivation. This ADR owns only (a) the
**composition** §7.6 never stated (§8.5 below), inheriting §7.6's guard, and (b) the **write-side aggregates**
`total_plans` (#4314) and `completed_phases` (#4535) — which need nothing beyond the seam: bounded mutation
and measured-`updated[]` already catch them.

## §8 The behavior contract — THIS SECTION IS THE SOURCE OF TRUTH

- Where this section and the code disagree, the code is the defect.
- A behavior not stated here is **not decided** — recorded as an open question with a forcing function,
  never resolved silently inside an implementation PR.
- **Amending a rule here is an amendment to this ADR**, via a PR editing this section + the Amendments log.
- Each rule carries a **Status**: *Enforced* or *Required — Phase N* (equally binding).

**§8.1 Intent declaration — *Required — Phase 2***
- **Owner.** `StateWriteIntent` extending `StateTransaction` (`src/state-transition.cts`).
- **Rule.** No residual `readModifyWriteStateMd` caller supplies an anonymous `(content) => string`; each
  declares field/section assertions marked required vs best-effort, and its mutation scope (narrow or broad).

**§8.2 Verified post-state (achieved == intended) — *Required — Phase 2***
- **Rule.** Every **required** assertion is verified against the re-read file before success; a missed
  required assertion is a loud failure, never rc=0. `updated[]` for body/section writes is the measured disk
  delta via the extended `reconcileReportedFields`.

**§8.3 Bounded mutation — *Required — Phase 2***
- **Rule.** A write changes nothing outside its **declared** scope; a change beyond it is a loud failure. A
  broad-scope writer (e.g. `milestoneSwitch`, whole frontmatter) is checked against its broad declared scope,
  not exempted. The two `kind:'rebuild'` writeStateMd callers (`cmdStateSync`, `REGENERATE_STATE`) are the
  maximal, unbounded case by contract; the typed `StateTransactionKind` names those two and no more.
- **Failure signal.** A write whose disk delta exceeds its declared scope.

**§8.4 Report bucket for best-effort assertions — *Enforced* (Amendment 5)**
- **Question.** §8.2 says what happens to a *required* assertion. A best-effort one that changes nothing:
  does it appear in `failed[]`, or is it silently absent?
- **Rule.** Neither. It is listed in `skipped`, as `{ field, reason }`. An operation that leaves something
  alone gives its own reason (`duplicate`, `no_match`, `no_section`); an assertion without such a row gets
  `unchanged`. `failed` keeps meaning that something asked for could not be done.
- **Enforced by.** `tests/state.test.cjs`, the block `#7458 B: skipped, refusals and exit codes`.

**§8.5 Completion-ratio composition — *Enforced (Amendment 4)***
- **Question.** How do plan-level and phase-level completion compose into one reported milestone percentage?
- **Owner.** The composition entry point — `computeProgressPercent` (`src/state-document.cts`) — under
  ADR-3180 §7.6's owner. §7.6 rules 1–4 remain in force and are not restated; this adds the composition §7.6
  does not state.
- **Rule.** A reported milestone percentage satisfies all three:
  - **(a) No false completion from partial scope.** It MUST NOT report 100 while any ROADMAP-declared phase
    of the milestone is unrealized or incomplete. A declared phase holding no plan files contributes **0** to
    the numerator, never a vacuous 1. *(This is the guarantee `min()` served; §7.6 rule 2 covers only the
    empty-denominator case.)*
  - **(b) Monotone under completing work.** Holding the declared phase set fixed, the reported percentage is
    non-decreasing as work completes; growth of a plan denominator inside an already-counted phase MUST NOT
    reduce credit already earned. **A genuine increase in declared scope — a new phase added to ROADMAP — MAY
    lower the percentage; that is honest reporting, not a regression.**
  - **(c) Plan-level resolution inside the in-flight phase.** Completing a plan in the current phase MUST move
    the reported percentage.
- **Note.** (a) and (c) are **jointly unsatisfiable by `min(planFraction, phaseFraction)`** — once
  `planFraction` exceeds `phaseFraction` the output pins for the rest of the phase (#4210 measured `percent`
  constant while plans went 26/39 → 39/39). The composition must **change**, not the cap be tuned.
- **Failure signal.** (a) is a plausible wrong value (§5 family shape); (b)/(c) are silent (every path exits
  0). Pinned by literal-output tests, not a guard scan.
- **Pinned control (literals, per ADR-3408 Amendment 1's C2 precedent).**
  `computeProgressPercent(11, 11, 1, 3, 'complete') === 33` — phase 1's plans all complete, phases 2–3
  declared with no plan files (#4210 case C, the direct test of (a)). Reads 33 today; MUST still read 33
  after any composition change.
- **Composition (Amendment 4).** `percent = round(100 × (completed + reopened + Σ fractions) / total_phases)`,
  from what the disk and the ROADMAP show. A phase is complete when either says so, counted once by phase
  key; where the ROADMAP is not trusted (withheld counts, unusable scope) only the disk counts. A ROADMAP
  mark counts only for a phase that the text giving the declared total declares, or that has a scanned folder
  of this milestone; a phase with more than one row naming it is complete only when all of them are. A
  reopened phase is one not complete whose own report says `passed` and is only stale. Every other scanned
  phase adds `min(1, summaries / plans)`; a folder with no plan and no `passed` report is no evidence.
  The stored `completed_phases` gives no credit beside this evidence; with no folder or mark that counts,
  or withheld counts, the percent is `completed_phases / total_phases`. A finished phase whose folder is
  gone and that has no ROADMAP mark gives no credit once the disk or the ROADMAP shows anything about
  another phase. The value is capped at 99 while the stored `completed_phases` is below
  `total_phases` or a phase with a folder is still open, and is never above 100. The percent then falls only
  when plans are added to an open phase, a report finds gaps, a ROADMAP mark or folder is taken away, or the
  milestone gets more phases. `completed_phases` itself is written as before and a reopened phase is not
  counted there anew, so a file written by an older version may hold more than the percent suggests until
  `state sync`. With no phase data the percent is the plan fraction; with neither it is null, as it is for a
  scope that is not COMPLETE. A phase folder that cannot be listed leaves the walk no evidence: the scope is
  not COMPLETE, so no percent is composed and the stored counts stand. On a write that names a progress
  field, a stored completed count above the total the walk just measured (a total above 0) belongs to another
  scope, so the measured count replaces it; any other write keeps it, and it gives the percent no credit. With
  the phase folders in the milestone's archive the walk measured no plans, so no percent is composed and the
  stored one stays while the counters are unchanged; where the ROADMAP then declares no phase either, the
  stored totals and counts stay with it, except on `state sync`. A Progress-table cell is a plan row only when
  a dash and a digit follow the convention's longest phase id, so under milestone-prefixed ids `1-01` is a
  phase. `state sync` writes one percent: the rebuild's; on a COMPLETE scope
  the command's own scan where the rebuild gives none, misses folders under bracket, or had nothing to count;
  on any other scope none, and it names the reason. Every path that writes the percent passes the same
  evidence to `computeProgressPercent`; the evidence is never written to STATE.md.

**§8.6 Declared subject and expected prior — *Enforced* (Amendments 1 and 2)**
- **Question.** Which phase or milestone is a write *about*, and what did the caller believe was on disk
  when it decided to write?
- **Owner.** `StateWriteIntent` (`src/state-transition.cts`) and the verifying executor
  `applyStateWriteIntent` (`src/state.cts`).
- **Rule.**
  1. **The intent declares its subject.** Every `kind:'open'` intent names the phase or milestone it is
     about. The subject comes from the caller (its argument, its plan, its working phase), never from
     STATE.md's global position (`current_phase`, `Current Position`). An intent that writes per-phase
     content and declares no subject is a construction failure, like an absent `snapshot` (ADR-3473 §8.6).
     A milestone subject with `ref: null` is legal: it says that no milestone is resolved.
  2. **Content is labelled from the declared subject.** A write that records something about a phase (a
     decision, a blocker, a session record) labels it with the declared subject. A subject that differs from
     the global pointer is **not** a refusal for these writes: parallel multi-phase execution is a supported
     state, and refusing on every mismatch would block it.
  3. **Refusal applies only when the subject is the pointer being written.** A write whose target is the
     global pointer itself (`advance-plan`, a `current_phase` / `Current Position` transition) and whose
     declared subject is not the phase that pointer names is refused, naming both. A write that *enters* a
     phase says so (`pointerMove: 'enter'`): it is not compared before the change, and the pointer must name
     the subject after it. A write that *leaves* a phase says so (`pointerMove: 'leave'`): the subject must
     be the phase the pointer names before the change, and every spelling must name one and the same phase
     after it. A transition that names a phase (`beginPhase`, `completePhase`, `plannedPhase`) needs a phase
     subject, and that phase; otherwise it is `subject_mismatch` before anything is applied, whatever the
     intent declares.
  4. **The caller's snapshot is the expected prior, compared within the declared scope.** The executor
     compares the caller's pre-write view (the frontmatter `snapshot`, and each declared section's
     `bodyDeltas[…].pre`) with the copy it reads under the lock, **limited to the intent's declared scope
     (§8.3)**. A mismatch inside the scope refuses the write and names the field or section that differs and
     both values. A difference outside the scope is not a conflict: a whole-document compare would refuse
     every write that races an unrelated one on a shared `.planning/`. Nor is a declared field's frontmatter
     twin that was absent from the caller's `snapshot` and that another writer's sync derived from the body
     value the caller read. Broad scope compares every frontmatter key but the provenance keys, keys that a
     sync added included: a whole-file write refused for one reads again and is written on the second try. A
     declared section that is only appended to needs no prior, because an append replaces nothing; a section
     that is replaced without a prior is a construction failure. A declared body field with no prior was
     absent when the caller read.
  5. **The landed subject is verified.** §8.2's achieved == intended check includes the subject: content the
     write labelled must name the declared subject on re-read.
- **Not covered.** A subject resolved wrongly *upstream* of the intent (e.g. #4854's slug-for-name minted in
  `init`) is not prevented by this rule; it becomes detectable where the intent's subject and the name it
  carries come from different resolutions. `kind:'rebuild'` writes declare no subject (§8.3 residual).
- **Failure signal.** A per-phase record labelled with a phase other than the one the caller worked on; a
  write that silently replaces a record the caller never saw (#4763: a concurrent session's "Stopped at"
  overwritten with success).
- **Acceptance targets (C3+ migration).** #4763 (both halves), #4901, #4824.
- **Enforced by.** `tests/state.test.cjs`, the block `#7456 (ADR-4629 §8.6): write intents name their subject
  and expected prior`, and the block `#7461: phase number and name move together`. The six section commands (#7458),
  the four field commands (#7459), `advance-plan` (#7460) and the three phase commands (#7461) build an intent; the
  rule binds every other caller as it is migrated.

## Scan surface (declared — ADR-3180 Decision 4(d))

Every **authored** surface that can express the derivation, never the emitted output: `src/**/*.cts`, plus
the prompt layer `gsd-core/workflows`, `commands`, `agents`, `skills` (which shell out to `state patch` and
post-process). `gsd-core/bin/**` is emitted from `src/` — scanning it double-reports every `src/` finding and
inflates the "N found by the guard" census, so it is **excluded**.

## Guard roster

| Concern | Owner | Guard | Scan surface | Status |
|---|---|---|---|---|
| No raw STATE.md write outside the seam | `writeStateMd` requires `StateTransaction` (type) | `findRawStateWrites` (Axis 2, terminal), `targetsStatePath` in `scripts/lint-state-write-path-drift.cjs`; analysis in `scripts/raw-state-write/` | authored (above) | Enforced (extended here) |
| No raw or unlocked STATE.md write (values, at run time; pairs with the row above, Amendment 3) | the write seam (`platformWriteSync`, `platformRestoreFileSync`) under the STATE.md lock | `classifyStateWrite` in `scripts/raw-state-write-guard.cjs`, loaded into every `npm test` chunk by `scripts/run-tests.cjs` (#5120) | code paths the suite executes | Enforced |
| Composition not re-assembled | `syncAndPreserveStateMd` | `findCompositionBypasses` (terminal, #3871) | `src/**` | Enforced |
| Completion-ratio re-derivation | ADR-3180 §7.6 kernel/discriminator | `lint-completion-ratio-drift.cjs` (**inherited**; §7.6 rules 1–2) | `src/**` | Enforced |
| Bounded mutation (declared scope) | verifying executor | positive-control test (drives it red) | n/a (test) | Required — Phase 2 |
| §8.5 composition (a)/(b)/(c) | `computeProgressPercent` | literal-output tests (pinned control above) | n/a (test) | Enforced |

## Migration order (guard/type first; phased; blast radius CRITICAL)

`get_impact` rated `readModifyWriteStateMd` CRITICAL. Per ADR-3408 §6: (1) extend the terminal Axis-2 guard +
`StateTransaction`/`StateWriteIntent` type surface (no behavior change); (2) the bounded-mutation verify with
its positive control; (2b) the declared subject and scoped expected-prior check (§8.6, Amendment 1); (3) migrate residual writers in batches, each with its failing-first regression;
(4) the §8.5 composition, pinned by the literal control. Sequential — each batch sits inside one CRITICAL
blast radius.

## Consequences

- **Positive.** A verb cannot report a write it did not achieve, nor silently damage a region outside its
  declared scope; broad-scope writers (`milestoneSwitch`) become audited rather than unchecked; the reported
  milestone percentage stops lying (§8.5). The nine defects lose their home in one epic.
- **Cost.** The declared-intent surface is wider than the opaque transform; residual writers each declare an
  intent scope. This is ADR-1769 D2's interface-balloon cost, now paid **deliberately**.
- **Residual risk.** The two `kind:'rebuild'` writers remain unbounded by contract (§8.3 states it). §8.4's
  best-effort bucket is undecided until Phase 3.

## Software laws applied (via `/skills-from-the-artificer`)

- **Greenspun's Tenth Rule** — *moved §8.3's shape.* Bounded mutation rides declared intent scope + the
  closed, typed `StateTransactionKind`, not an open per-write predicate or an allowlist.
- **Postel's Law** — *moved where the verify lives.* Bounded mutation is the strict-internal boundary
  (a verb is strict about what it writes), the same boundary ADR-3408 Decision 2 drew, enforced at the seam.
- **Hyrum's Law** — *moved the migration contract.* Residual-writer migration changes observable Tier-2
  output (`updated[]`; verbs' payloads callers and the verifier read); each migration PR discloses the delta.
- **Gall's Law** — *moved the migration order.* Sequenced phases (guard/type → verify → batched migration →
  composition), like ADR-3408's five, not a big-bang rewrite across the CRITICAL blast radius.
- **Goodhart's Law** — *moved the guard roster.* "0 raw-write bypasses" is a lagging metric; the roster pairs
  it with the declared authored-only scan surface and a positive control, never the zero alone (ADR-3408 §5).

## Governance

The nine defects are closed as duplicates, so this ADR + its children are the only record. File the children
as tracked `approved-enhancement` issues (an approved epic does not approve its children), each naming the
absorbed defect(s) it fixes with a failing-first regression as its evidence column. The epic stays open until
the final phase merges.

## Alternatives rejected

- **Amend ADR-3408.** Closed epic; §8 owners all frontmatter; `CONTRIBUTING.md` requires one issue = one
  ADR-or-PRD = one PR; ADR-3473 set the successor-not-amendment precedent.
- **Split `progress.*` into its own epic.** Rejected — splitting at a new granularity is the same move
  ADR-1769 D2 made, and it lets #4629 close with #4210/#4314 alive elsewhere, so "Done when" stops meaning the
  defect class is gone. The ownership collision that motivated it resolves by scoping Decision 6 (§8.5), not
  by splitting.
- **Seeded-then-drained `local/no-adhoc-state-write` ratchet.** Retired machinery (ADR-3473 §8.6, #3871) and a
  measured-and-removed detector (ADR-3408 Amendment 1: `stateReplaceField` co-occurrence, 29 FP:1 TP).
- **A parallel `StateWriteIntent` type.** Two owners for one concept — the defect class this epic closes.
- **Exempting whole-document writers by kind.** Leaves `milestoneSwitch` (a `kind:'open'` transition)
  unchecked; a broad-scope declared intent audits it instead.

## Non-goals

- Re-opening markdown structure / table / phase-id parsing (#1372, #2143, #2121 own those).
- Changing the STATE.md template format or any user-facing field name.
- Removing the `min()` cap without preserving the requirement it serves — §8.5 replaces the composition while
  keeping guarantee (a).
- Superseding ADR-3180 §7.6 — this inherits it and adds the composition rule it never stated.

## Cross-references

ADR-1769 (intent transitions — this ADR reverses its Decision 2 (iii)); ADR-1817 (rebuild derivability);
ADR-3180 §7.6 (rounding kernel + scope discriminator, inherited by §8.5); ADR-3408 §8.3/§8.4 (the frontmatter
write seam + report contract this extends); ADR-3473 §8.6 (successor precedent + the retired ratchet).

## Amendments

**Amendment 1 (2026-11-08) — §8.6 declared subject and expected prior (Phase 2b).** Six open
`confirmed-bug` issues (#4763, #4901, #4890, #4824, #4854, #4757; maintainer sweep on #4629, 2026-09-21)
are writes whose transform is applied correctly to the wrong phase, milestone or record. An intent of shape
`{ field, value }` verifies those writes as correct, because what it said was wrong. The maintainer accepted
the C2b proposal (#4629, davesienkowski 2026-09-23; ruling 2026-11-08): the intent declares its subject, and
the caller's snapshot is the expected prior within the declared scope. No new field is added for the prior,
because every `StateWriteIntent` already carries the caller's `snapshot` and `bodyDeltas`, which the executor
previously ignored by re-snapshotting under the lock. Phase 2b lands between C2 (the verifying executor) and
C3+ (caller migration), so no residual caller migrates twice.

**Amendment 2 (2026-12-24) — §8.6 as built (#7456).** Three cases that Amendment 1 did not decide, now part
of §8.6 and enforced by the `#7456` block in `tests/state.test.cjs`:

- **The entering move.** A write that moves the pointer to a new phase is about a phase the pointer does not
  name yet, so rule 3 alone would refuse it. It declares `pointerMove: 'enter'` and is verified on the result
  (`entering a phase is verified on the result`).
- **`ref: null`.** A milestone subject may carry `ref: null` (`a milestone subject with ref null is legal`).
  A `labelled` assertion under such a subject cannot be verified and is refused as `subject_not_landed`.
- **Appends without a prior.** A section that is only appended to needs no prior, so parallel appends both
  land (`parallel appends built from the same text both land, in order`). A prior that is given is compared
  (`an appended section with a differing prior is refused`).

Reviews of #7456 added these rules to the same block.

- **Pointer writes.** A pointer write is recognised by what the changes move, not only by the targets the
  intent names: a phase subject must be the phase the pointer named before and names after, and a milestone
  subject must declare a pointer target (`a pointer write is recognised by what it changes`). `advancePlan`,
  `beginPhase` and `completePhase` are pointer writes by their kind, also when no pointer value moves
  (`STATE_TRANSITION_POINTER_WRITES`, typed over every kind). `advancePlan` names no phase: a milestone
  subject that declares no pointer target is refused before anything is applied.
- **Every spelling.** The pointer check reads `Phase` in Current Position, `Current Phase` and
  `current_phase`, and refuses when one of them names another phase. `Current Phase Name` is the caller's to
  assert.
- **Comparing phase ids.** Two spellings that are both bare hyphenated ids as written (`11-01`, `11-01 of
  12`) are the same phase when all their parts are equal, leading zeros aside. A bare id ends at the end of
  the value or at any character that is not a letter, a digit or a hyphen; a `.` before a letter or a digit
  does not end it (`11-02: Login` and `11-02.` are `11-02`; `11-02-login` is a slug, and `11-02.1` is not
  `11-02`). In every other case the shared parser's phase key decides, so the `current_phase: 11` that sync
  writes for `11-01` is no conflict.
- **Leaving.** `pointerMove: 'leave'` takes a phase subject, and needs a pointer to leave.
- **Labels.** Every line of a list entry, new or old, needs that entry's label, and the first phase label in
  a line is the one that counts. A milestone label must stand in the entry line.
  A line outside a list that names another phase first is refused.
- **Appends.** A placeholder line goes when it is a paragraph of its own and there is no list item and no
  table row before the section's first child heading. A placeholder line is a "nothing here" wording
  (`isNothingWording`, the readers' list). An append removes only those wordings, while readers also skip the
  template's description lines. A description paragraph or a comment stays, and so does a wording that answers
  a line ending in `:` or `?`, or one in a code fence. A wording ending in `yet` never answers: it is always a
  placeholder. A wording inside a block comment is no placeholder, as for the readers (`blankBlockComments`).
  An append needs no prior when every other line that was there is still there, in order. Headings follow the
  shared rule `isStateEntryHeading`; readers also take `Decisions Made` at any level. A writer still ends a
  section at level 2 or 3, as the commands do, until #7458. An append writes to the first heading of any alias
  at level 2 or 3, while the assertion and `set-section` look for the exact name, so an intent that declares
  another name than the file's heading is refused with nothing written; #7458 declares the heading found in
  the file.
- **Transitions.** `STATE_TRANSITION_POINTER_WRITES` says for every kind whether it is a pointer write and
  which phase it names. A transition that names a phase (`beginPhase`, `completePhase`, `plannedPhase`) needs
  a phase subject, and that phase; otherwise it is `subject_mismatch` before anything is applied, whatever
  the intent declares, `enter` and `leave` included.
- **Added fields.** In the scope check, a declared body field that was absent may stand as one new line, with
  all other text of that section as the declared changes leave it (`plannedPhase` recording `Also planned:`,
  #6509).

**Amendment 3 (2026-12-24): a run-time guard pairs with the Axis-2 lint (#5120).** The Axis-2 lint's roster row
was guarded only by `findRawStateWrites`, which reads the syntax tree of one authored file at a time (#5279): it
does not follow a value passed into a function or read from another file. Its header gives examples of what it does
not follow, not all of it: a path used as a `Map` key and written through `for (const [k, v] of m)` is missed too.
The roster row added beside it (maintainer ruling on #6111, 2026-11-14) checks values instead: during
`npm test`, a write it records (the shapes `docs/TESTING-SUITES.md` lists) from product code whose destination
basename is `STATE.md` fails the run unless the write seam makes it or it is a rename or copy from a file named
STATE.md, and unless the process holds the STATE.md lock (on both ends, for a relocation). The lint judges the
authored source it scans (the scan surface above), whether or not that code runs; the run-time check sees values
on the paths the suite executes.

**Amendment 4 (2026-12-24) — §8.5 composition formula (#7455).** The rule's three properties are unchanged. The
composition that satisfies them replaces `min(planFraction, phaseFraction)`: every declared phase counts
equally and an open phase earns credit for each finished plan. A reported percentage can therefore differ
from the earlier value for a milestone with an open phase.

**Amendment 5 (2026-12-25) — §8.4 decided, and the first commands on the executor (#7458).** `add-decision`,
`add-blocker`, `resolve-blocker`, `add-roadmap-evolution`, `record-metric` and `record-session` write through
`applyStateWriteIntent`. The rules below are enforced by the `#7458` blocks in `tests/state.test.cjs`.

- **§8.4.** Decided by the maintainer on 2026-12-24: a separate `skipped` list, as §8.4 now says. The output of
  `record-session` names only what its writer left alone, not a field that the call did not pass; the
  executor's result lists both.
- **The sync's own refresh.** Every write also runs the frontmatter sync, which refreshes values the caller never
  declared: `state_head` after each commit, `last_activity`, `status`, `progress.*`, the first `Progress` line
  and others. An intent that carries `syncRefresh: 'expected'` is compared with a second side: the file as the
  same sync leaves it when the caller changes nothing. A frontmatter key or body unit that ends up as it does
  there is the sync's change. Any other change outside the scope is refused as before (§8.3), and without the
  flag every change counts. A list of keys was rejected: a key missing from it would turn a working command into
  a failing one.
- **Section targets.** An assertion can name its section by what it is (`section`: decisions, blockers, session,
  or a heading, optionally inside a parent) instead of by exact heading text. One function,
  `resolveStateSection`, answers for the operation, the scope check and the report, on the text under the lock
  and again on the text to be written; `updated` names the heading the file has. A list section ends at the next
  heading of level 1 to 3, for the readers and for these commands, which closes the exception that Amendment 2
  left for them. `state prune` still ends it at level 2 or 3, until it is migrated (#7462). A section named by its
  heading, and the session section, end at the next heading of the same or a higher level.
- **Operations without a prior.** `append-entry`, `remove-entries`, `insert-table-row` and `set-session-fields`
  work out their edit from the text under the lock and claim nothing about an earlier read. So rule 4 of §8.6 asks
  no prior of them, and two commands at once both land. A field that such an operation may write says
  `prior: 'none'`. `set-section` and `set-field` still need a prior.
- **Labels of a declared entry.** A declared entry is judged by its first line, so a later line of it may name
  another phase. The subject of a command without `--phase` is the milestone; the label it prints from the phase
  pointer is not a claim.
- **Created parents.** When an operation has to add the parent of its section, that heading is in scope, and
  nothing else is.
- **Unreadable additions.** An entry that lands inside a code fence that is never closed is refused as
  `required_assertion_missed`: no reader would see it.
- **Entries are not fields.** The sync reads some frontmatter keys, `progress` included, from a body line wherever
  it stands. Other commands read or write further labels the same way, such as `Plan` for `advance-plan`. When a
  reader or writer would take a line that the write added to a declared section, that label is outside the scope and
  the write is refused. The place of the line decides, not its value: an empty value, or the same value as before,
  makes no difference. `STATE_BODY_LABELS` lists these labels; a command that takes a new label from the whole body
  adds it there. Excepted are a key that is declared, and a session field in the session section. So an entry text
  with a `**Status:** Completed` line cannot change the project's status, now or at the next field write. An added
  line that no reader or writer would take, such as one below the real line in the same form, is written. A line that
  stood in the file before never makes a write out of scope, except a code fence that is never closed. So an entry
  that holds one can be removed, and an entry can be added beside it. A `Progress` line that only the sync redrew, in
  a part of the file that the operation left alone, is the sync's change.
- **Empty pointers.** A pointer line without a value names nothing, whether or not a space follows it, so trimming
  that space is not a pointer move.

**Amendment 6 (2026-12-25) — the field commands on the verifying executor, and the placeholder name (#7459, #4316).**
`state patch`, `state update`, `state update-progress` and the paused-status repair of `state session-resume` run
through `applyStateWriteIntent`. The rules below are enforced by the `#7459` blocks in `tests/state.test.cjs`,
`tests/session-verbs.test.cjs` and `tests/roadmap-parser.test.cjs`.

- **Expected values from the change itself.** `patch` and `update` write what the caller named, by rules of their
  own (which line, which bold form). An intent with `expected: 'transition'` takes each field's expected value from
  the result of that one change, under the lock, and compares it with the file. A field that the change did not
  find is not asserted; the command reports it as `failed` or `updated: false`, exit 0, as before. A field that it
  wrote and that the file does not hold afterwards is `required_assertion_missed`, exit 1. An intent without
  the marker still has to state its values.
- **Its scope.** The frontmatter keys such a write may change are those of its named fields, `progress.*` where a
  named field asks for a recount, and what the sync makes of the unchanged file (Amendment 5). The body is compared
  line by line, first with the change's own result, where only the lines of its fields may differ, then with
  the text to be saved, where only the sync's own changes may be added. Anything else is out of scope (§8.3).
- **`Progress` is best-effort.** Where phases are measured, the sync draws the measured percent over a given one. The
  command then says so and names the measured percent. On a line that the readers do not read, such as
  `**Progress**: 50%`, nothing would be recounted, so there it is required.
- **Read-then-write commands work under the lock.** `refresh-progress-line` and `clear-paused-status` test their
  conditions and count the disk on the locked text, with the scan cache cleared. They need no prior.
- **`target: 'frontmatter'`.** The paused repair changes the `status` key while the body `Status` line stays, so an
  assertion can name the key alone. A refused or failed repair never ends the resume; it is the `reason` in its output.
- **The subject** (§8.6) of these four writes is the stored milestone. The list of pointer targets is unchanged. A field
  write that names `Plan` declares the pointer by that, because the `Plan` line is one of the pointer's values.
- **The keys follow the written line.** The writer takes `**Field**: value`, with the colon outside the bold, and the
  readers do not, so a write reported success while the frontmatter kept the old value. The readers stay as they are:
  ADR-3180 §7.7 rejects widening `stateExtractField`, and a wider reader took the lines of archive sections. The line
  keeps its spelling (#6922). Instead `state update` and `state patch` decide, for any spelling and for each key of a
  written line, where its value comes from:

  | The written line gives the key | Another line gives it | The key becomes |
  |---|---|---|
  | yes | no, or the same value | what the lines say |
  | yes | another value | what the written line says, if the sync reads that line first or only it stands in Current Position; otherwise the write is refused |
  | no | | what the sync makes of the same command on a line spelled `Field: value`, as before |

  "Another line" means a line the sync reads: not one spelled `**Field**: value` that this command did not write. A
  conflict on `progress.total_phases`, which the sync recounts, is refused only when the key would change. A line
  without a value gives nothing: an emptied one, or `Phase: Not started`, which has no number. Values are compared by
  what the key becomes: `Executing Phase 1` and `In progress` are one status, `01` and `1` one phase.

  The command runs the sync on the changed file and on a copy without the stored keys and without the lines that the
  written one goes before, and sets the keys that differ. So a key that an earlier write left outdated is corrected,
  also when the line already had the given text. When only the written line stands in Current Position, the next
  `state sync` that writes takes the other line again, as before. `**Progress**:` is always refused, because the sync
  counts and draws that field itself.

  Own rules for lines without a value were tried and dropped: which other line should then count, and whether the
  stored key should stay, had a wrong answer for some file each time. The issue asks for written values only.
- **Second keys.** `Phase` also feeds the phase's name, `Last Activity` its description. They never cause a refusal: where
  another line gives a different one, the sync's reading stands. A name that no line gives goes when the phase changes and
  stays when it does not, also when its own line was emptied; this is the one difference from the sync's result. While
  the sync still finds a name line elsewhere, such as in an archive, its result stands. `Current Phase` feeds only the
  number, `Paused At` only `paused_at`.
- **Closed fences hide fields.** The frontmatter readers take no field from a line in a closed code fence, as the field
  writers already did.
- **A placeholder is not a name.** `getMilestoneInfo` gives `name: null` for a ROADMAP heading that only holds the
  name's place: the word `milestone`, or a template slot such as `[Name]`, with nothing but brackets, punctuation and
  status words around it. The scope is not lowered: `phases clear` chooses an archive folder by it. A test on
  "starts with milestone" was rejected, because it discards names such as `milestone-tracking`. A stored name
  is restored only when it is not the bare word `milestone`: `Milestone (Payments rewrite)` may be a name someone chose.
  The bare word is the template placeholder and is skipped there, but the generic carry-forward loop copies a stored
  `milestone` back while the ROADMAP heading gives no real name, so a placeholder that an earlier write stored stays
  until the heading has a real name (#7741).

**Amendment 7 (2026-12-26) — `advance-plan` takes its position from the plan files (#7460, #3830).** The command
added one to the number in STATE.md, so a wrong number stayed wrong. The owner decided on 2026-12-24: correct the text
from disk, name the old and the new position, and refuse when no plan files are readable.

- **One position rule.** `phasePlanPosition` gives the first live plan without a completion record, its place among the
  live plans in file-name order, and their number. `advance-plan` and `begin-phase` use it, and it agrees with the
  `open_plans` of `phase-plan-index`. A blocked plan is open (#7392), a superseded one is not counted.
- **Read under the lock.** The declared change `advance-plan` clears the scan cache and reads the phase, its folder and
  the plan files on the locked text. The pure core gets the result; without it, it throws. It never counts.
- **Every line it writes is declared.** The change reports each line with its value. One field may stand twice, in a
  header and in Current Position, so an assertion can account for one line alone (`place`, set by the executor).
- **Two spellings with different numbers are both corrected.** The refusal of #3791 (`ambiguous_plan_position`) existed
  because nothing could say which number was right. The files can. The same holds for two totals.
- **Reversed.** Without a readable folder the phase was completed (#4067); now nothing is written. A plan without a
  SUMMARY was passed over (kept by #7392); now the position stays on it, in whatever order the plans finish.
- **Which lines.** With a Current Position section, the position is read above the first level-2 heading and in that
  section, elsewhere only when neither has a line for the current plan. A total found only elsewhere makes the position
  readable and claims nothing. Those two places are written. For `Current Plan`, its total, `Status` and
  `Last Activity`, so is the line the field reader takes, when it stands above the section (#397) or neither place
  answers for the field; `Plan` never elsewhere. Without that section it is the whole body, as before.
  Where the field reader and the field writer take different lines of one place, both are corrected.
- **`Status`** follows the files: complete when every plan is done, `In progress` once one is. A `Status` that means
  executing or paused stays when no finished plan moved the position. Text of the user's own always stays.
- **A frontmatter that says something else.** The field reader (#2177, ADR-3180 §7.7) can take a line of another
  section, or miss a spelling, and the frontmatter follows it. The write stands. Each call that found a
  position compares the frontmatter it ends with to its position and lines, and lists a key that differs in `skipped`
  (§8.4) as `frontmatter_differs`, with a warning. It names no cause.

**Amendment 8 (2026-12-26) — the three phase commands declare their phase (#7461, #4315).** Where the text had no line
for the phase number, `planned-phase` moved the name, left the number and exited 0.

- **All or nothing.** `begin-phase` and `planned-phase` declare `enter` with their phase as subject. After the write
  every spelling of the number names that phase, at least one stands, and every name beside it is that phase's.
  Otherwise nothing is written and the exit code is 1. A file that an older version left half-written is repaired by the
  next call: a resume needs the pointer to name the phase, not only `Status`.
- **Worked out under the lock.** The three changes read the locked text, so the section they replace claims no earlier
  read (`prior: 'none'`); every other caller still needs one. What they settle there is judged by the executor like the
  declaration: the name, the `Also planned` entry, and that no pointer moves because another phase executes.
- **One id.** A command has one phase id: the one given, trimmed and written whole. After the write the lines and
  `current_phase` hold the same text, never a shorter form (`11` beside `11-01`) or another padding. `complete-phase` keeps
  the spelling the file records for that phase when it can read that id whole, else it writes the given one. One comparison, with the project's convention, says whether two ids are one
  phase; `3-01` and `3-02` are two. The lines say which phase the file is on; the key does only where no line names one. In
  stored text a plain word, or a letter prefix that is not the project's code, belongs to an id only when the project lists
  it, the command asks for it, or these commands wrote it: their marker on the `Phase` line, or their text in `Status` or
  `Last Activity`. The key proves nothing, because the sync copies the `Current Phase` line into it.
- **The position line says what executes.** While the `Phase` line, or without one a `Current Phase` header with
  `Executing Phase N`, names another executing phase, `planned-phase` writes only `Also planned`; with no section to hold
  that entry it is refused.
- **`complete-phase` moves nothing.** The pointer stays on its phase, and the command also runs on a file that names no
  phase. The completion must land in the lines the file has, `Status` or the `Phase` line; with neither it is refused.
  A custom word that neither the project lists nor the file names stays unresolved, as before, and nothing is written.
- **No name given.** Owner, 2026-12-26: for another phase the name comes from the ROADMAP; without one the old name goes,
  and a `Current Phase Name` line that would keep it refuses the write. This reverses #3834 and #5369 for a changed
  number, where the old name stayed beside the new number. For the same number the name stays.
- **One section.** The writers take the Current Position section that the readers take: the first heading of level 2 or 3.
- **A block that does not parse** (#3881) keeps its bytes. No key is required there; the body lines are judged as always.
- **The milestone claim** that `begin-phase` takes is put back as it was when the write is refused or fails.
- **Recounted keys.** A write that names fields and recounts takes every `progress.*` key from its sync, also where it
  wrote a line that the count reads. The value must still be the one the sync alone composes.

## Citation notes (symbol anchors, for the child issues)

- #4551: `src/state.cts:1711`, scoped to the Blockers `sectionSpan.body` slice — unanchored **within** the
  section, not the whole body. A "whole body" test is a false premise.
- #4314: `plannedPhaseCore` (`src/state-transition.cts:~2193–2290`); the `total_plans` write is inside it.
  Cite the symbol, not the line.
- Caller counts are method-dependent (~9–11 `transitionCore` vs ~16–18 `readModifyWriteStateMd`); the
  load-bearing fact is the gap = the residue.
