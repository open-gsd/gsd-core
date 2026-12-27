Apply response_language to all user-facing prose — narration between tool calls, status updates, progress notes, and findings included; preserve code, paths, and identifiers.

<!-- gsd:loop-host
step: code-review
points: code-review:post
agent-roles: orchestrator
produces: REVIEW-DISPOSITION.md
consumes: REVIEW.md
-->

# `code_review_gate` — report the review and record a per-finding disposition

Read and executed by the `code_review_gate` step of `execute-phase/steps/verify-phase-goal.md` (the shared verification action `execute-phase.md`'s `verify_phase_goal` runs), immediately after code review
returns.

From the caller: `PHASE_DIR`, `PHASE_NUMBER`. This step derives everything else.

It lives here rather than inline in the parent because `execute-phase.md` sits against two size
ceilings — the XL hard cap in `tests/workflow-size-budget.test.cjs` and the frozen ADR-857
pre-phase-6 ceiling in `tests/claude-orchestration.test.cjs` — and both are red lines to be kept
under, not budgets to spend.

**What it is for.** The counts the gate prints say how many findings there were, not what happened
to any of them. Without a record, the phase directory carries no answer to *what happened to CR-01*
and a phase can reach `phase.complete` with a Critical standing and no trace it was ever seen.

**Why a sibling artifact rather than a section inside REVIEW.md.** `--auto`'s re-review loop
rewrites REVIEW.md on every iteration, so a ledger kept inside it would not survive the next pass;
and REVIEW.md has a single writer, `gsd-code-reviewer`, which this step is not.

**Advisory — it never blocks.** Every failure path reports and steps over.

**Check results using deterministic path (not glob):**
```bash
# PADDED must survive a DOTTED phase number, of ANY segment count. This step is dispatched from
# exactly TWO places: `execute-phase.md` (`code_review_gate`) and `code-review-fix.md`
# (`record_disposition`). Only the second validates anything -- `code-review-fix.md`'s PADDED_PHASE validator anchors
# `^[0-9]+[A-Z]?(\.[0-9]+)*$`, an unbounded `*` widened by #4568 and a letter axis widened by #4744, so it accepts `03.1`, `23.1.2` AND `12A`.
# `execute-phase.md` applies NO shape gate at all, so this fence is not mirroring an upstream
# guarantee; it IS the guarantee. (`code-review.md`'s own PADDED_PHASE validator is identical but never
# dispatches this step. It was cited here as a caller for several rounds and is not one.) And
# `printf "%02d"` cannot format one: bash prints `invalid number` and exits 1, which under
# `set -euo pipefail` aborts this step on its FIRST line -- the loudest possible failure from
# the gate that promises never to block, and it takes the whole phase's review reporting with
# it. Pad the integer part only and carry the sub-number verbatim, so 3.1 -> 03.1, 23.1.2 ->
# 23.1.2 and 3 -> 03. The segment count is deliberately NOT bounded here: the canonical
# grammar in src/phase-id.cts (`PHASE_NUMBER_TOKEN_SOURCE`, #2128) is unbounded in segments,
# and #4568 widened the one dispatcher that validates to match it on that axis, so a guard
# narrower than that dispatcher means no ledger for a phase id the dispatcher already accepted.
# On failure NO path is built and the fence refuses by name: advisory means advisory, and it
# also means never probing a path assembled out of a value we just rejected.
# VALIDATE, THEN FORMAT -- never format and fall back on failure. `printf "%02d" abc` writes
# `00` to stdout BEFORE it fails, so a `$(printf ... || printf %s ...)` fallback CONCATENATES
# the two and yields `00abc`; `08` fails the same way as invalid octal, giving `0008.1` for a
# legitimate `08.1`. Both were driven. `${PHASE_NUMBER:-}` because an UNSET input must not trip
# `set -u` in a step that promises not to abort. Those printf failures are why this block VALIDATES
# instead of formatting; the pad itself performs NO arithmetic since round 14 (see the
# `case "${#_dig}"` line below), so it has no octal hazard to guard and needs no `10#`. `10#`
# survives in this step only where it still belongs -- on the severity COUNTS, which really are
# numbers being added.
# VALIDATE THE WHOLE VALUE, then format -- and on failure build NO path at all.
# Carrying an unusable value verbatim was the first draft and it was worse than the bug it
# replaced: PHASE_NUMBER is interpolated into a file path, so `../../etc/passwd` produced
# `${PHASE_DIR}/../../etc/passwd-REVIEW.md`, where the old `printf "%02d"` had at least
# mangled it to `00`. `code-review-fix.md`'s PADDED_PHASE validator already checks `^[0-9]+[A-Z]?(\.[0-9]+)*$` against its
# own PADDED_PHASE -- the padded form, not the raw PHASE_NUMBER this step is handed -- while
# `execute-phase.md` validates nothing at all; this step has two call sites and validates for
# itself rather than trusting either. Anything else yields an EMPTY PADDED and the blocks
# below refuse to build a path from it.
# PHASE_DIR is checked for NON-EMPTINESS ONLY. Both inputs come from the caller's init query, so
# neither is raw user input; only PHASE_NUMBER has a SHAPE (`^[0-9]+[A-Z]?(\.[0-9]+)*$`) to check
# against. A filesystem path admits `..` and symlinked parents alike, so a shape
# check here rejects working setups and proves nothing. Residual: PHASE_DIR may itself be a symlink
# and the ledger is written through it -- left alone, and not a security boundary.
_pd="${PHASE_DIR:-}"
_pn="${PHASE_NUMBER:-}"
_ok=1
[ -n "$_pd" ] || _ok=0
case "$_pn" in
  ''|*[!0-9.A-Z]*) _ok=0 ;;   # empty, or any character outside [0-9.A-Z] -- this is the traversal fence
  .*|*.)           _ok=0 ;;   # leading or trailing dot
  *..*)            _ok=0 ;;   # EMPTY SEGMENT. The three arms plus the letter-axis block below
                              # accept exactly digits[LETTER](.digits)* -- byte-congruent with the
                              # callers' ^[0-9]+[A-Z]?(\.[0-9]+)*$ -- rather than merely wider than
                              # the retired `*.*.*` arity bound, which masked `1..2` by accident.
esac
# THE LETTER AXIS. The canonical grammar (src/phase-id.cts) is digits, an OPTIONAL single uppercase
# letter, then dotted digit segments -- `12A`, `3A`, `23A.1.2`. #4744 (#4660) widened the six
# shell/markdown mirrors to it after this branch was cut, and its lint ratchet then flagged this
# step as the one letterless mirror left. The character class above admits the letter; these
# arms pin WHERE it may sit -- only as the last character of the integer part, at most once --
# so `23a`, `A23`, `2A3`, `23AB` and `23.1A` are all refused.
if [ "$_ok" = "1" ]; then
  _int="${_pn%%.*}"
  case "$_pn" in *.*) _sub=".${_pn#*.}" ;; *) _sub="" ;; esac
  _let="${_int##*[0-9]}"                              # what trails the last digit: '' or the letter
  _dig="${_int%"$_let"}"
  case "$_dig" in ''|*[!0-9]*) _ok=0 ;; esac          # the integer part must be digits first
  case "$_let" in ''|[A-Z]) ;; *) _ok=0 ;; esac        # at most ONE letter, uppercase
  case "$_sub" in *[!0-9.]*) _ok=0 ;; esac            # no letter in any later segment
fi
# LENGTH-BOUND EACH COMPONENT SEPARATELY -- and the REASON changed at round 14, so read this rather
# than inherit it. It used to be integer overflow: the pad ran `$((10#$_int))`, bash integers wrap at
# 2^64, and a 54-digit value yielded -7908320945662590977 SILENTLY as the padded phase. The pad is a
# string pad now and converts nothing, so that overflow is unreachable and its rationale is dead.
# WHAT THE BOUND STILL DOES, stated narrowly because the obvious wider claim is FALSE: it bounds each
# SEGMENT, and NOTHING here bounds the COMPOSITE. Every segment is joined into ONE filename
# component and depth is unbounded, so a per-segment bound does not enforce a filename limit --
# driven at round 14: thirty 8-digit segments yield a 278-character PADDED and a 294-character name
# against a NAME_MAX of 255. That is a real residual of this validator, it predates the pad change,
# and it is named here rather than papered over with a filesystem rationale the bound does not
# deliver. The bound belongs on the INTEGER PART: applied to the whole value it rejected
# `12345678.1`, whose integer part is a legal 8 digits, while accepting `1.123456` -- an accidental
# bound on the composite that was both too strict and too loose. Every later segment is bounded too,
# on the same narrow reading.
# THE LOOP IS THE POINT, and it is what makes the heading above TRUE. The earlier form bounded
# `${_pn#*.}` -- the WHOLE tail after the first dot -- which is one component only while the id
# has at most two. Once N-segment ids are accepted (see the shape arms), that form rejects
# `1.1234567.1`, whose every component is a legal 7-or-fewer digits, purely because the tail
# measures 9 characters. That is the composite bound this comment already called "too strict",
# surviving one level up. Walk the segments instead, so the rule is per-component in fact and
# not only in the heading. The loop terminates on any string the shape arms admit: each pass
# strips a leading `<seg>.`, and the no-dot pass clears $_rest.
if [ "$_ok" = "1" ]; then
  _rest="$_pn"
  while [ -n "$_rest" ]; do
    case "$_rest" in
      *.*) _seg="${_rest%%.*}"; _rest="${_rest#*.}" ;;
      *)   _seg="$_rest";       _rest="" ;;
    esac
    # The bound is on the DIGITS: a letter suffix is one character the digit bound has no
    # stake in, so `12345678A` is within it exactly as `12345678` is.
    case "${_seg%[A-Z]}" in ?????????*) _ok=0 ;; esac
  done
fi
if [ "$_ok" = "1" ]; then
  # padStart(2,'0'), EXACTLY, and as a STRING -- the canonical normalizer left-pads the digit run to a
  # MINIMUM of two and otherwise preserves it, so arithmetic is the wrong tool. `printf "%02d"
  # "$((10#$_dig))"` agreed on `8`/`08`/`09` and silently DISAGREED on every longer leading-zero run:
  # `008` -> `08`, `0008A` -> `08A`, resolving a REVIEW.md path init never writes. Driven at round 14
  # by the property that asserts agreement with `normalizePhaseName` over generated ids; the 13-shape
  # matrix that preceded it sampled no run longer than two and could not see it. Dropping the
  # arithmetic also RETIRES the octal hazard `10#` existed to work around, rather than guarding it.
  # The letter and any dot segments ride along verbatim, as the canonical padder does: `3A` -> `03A`.
  case "${#_dig}" in 1) PADDED="0${_dig}${_let}${_sub}" ;; *) PADDED="${_dig}${_let}${_sub}" ;; esac
else
  PADDED=""
fi
# REFUSE BEFORE BUILDING ANY PATH. An unusable input yields an empty PADDED above, and the
# earlier placement -- after the assignments -- meant a rejected value still had
# `${_pd}/-REVIEW.md` assembled and stat'ed before the refusal fired. Nothing is constructed
# from a value we have already rejected.
if [ -z "$PADDED" ]; then
  echo "Code review reporting skipped (unusable phase number or directory: '${PHASE_NUMBER:-}')"
  return 0 2>/dev/null || exit 0
fi
REVIEW_FILE="${_pd}/${PADDED}-REVIEW.md"
DISPOSITION_FILE="${_pd}/${PADDED}-REVIEW-DISPOSITION.md"
# Extract ONLY the leading frontmatter block: `sed -n '/^---$/,/^---$/p'` re-opens its range
# on a body `---` and runs to EOF, which leaks body lines into the scan. That leak is benign
# for a key the frontmatter always carries (the first match still wins) but NOT for an
# optional one — a review with no `findings:` block and a body `total:` line would otherwise
# report the body's number as the count. Stop at the closing delimiter instead, and strip CR
# first so a CRLF-authored review neither breaks the delimiter match nor injects a carriage
# return into the message below (DEFECT.FRONTMATTER-SCALAR-BROAD-GREP).
# Buffered, and emitted only if the CLOSING delimiter was actually seen: an unterminated
# frontmatter block would otherwise run to EOF and hand the whole review body to the reads below,
# defeating the scoping entirely.
# Guarded and `|| true`: this step is advisory, so a REVIEW.md that is missing, a directory, or
# otherwise unreadable must leave the counts empty and let execution continue — never abort the
# step under `set -e`/`pipefail`.
# REVIEW_READ records that the file was actually OPENED, separately from what it yielded. An
# absent or unreadable review and a present-but-unparseable one both leave every value below
# empty, and the reporting arm used to treat the two identically -- silence -- so a REVIEW.md
# with three criticals and an unterminated frontmatter read exactly like a clean review. A
# malformed report must not read as a clean one; the arm below tells them apart on this flag.
REVIEW_FM=""
REVIEW_READ=0
if [ -f "$REVIEW_FILE" ] && [ -r "$REVIEW_FILE" ]; then
  REVIEW_READ=1
  REVIEW_FM=$(tr -d '\r' < "$REVIEW_FILE" 2>/dev/null | LC_ALL=C awk 'NR==1{if($0!="---") exit; next} /^---$/{closed=1; exit} {buf = buf $0 "\n"} END{if (closed) printf "%s", buf}' || true)
fi
# `|| true` on every read: under `pipefail` a non-matching `grep` exits 1, and an assignment
# whose command substitution fails aborts the step under `set -e`. An advisory gate must survive
# a REVIEW.md with no frontmatter at all.
# STATUS TAKES THE SAME PARSER AS THE COUNTS, and it is the read where truncation costs most. Under
# `cut -d: -f2` the valid YAML scalar `status: clean:junk` arrived as the bare `clean` -- so an
# unusable status SILENTLY took the clean arm, suppressing both the report and the ledger. `-f2-`
# keeps the whole scalar, `clean:junk` matches no arm, and the step reports. Found by the round's
# fourth adversarial pass as a sibling of the count-parser class, in the same file.
REVIEW_STATUS=$(echo "$REVIEW_FM" | LC_ALL=C grep -m1 "^status:" | cut -d: -f2- | LC_ALL=C sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//' || true)
# The counts belong to the `findings:` MAPPING, not merely to the frontmatter, and the scoping now
# goes all the way there. `^[[:space:]]*total:` matches any indented key anywhere in the block, so
# a top-level key later named `total:`, `info:` or `critical:` was picked up ahead of the nested
# one — the extensive comment above is about scoping the frontmatter, and the scoping stopped one
# level short of the mapping the values actually live in. `status:` was never exposed: it is
# anchored to column 0 because it IS top-level.
# The awk selects the `findings:` block and stops at the next column-0 key, so the reads below can
# only see keys nested under it. Block 2 derives REVIEW_TOTAL through the same filter.
# `blocker:` is the documented tier-equivalent of `critical:` (gsd-code-reviewer.md § "Label
# equivalence") — accept either, exactly as code-review.md's present_results already does.
REVIEW_FINDINGS_FM=$(echo "$REVIEW_FM" | LC_ALL=C awk '/^findings:[[:space:]]*$/{f=1; next} f&&/^[^[:space:]]/{exit} f' || true)
REVIEW_CRITICAL=$(echo "$REVIEW_FINDINGS_FM" | LC_ALL=C grep -E -m1 "^[[:space:]]*(critical|blocker):" | cut -d: -f2- | LC_ALL=C sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//' || true)
REVIEW_WARNING=$(echo "$REVIEW_FINDINGS_FM" | LC_ALL=C grep -E -m1 "^[[:space:]]*warning:" | cut -d: -f2- | LC_ALL=C sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//' || true)
REVIEW_INFO=$(echo "$REVIEW_FINDINGS_FM" | LC_ALL=C grep -E -m1 "^[[:space:]]*info:" | cut -d: -f2- | LC_ALL=C sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//' || true)
REVIEW_TOTAL=$(echo "$REVIEW_FINDINGS_FM" | LC_ALL=C grep -E -m1 "^[[:space:]]*total:" | cut -d: -f2- | LC_ALL=C sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//' || true)
# ONE PARSER FOR THE WHOLE STEP. These reads used `cut -d: -f2 | tr -d ' '`, which repairs a
# malformed scalar into a number twice over: `tr -d` deletes INTERNAL spaces (`1 0` -> `10`) and
# `-f2` keeps only the SECOND FIELD (`1: junk` -> `1`). Block 2 was tightened first, which left the
# two fences disagreeing about the same bytes -- driven: `critical: 1 0` made this block print
# `10 findings -- 10 critical` while the ledger recorded three rows and no shortfall. A console line
# and a ledger contradicting each other is the exact confusion this PR exists to remove, so the fix
# is one parser rather than a disclosed divergence. `-f2-` keeps the whole scalar; only the ends are
# trimmed. A repaired number is not a number.
# LC_ALL=C ON EVERY `grep`/`sed` IN THESE READS, and it is load-bearing rather than cosmetic: the
# POSIX classes are LOCALE-DEFINED, and glibc's C.UTF-8 puts U+2003 (and U+1680, U+2000-U+200A,
# U+205F, U+3000) in BOTH [[:space:]] and [[:blank:]], where C and en_US.UTF-8 put them in neither.
# Unpinned, `status: clean<U+2003>` trimmed to `clean` under one locale and stayed unusable under
# another -- the same silent suppression as the `clean:junk` truncation, reachable only on some
# machines. Pinned to C the class is exactly {space, tab, NL, VT, FF, CR}, which is what the mirror
# in tests/code-review-pipeline-regression.test.cjs spells out literally, so the two agree by
# construction rather than by coincidence of locale.
# The breakdown is reportable only when ALL FOUR counts are numbers. Deciding on REVIEW_TOTAL
# alone would still emit `6 findings —  critical` for a review carrying a total and nothing else.
REVIEW_COUNTS_OK=1
for _c in "$REVIEW_TOTAL" "$REVIEW_CRITICAL" "$REVIEW_WARNING" "$REVIEW_INFO"; do
  # Length-bounded as well as digit-only: bash integers wrap at 2^64, so a 20-digit count
  # arrives at the sum below as 0 and an inconsistent breakdown passes. No real review
  # reports nine digits of findings.
  case "$_c" in ''|*[!0-9]*) REVIEW_COUNTS_OK=0 ;; ?????????*) REVIEW_COUNTS_OK=0 ;; esac
done
# Numeric is necessary and not sufficient. `total: 0` beside `critical: 1` is four valid numbers
# that render the self-contradicting line `0 findings — 1 critical, 0 warning, 0 info`. An
# inconsistent breakdown is unavailable for the same reason a partial one is: half-true is worse
# than withheld, and the countless form is already the documented fallback.
# `10#` on every operand: bash infers the base from a leading zero, so a review reporting
# `critical: 08` makes $(( )) fail with "value too great for base". The CONSEQUENCE stated here
# used to be "takes the whole advisory step down under `set -e`", and that is WRONG: the
# arithmetic sits inside an `if` condition, a TESTED context, where `set -e` is inert. What
# actually happens is that the consistency check is SKIPPED -- which the regression suite
# already records. Skipping it is still the wrong outcome for a check whose whole job is
# refusing a half-true breakdown, so `10#` stays; only the account of what it prevents is
# corrected. The values are already digit-only by the loop above.
if [ "$REVIEW_COUNTS_OK" = "1" ] \
   && [ "$((10#$REVIEW_CRITICAL + 10#$REVIEW_WARNING + 10#$REVIEW_INFO))" -ne "$((10#$REVIEW_TOTAL))" ]; then
  REVIEW_COUNTS_OK=0
fi
# EMIT — inside the fence, on every reporting arm. Until this block existed, the fence computed six
# values and printed none of them, and the prose below then asked the agent to display four of them.
# The shell exits at the closing fence and the agent sees only stdout, so those values were
# unobtainable: the message could not be rendered, and the whole block was decorative. That is the
# rule block 2 states about itself — a prose-only gate on a value no later block can see is not a
# gate — applied to the block that is this step's primary deliverable rather than only to its
# sibling. The status arm is re-derived here, not left to the reader, for the same reason.
case "$REVIEW_STATUS" in
  '')
    # NO STATUS is not NO REVIEW. When the file was read and yielded no status -- unterminated
    # frontmatter, no frontmatter, no `status:` key, a zero-byte file -- the review is
    # UNPARSEABLE, and saying nothing would make it indistinguishable from a clean one. State it,
    # without the breakdown (there is none to trust) and without the --fix suggestion (nothing
    # here proves there are findings to fix). An absent or unreadable review stays silent: there
    # is nothing to describe, and guessing is the failure the guard above exists to prevent.
    if [ "$REVIEW_READ" = "1" ]; then
      echo "Code review status unparsed: REVIEW.md is present but its frontmatter has no parseable status; severity counts unavailable."
    fi
    ;;
  clean|skipped) ;;   # nothing to report; block 2 still reconciles an existing ledger
  *)
    if [ "$REVIEW_COUNTS_OK" = "1" ]; then
      echo "Code review: ${REVIEW_TOTAL} findings — ${REVIEW_CRITICAL} critical, ${REVIEW_WARNING} warning, ${REVIEW_INFO} info."
    else
      # A REVIEW.md written without a `findings:` block has no counts to report, and any count that
      # is empty, non-numeric, over-long or inconsistent makes the whole breakdown unavailable
      # rather than half-filled. Half-true is worse than withheld.
      echo "Code review found issues."
    fi
    echo "Consider running: /gsd:code-review ${PHASE_NUMBER:-} --fix"
    ;;
esac
```

**Display that block's stdout verbatim.** It prints the severity breakdown when all four counts are
numeric and mutually consistent, and the countless form otherwise; on a clean, skipped or absent
review it prints nothing and there is nothing to display. Do not re-derive any of it — a number the
shell computed and did not print is gone once the fence closes, which is precisely the defect this
arm exists to close.

**Record a per-finding disposition.** The counts say how many findings there were, not what
happened to any of them. On the same condition as the message above — REVIEW_STATUS not "clean",
not "skipped" and not empty — write `${DISPOSITION_FILE}`: one row per finding ID, defaulting to
`open`, reconciling `fixed`/`skipped` from REVIEW-FIX.md and preserving any disposition already
recorded, its stated reason included. It is a sibling artifact because `--auto` rewrites
REVIEW.md every iteration and `gsd-code-reviewer` is its single writer. Advisory like the rest of
the step — never blocks:

## Design notes for the embedded record-builder

These notes document the `node -e` script in the fence below. They live here rather than
as comments inside that script because the script is passed to `node -e` as a single
command-line argument, and Windows caps a command line at 32,767 characters
(`CreateProcess`); with the commentary inline the argument reached 33,353 characters and
the step failed to launch on Windows with `ENAMETOOLONG`. Each note names the line it
precedes, so the pairing survives the move.

**Before `(function main() {`**

EVERYTHING BELOW RUNS INSIDE main() AND LEAVES BY return, NEVER an explicit exit call. The script
prints its one-line verdict and then ends; with an explicit exit directly after console.log,
the exit can pre-empt the write when stdout is a pipe or socket (Node documents those writes
as asynchronous on POSIX), and the caller then sees an exit 0 with NO verdict line. A
hardening against that documented hazard, not a reproduced defect: the 'unchanged' branch was
the only one that exited explicitly, and the empty stdout that first pointed at it turned out to
be a reviewing sandbox's own. A function that returns lets the event loop drain stdout before
the process ends. Same exit status either way.

**Before `const at = fs.lstatSync(DF, { throwIfNoEntry: false });`**

A link that points at nothing is a link too (#7394): `existsSync` follows it and said there was no file, so the write went
through it. `lstatSync` sees the link itself.

AN EXISTING LEDGER THAT IS NOT A REGULAR FILE IS NOT A LEDGER. Checked FIRST, before any read
or write of that path, and the ordering is the fix rather than a tidy-up:
  * writeFileSync FOLLOWS a symlink, so a planted link replaced the contents of whatever it
    pointed at -- outside the phase directory, link left intact so nothing looked wrong;
  * a FIFO at that path made readFileSync BLOCK FOREVER, which is the one behaviour a gate
    documented as advisory and non-blocking must never have;
  * and the unchanged-run fast path read the file before the check, so a symlink whose
    target already matched slipped through reporting 'unchanged'.
All three driven. lstatSync does not follow the link, which is why it is the right call.
NAMED RESIDUAL, not silently accepted: this is a check-then-write, so a symlink planted
between the lstat and the write still wins. Node exposes no portable O_NOFOLLOW write, and
an attacker who can write into the phase directory mid-run already has what the check would
protect. It narrows a real accident; it is not a security boundary, and the docs do not
claim one. A hard link likewise passes isFile() by construction.

**Before `let fence = null;`**

The OPEN fence's marker is remembered, not just the fact of being fenced. A bare toggle
treats every fence marker as interchangeable, so a ~~~ line inside a ` ` ` block CLOSES it
and the block's real close REOPENS one — which silently swaps a fenced example for the
real findings around it. Driven: a review quoting ~~~ inside a fenced example recorded
the EXAMPLE's id and dropped the real finding entirely. Per CommonMark, a fence closes
only on the same character, at least as long as the one that opened it.

**Before `const SECTION_SEV = [[/^##\s+Critical Issues\s*$/, 'critical'], [/^##\s+Warnings\s*$/, 'warning'], [/^##\s+Info\s*$/, 'info']];`**

SEVERITY COMES FROM THE SECTION FIRST, the recorded ledger value second, the id prefix
third (the full precedence is at sev(), below the identity check). The section heading is the
reviewer's OWN statement of a finding's severity -- gsd-code-reviewer.md emits findings under
'## Critical Issues' / '## Warnings' / '## Info' -- and this walker already visits every line,
so the signal was in hand and discarded. Deriving from the prefix alone means a reviewer who
mis-numbers a Critical as WR-04 while filing it under '## Critical Issues' gets a ledger row
reading 'warning', which then disagrees with the review it summarizes AND with the frontmatter
count line block 1 prints from findings.critical. The Severity column is the whole basis for
triaging the ledger, so it has to agree with the document it describes.
Matched WHOLE, exactly as the fix-report sections are: a prefix match would let a heading like
'## Critical Issues Verification' re-tier everything under it.

**Before `const declaredTotal = /^[0-9]+$/.test(process.env.REVIEW_TOTAL || '') ? Number(process.env.REVIEW_TOTAL) : null;`**

A review that reports nothing still has to reconcile an EXISTING ledger: its decided rows
and its untriaged rows are BOTH carried, marked. Exiting here would freeze a stale ledger
showing findings as open that the review no longer reports.
A fix report with no ledger is also something to record: a converged '--auto' run has neither,
and exiting here recorded nothing for a fully fixed phase.
A review that reports findings NONE of which this parser understood is also something to
record, and it is the case with the least evidence anywhere else. The shortfall is derived
HERE, above the guard, rather than at its old site beside the render: order is final from
the heading walk above and never grows again, so the value is the same either way -- but at
the old site it was computed AFTER this return had already fired, so it could not reach the
one exit that discards it. Partial shortfalls (some findings parsed, some not) always
reported, which is exactly why the total one read as covered.

**Before `const buf = at ? fs.readFileSync(DF) : Buffer.alloc(0);`**

THE GENERATED PART IS NOT THE FILE (#7394). Frontmatter, title, table and legend are generated; every other line is a person's
and is written back as raw slices of the old text. A line outside a closed fence wins over a fenced one for each of them.
  * The title is chosen first: one with a ledger header somewhere below it, after the first frontmatter block if one is
    there; in a file with no ledger header, one outside a fence.
  * The frontmatter is a `---` directly followed by `phase: `, up to the next `---` line, with a `recorded: ` or
    `titles: ` line in it: the last such block above the title (without a title, above the first header with rows).
    Text above it is a person's.
  * The table is under the ledger's own four-column header and a separator line, before the first legend after the title.
    A header with no row under it is passed over while a later one there has rows. A later header is looked for only when
    neither a header nor a ledger-shaped row stands before that legend.
  * The legend is the first "Dispositions: `open` (" line below that header, with its second and third line, blank lines
    between allowed. Nothing after it is read.
A line of the ledger's shape between title and legend is a row whatever header stands above it; a table with a header of its
own and no such line stays whole. Inside the table's surroundings a fence counts only when it opens and closes between title
and table, or between table and legend. Text a person quoted can still be taken for the ledger (two whole ledgers cannot be
told apart, the first wins), so the result is checked: a ledger-shaped row that was not read is named on the console when the
old ledger had no row for its id or gave it another disposition; ids with another disposition come first, three are named,
then "...". The frontmatter used is announced unless the file holds exactly one block and that one is used and not fenced;
the legend used is announced when a second unfenced one stands below the table header. A bare quoted frontmatter that is
the only block cannot be told from the real one. `ledgerLines` in `src/review-history.cts` reads by the same rule.

A file that is not UTF-8 is left as it is, because writing it back would replace bytes. The disposition is read without
regard to case: a hand-set `Deferred` is a decision, not an unparseable row.

`_fmJson` is set when the ledger declares JSON scalars; without it they are bare. Load-bearing: a legacy title that merely
LOOKED like JSON was parsed, lost its quotes, and flipped to open.

TITLES ARE IN THE FRONTMATTER. Ids are reused across re-reviews (`--auto` renumbers), so an id alone does not identify a
finding: driven, a prior `CR-01 fixed` rendered a brand-new CR-01 `fixed`. Not a fifth table column: the Source cell is
already the hand-edited, pipe-escaping one.

REUSED IDS. An id whose decision cannot be carried, because it now names a DIFFERENT finding, is REPORTED, not re-homed:
rows key on the id, and two under one id is an ambiguity. The note does not claim the old row is in git, because committing
is gated on `commit_docs`.

The ledger is rewritten only on a real change. The timestamp is the one field that always differs, so stamping
unconditionally would dirty the tree and produce a docs commit on every phase re-run with nothing to report.

**Before `const prior = new Map();`**

Prior rows: keep the disposition AND its source cell — the source is where a human writes
the reason a finding was deferred, and rewriting it would discard the very thing the
'set deferred by hand, with the reason' instruction asks for. The Source cell is the LAST
column, so it is captured through to the end of the line, less an optional trailing pipe:
a bare | inside it is prose, not a column break. The previous capture admitted a pipe only
when escaped, and the whole-line match then FAILED on a bare one -- a human who wrote
'waiting on team A | team B' as a deferral reason had the row not match at all, the finding
reset to open, and the reason destroyed: a triaged Critical rendered indistinguishable from
one never seen, off an ordinary typo in the one field this ledger asks a human to hand-edit.
The render below escapes a bare pipe on the next write, so the file converges to the escaped
form either way. The trailing pipe is optional so a hand-mangled row loses no decision.

**Before `const SEV_VOCAB = ['critical', 'warning', 'info'];`**

SEVERITY, READ BACK. The ledger has always WRITTEN a severity for every row -- in the table's
Severity cell and in the frontmatter's 'severity:' key -- and until this map existed nothing
read either back: the row regex discarded the cell as [^|]*, the frontmatter walk collected
only titles, and a CARRIED row was rebuilt through sev() from the id prefix, because
sectionSev holds only findings the CURRENT review reports. So a WR-04 the reviewer filed under
'## Critical Issues' was recorded 'critical', a human deferred it, and the next run -- the
review no longer reporting it -- silently re-recorded it 'warning'. The one artifact whose
purpose is remembering a finding's severity lost it on the second run, in the unsafe
direction. Driven by executing the shipped script twice (round 11).
The table cell is read first (it is the human-facing surface, and the one the disposition
already comes from); the frontmatter key is the fallback for a hand-mangled cell. Both are
ENUM-validated -- a value outside critical|warning|info is not a severity and is ignored, so
the row falls through to inference rather than carrying garbage (ADR-227, the same rule the
disposition column takes).

**Before `const m = l.match(/^\|\s*((?:CR|BL|WR|IN)-\d+)\s*\|\s*([^|]*?)\s*\|\s*(open|fixed|skipped|deferred)\s*\|\s*(.*?)\s*\|?\s*$/);`**

The disposition column is an ENUM, not 'any lowercase token'. ADR-227 requires a trust
boundary to validate semantic SHAPE, not merely type, and to coerce a failure to the
contract's safe default -- and this ledger is a trust boundary by construction, because
the rendered instruction tells a human to hand-edit it. Under the old ([a-z]+) capture a
single transposed character ('opne') was stored as a decision: it is not 'open', so it
beat the default, was excluded from the open: headline count, and was carried forward
forever. One typo and the ledger reported a phase fully triaged.
Note the asymmetry that made this a correctness bug rather than a style point: a typo
OUTSIDE [a-z] ('Deferred') already failed to match, lost the decision and reset the row
to open -- safe. A typo INSIDE [a-z] was unsafe. The parser failed open in the one
direction that matters. A row that does not match now yields no prior entry, so the row
falls back to 'open' -- the safe default, by the same path the capital-D case took.
The Severity cell is CAPTURED, not skipped: it is the value the carry-forward below has to
preserve, and skipping it (the previous [^|]*) is how a carried row lost its tier.

**Before `if (m) {`**

Strip the carried marker before storing: it is rendered from the carried flag, so
leaving it on the stored value would re-append it every run — the cell grows without
bound AND the file changes on every run, defeating the unchanged-run check below.
Strip AT MOST ONE trailing marker, unconditionally. Storing the cell verbatim looked
like the way to stop the strip eating human text, and it introduced a worse defect:
once the generated marker is stored it can never leave, so a carried finding that
REAPPEARS in a later review still renders 'not in the current review' -- a ledger that
is now factually wrong about its own contents. The residual ambiguity is irreducible
(a reason ending in exactly that phrase is indistinguishable from the marker) and it
costs nothing real: on a carried row the render puts the phrase straight back, and on a
current row the phrase was self-contradictory to begin with. The unbounded quantifier is
what had to go, not the strip itself.

**Before `const sameTitle = (a, b) => String(a === undefined ? '' : a).replace(/\s+/g, ' ').trim()`**

TITLE COMPARISON, and its FALSE-POSITIVE mode, which was previously unacknowledged.
The strict instinct is right -- ids are reused across re-reviews, so a stale REVIEW-FIX.md
must not mark a brand-new CR-01 as already fixed. gsd-code-fixer.md is told to copy the title
into '### {finding_id}: {title}' verbatim and whole (#7064); that is an instruction to a model,
not a guarantee. A fixer that REFLOWS a long title produced a spurious stale note, left a
genuinely-fixed row 'open', and told the reader the fix report named a different finding.
Runs of whitespace are collapsed because re-spacing carries no information. The BOUND, stated
because it is easy to over-read this: a title WRAPPED across lines is NOT reconciled. A '###'
heading is one line by definition, so the continuation is a separate paragraph the heading
parser correctly never captures, and collapsing whitespace cannot reach across that boundary.
Not widened -- absorbing whatever follows a heading into the title would swallow arbitrary
prose and make this very check meaningless. Case changes and truncation stay strict too --
they are the shapes a genuinely different finding actually takes, and widening to them would
trade this false positive for the silent false NEGATIVE the strict match exists to prevent.
Residual, stated: a fixer that re-cases or truncates anyway still produces a spurious note. That is
the safe direction (a visible note, not a silent wrong 'fixed'), and the note's wording below
no longer asserts which of the two it is.

**Before `if (h.id && sect && !applied.has(h.id)) {`**

First occurrence wins, so an id listed under BOTH sections is not decided by row order.
And the fix report must name the SAME finding: ids are reused across re-reviews, so a
stale REVIEW-FIX.md would otherwise mark a brand-new CR-01 as already fixed.
A title mismatch is the STALE-report case and must not pass silently: the id is
reused, the finding is not, and a reader who sees the row stay 'open' has no way to
tell that from 'the fix report never mentioned it'. Record it and say so below.

THREE ARMS. An id the review does not report has no title to disagree with -- not the stale-report case, but what a finding
looks like once acted on; the old form dropped it silently. Reuse stays closed below. The record carries the originating report
and title.

**Before `const sev = (id) => sectionSev.get(id) || (priorSev.has(id) && sameFinding(id) ? priorSev.get(id) : prefixSev(id));`**

SEVERITY PRECEDENCE: the current review's SECTION (the reviewer's own statement, this run),
then the severity this ledger RECORDED (an earlier reviewer's statement, persisted), then the
id PREFIX (an inference). A recorded value is inherited only while the id still names the
SAME finding -- the identity rule the disposition already obeys -- so a reused id starts from
its own review's section or its prefix, never from the finding it replaced. A carried row is
absent from the current review, so sameFinding() is true for it by construction and its
recorded severity is what it keeps. Defined here, below the identity check, because it
depends on it.

**Before `const carriedIds = new Set([...prior.keys(), ...applied.keys()].filter((id) => order.indexOf(id) === -1));`**

A prior finding the current review no longer reports is CARRIED, never dropped -- and that
now holds for UNTRIAGED rows too, which is the correction. Carrying only decided rows meant
an untriaged row for a dropped or renumbered finding disappeared without trace, and combined
with the reconciliation gap that left EVERY row untriaged, a re-review silently deleted the
whole ledger. The --auto loop rewrites REVIEW.md on every iteration, so it does not retain it
either: run 1 records CR-01 open, the re-review renumbers it to CR-02, and run 2's ledger
contains neither. That is #3829's complaint verbatim -- 'no trace of what happened to them' --
reproduced by the artifact built to prevent it, and 'nothing was decided about it' is exactly
the state #3829 says must leave a trace.
The carried marker is what keeps this honest rather than merely additive: the row does not
claim the finding is live, it records that it was seen and never triaged. Stated cost, since
it is real: a RENUMBERED finding appears twice until someone triages the old row, and a
carried untriaged row persists across runs until decided. Both are bounded by the phase's own
findings, both are legible from the marker, and both are strictly better than a silent delete.
Prior rows UNION ids a fix report decided that the review no longer reports: a decision the
ledger cannot render is a decision lost. Precedence matches row() -- applied beats recorded.
Title precedence: the report that DECIDED it, then the prior ledger. A carried row is absent from the review, so one of those
two is the only record of it. The test is typeof, not ||: an empty title is FALSY, and the truthy fallback discarded it --
reading back as a pre-format ledger and reopening the leak.

**Before `const reusedNote = reused.length ? ' (' + reused.length + ' recorded decision(s) DROPPED -- the id now names a different finding, so the decision no longer has a row: ' + reused.join(', ') + ')' : '';`**

Surfaced, not thrown: the gate is advisory. But a fix report naming a finding whose title
no longer matches is the one case where 'open' understates what is known, so it is stated.
The wording no longer ASSERTS a stale report. Both causes reach here -- a genuinely different
finding under a reused id, and a fixer that re-titled the same one -- and the step cannot tell
them apart, so it reports the observation rather than a conclusion it has not earned.
On the console too, for a reader who never opens the ledger.

**Before `if (rows.length === 0 && !unparsed && !orphanedLeft.length && !fixPrefixed.length && !at) return;`**

RECONCILE THE TWO PARSERS. The counts come from REVIEW.md's frontmatter; the rows come from
heading matches against a CLOSED CR|BL|WR|IN alternation. A finding the heading parser cannot
match -- a fifth prefix, a missing ': ' separator, a '#### ' heading -- contributed no row, no
note and no diagnostic, and the ledger then declared 'open: 3 of 3' over a set strictly
smaller than the console line reported one paragraph earlier. Two findings recorded nowhere,
and neither artifact said so.
The earlier argument for the closed alternation -- that an unlisted prefix produces no row
rather than a MIS-CLASSIFIED one -- is the wrong trade under this repo's own fail-safe rule:
a dropped finding is demoted below every finding that parsed, and an unparseable finding is
precisely the one a human most needs to see. Surfaced, not thrown, exactly as the stale
fix-report case above is: the gate stays advisory and states the shortfall.
The !unparsed conjunct here is the SECOND of the two exits that discarded the shortfall, and
it is not redundant with the one above: that guard keys on order and stands down when a fix
report exists, so a run with a fix report and no parseable finding reaches THIS line with
rows.length 0. Both exits now decline to fire while a shortfall is outstanding, and the
result is a zero-row ledger carrying an unparsed key -- an honest record that the review
declared findings and none of them were understood, which is strictly better than the file
not existing. A genuinely clean review is untouched either way: a declared total of 0 is not
greater than order.length, so unparsed is 0 and both returns still fire.

**Before `const escapePipes = (t) => t.replace(/\\.|\|/g, (m) => (m === '|' ? '\\|' : m));`**

A bare | in a Source cell is escaped on render so the table stays a table. Scanned as PAIRS,
not by the preceding character: an escaped pair (backslash + anything) is kept verbatim and only
a pipe outside one is escaped. The previous form, /(^|[^\\])\|/g, CONSUMED the character before
the pipe, so adjacent bare pipes were escaped one per run (A||B -> A\||B -> A\|\|B, a third run
to converge) and an escaped backslash before a pipe (A\\|B) hid the pipe behind the wrong
parity and left it bare. Found by the round-3 adversarial pass, not by the property -- whose
generator then emitted at most one bare pipe, the one case the old form got right; it now
reaches adjacent pipes and both backslash parities, against an independent parity oracle.

**Before `fs.writeFileSync(DF, render(new Date().toISOString()));`**

READ-MODIFY-WRITE, NO LOCK. The ledger is rendered whole from a read taken above, and nothing
serializes two writers: this step has two dispatchers (execute-phase's gate and
code-review-fix's record_disposition) plus a human the legend invites to hand-edit, so a
lost update is a real window, not a theoretical one. Same shape as #3780 (WINDOWS.md
append under parallel executors), which #4681 closed with a cross-process lock in
src/broken-windows.cts. NOT taken here: this is a shell-embedded script with no build
dependency on the compiled tree, and adopting the lock module is its own change. Residual,
stated in docs/features/code-review-pipeline.md; not reproduced as a lost update.

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

```bash
# Each fenced block runs in a FRESH shell, so block 1's PADDED/REVIEW_FILE/DISPOSITION_FILE are NOT
# live here — re-derive them from the two inputs this step consumes (`PHASE_DIR`, `PHASE_NUMBER`).
# Inheriting them is not merely stale, it is EMPTY, and the failure is silent rather than loud:
# the embedded script throws on reading the empty review path, the trailing `|| echo` swallows it
# as a non-blocking skip, and no ledger is written at all. The shim preamble below is re-emitted
# for the same reason, and these three belong beside it.
# PADDED must survive a DOTTED phase number, of ANY segment count. This step is dispatched from
# exactly TWO places: `execute-phase.md` (`code_review_gate`) and `code-review-fix.md`
# (`record_disposition`). Only the second validates anything -- `code-review-fix.md`'s PADDED_PHASE validator anchors
# `^[0-9]+[A-Z]?(\.[0-9]+)*$`, an unbounded `*` widened by #4568 and a letter axis widened by #4744, so it accepts `03.1`, `23.1.2` AND `12A`.
# `execute-phase.md` applies NO shape gate at all, so this fence is not mirroring an upstream
# guarantee; it IS the guarantee. (`code-review.md`'s own PADDED_PHASE validator is identical but never
# dispatches this step. It was cited here as a caller for several rounds and is not one.) And
# `printf "%02d"` cannot format one: bash prints `invalid number` and exits 1, which under
# `set -euo pipefail` aborts this step on its FIRST line -- the loudest possible failure from
# the gate that promises never to block, and it takes the whole phase's review reporting with
# it. Pad the integer part only and carry the sub-number verbatim, so 3.1 -> 03.1, 23.1.2 ->
# 23.1.2 and 3 -> 03. The segment count is deliberately NOT bounded here: the canonical
# grammar in src/phase-id.cts (`PHASE_NUMBER_TOKEN_SOURCE`, #2128) is unbounded in segments,
# and #4568 widened the one dispatcher that validates to match it on that axis, so a guard
# narrower than that dispatcher means no ledger for a phase id the dispatcher already accepted.
# On failure NO path is built and the fence refuses by name: advisory means advisory, and it
# also means never probing a path assembled out of a value we just rejected.
# VALIDATE, THEN FORMAT -- never format and fall back on failure. `printf "%02d" abc` writes
# `00` to stdout BEFORE it fails, so a `$(printf ... || printf %s ...)` fallback CONCATENATES
# the two and yields `00abc`; `08` fails the same way as invalid octal, giving `0008.1` for a
# legitimate `08.1`. Both were driven. `${PHASE_NUMBER:-}` because an UNSET input must not trip
# `set -u` in a step that promises not to abort. Those printf failures are why this block VALIDATES
# instead of formatting; the pad itself performs NO arithmetic since round 14 (see the
# `case "${#_dig}"` line below), so it has no octal hazard to guard and needs no `10#`. `10#`
# survives in this step only where it still belongs -- on the severity COUNTS, which really are
# numbers being added.
# VALIDATE THE WHOLE VALUE, then format -- and on failure build NO path at all.
# Carrying an unusable value verbatim was the first draft and it was worse than the bug it
# replaced: PHASE_NUMBER is interpolated into a file path, so `../../etc/passwd` produced
# `${PHASE_DIR}/../../etc/passwd-REVIEW.md`, where the old `printf "%02d"` had at least
# mangled it to `00`. `code-review-fix.md`'s PADDED_PHASE validator already checks `^[0-9]+[A-Z]?(\.[0-9]+)*$` against its
# own PADDED_PHASE -- the padded form, not the raw PHASE_NUMBER this step is handed -- while
# `execute-phase.md` validates nothing at all; this step has two call sites and validates for
# itself rather than trusting either. Anything else yields an EMPTY PADDED and the blocks
# below refuse to build a path from it.
# PHASE_DIR is checked for NON-EMPTINESS ONLY. Both inputs come from the caller's init query, so
# neither is raw user input; only PHASE_NUMBER has a SHAPE (`^[0-9]+[A-Z]?(\.[0-9]+)*$`) to check
# against. A filesystem path admits `..` and symlinked parents alike, so a shape
# check here rejects working setups and proves nothing. Residual: PHASE_DIR may itself be a symlink
# and the ledger is written through it -- left alone, and not a security boundary.
_pd="${PHASE_DIR:-}"
_pn="${PHASE_NUMBER:-}"
_ok=1
[ -n "$_pd" ] || _ok=0
case "$_pn" in
  ''|*[!0-9.A-Z]*) _ok=0 ;;   # empty, or any character outside [0-9.A-Z] -- this is the traversal fence
  .*|*.)           _ok=0 ;;   # leading or trailing dot
  *..*)            _ok=0 ;;   # EMPTY SEGMENT. The three arms plus the letter-axis block below
                              # accept exactly digits[LETTER](.digits)* -- byte-congruent with the
                              # callers' ^[0-9]+[A-Z]?(\.[0-9]+)*$ -- rather than merely wider than
                              # the retired `*.*.*` arity bound, which masked `1..2` by accident.
esac
# THE LETTER AXIS. The canonical grammar (src/phase-id.cts) is digits, an OPTIONAL single uppercase
# letter, then dotted digit segments -- `12A`, `3A`, `23A.1.2`. #4744 (#4660) widened the six
# shell/markdown mirrors to it after this branch was cut, and its lint ratchet then flagged this
# step as the one letterless mirror left. The character class above admits the letter; these
# arms pin WHERE it may sit -- only as the last character of the integer part, at most once --
# so `23a`, `A23`, `2A3`, `23AB` and `23.1A` are all refused.
if [ "$_ok" = "1" ]; then
  _int="${_pn%%.*}"
  case "$_pn" in *.*) _sub=".${_pn#*.}" ;; *) _sub="" ;; esac
  _let="${_int##*[0-9]}"                              # what trails the last digit: '' or the letter
  _dig="${_int%"$_let"}"
  case "$_dig" in ''|*[!0-9]*) _ok=0 ;; esac          # the integer part must be digits first
  case "$_let" in ''|[A-Z]) ;; *) _ok=0 ;; esac        # at most ONE letter, uppercase
  case "$_sub" in *[!0-9.]*) _ok=0 ;; esac            # no letter in any later segment
fi
# LENGTH-BOUND EACH COMPONENT SEPARATELY -- and the REASON changed at round 14, so read this rather
# than inherit it. It used to be integer overflow: the pad ran `$((10#$_int))`, bash integers wrap at
# 2^64, and a 54-digit value yielded -7908320945662590977 SILENTLY as the padded phase. The pad is a
# string pad now and converts nothing, so that overflow is unreachable and its rationale is dead.
# WHAT THE BOUND STILL DOES, stated narrowly because the obvious wider claim is FALSE: it bounds each
# SEGMENT, and NOTHING here bounds the COMPOSITE. Every segment is joined into ONE filename
# component and depth is unbounded, so a per-segment bound does not enforce a filename limit --
# driven at round 14: thirty 8-digit segments yield a 278-character PADDED and a 294-character name
# against a NAME_MAX of 255. That is a real residual of this validator, it predates the pad change,
# and it is named here rather than papered over with a filesystem rationale the bound does not
# deliver. The bound belongs on the INTEGER PART: applied to the whole value it rejected
# `12345678.1`, whose integer part is a legal 8 digits, while accepting `1.123456` -- an accidental
# bound on the composite that was both too strict and too loose. Every later segment is bounded too,
# on the same narrow reading.
# THE LOOP IS THE POINT, and it is what makes the heading above TRUE. The earlier form bounded
# `${_pn#*.}` -- the WHOLE tail after the first dot -- which is one component only while the id
# has at most two. Once N-segment ids are accepted (see the shape arms), that form rejects
# `1.1234567.1`, whose every component is a legal 7-or-fewer digits, purely because the tail
# measures 9 characters. That is the composite bound this comment already called "too strict",
# surviving one level up. Walk the segments instead, so the rule is per-component in fact and
# not only in the heading. The loop terminates on any string the shape arms admit: each pass
# strips a leading `<seg>.`, and the no-dot pass clears $_rest.
if [ "$_ok" = "1" ]; then
  _rest="$_pn"
  while [ -n "$_rest" ]; do
    case "$_rest" in
      *.*) _seg="${_rest%%.*}"; _rest="${_rest#*.}" ;;
      *)   _seg="$_rest";       _rest="" ;;
    esac
    # The bound is on the DIGITS: a letter suffix is one character the digit bound has no
    # stake in, so `12345678A` is within it exactly as `12345678` is.
    case "${_seg%[A-Z]}" in ?????????*) _ok=0 ;; esac
  done
fi
if [ "$_ok" = "1" ]; then
  # padStart(2,'0'), EXACTLY, and as a STRING -- the canonical normalizer left-pads the digit run to a
  # MINIMUM of two and otherwise preserves it, so arithmetic is the wrong tool. `printf "%02d"
  # "$((10#$_dig))"` agreed on `8`/`08`/`09` and silently DISAGREED on every longer leading-zero run:
  # `008` -> `08`, `0008A` -> `08A`, resolving a REVIEW.md path init never writes. Driven at round 14
  # by the property that asserts agreement with `normalizePhaseName` over generated ids; the 13-shape
  # matrix that preceded it sampled no run longer than two and could not see it. Dropping the
  # arithmetic also RETIRES the octal hazard `10#` existed to work around, rather than guarding it.
  # The letter and any dot segments ride along verbatim, as the canonical padder does: `3A` -> `03A`.
  case "${#_dig}" in 1) PADDED="0${_dig}${_let}${_sub}" ;; *) PADDED="${_dig}${_let}${_sub}" ;; esac
else
  PADDED=""
fi
# REFUSE BEFORE BUILDING ANY PATH. An unusable input yields an empty PADDED above, and the
# earlier placement -- after the assignments -- meant a rejected value still had
# `${_pd}/-REVIEW.md` assembled and stat'ed before the refusal fired. Nothing is constructed
# from a value we have already rejected.
if [ -z "$PADDED" ]; then
  echo "Code review disposition skipped (unusable phase number or directory: '${PHASE_NUMBER:-}')"
  return 0 2>/dev/null || exit 0
fi
REVIEW_FILE="${_pd}/${PADDED}-REVIEW.md"
DISPOSITION_FILE="${_pd}/${PADDED}-REVIEW-DISPOSITION.md"
# The condition stated above this block is re-derived HERE rather than left to the reader. Block 1
# computes REVIEW_STATUS and emits nothing, and its shell is gone, so nothing downstream can act on
# it: a prose-only gate on a value no later block can see is not a gate. Without this, a clean
# re-review rewrites an existing ledger it was never meant to touch.
REVIEW_STATUS=""
REVIEW_TOTAL=""
REVIEW_READ=0   # block 1's distinction, re-derived here: read-but-unparseable is not absent
if [ -f "$REVIEW_FILE" ] && [ -r "$REVIEW_FILE" ]; then
  REVIEW_READ=1
  _FM=$(tr -d '\r' < "$REVIEW_FILE" 2>/dev/null | LC_ALL=C awk 'NR==1{if($0!="---") exit; next} /^---$/{closed=1; exit} {buf = buf $0 "\n"} END{if (closed) printf "%s", buf}' || true)
  REVIEW_STATUS=$(echo "$_FM" | LC_ALL=C grep -m1 "^status:" | cut -d: -f2- | LC_ALL=C sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//' || true)
  # The frontmatter total is carried into the script so the two parsers in this step can be
  # RECONCILED. The counts come from the frontmatter; the rows come from `### <ID>:` heading
  # matches against a closed CR|BL|WR|IN alternation. They are two independent numbers produced
  # one paragraph apart, and nothing compared them: a finding the heading parser cannot match
  # contributed no row, no note and no diagnostic, and the ledger then asserted `open: 3 of 3`
  # over a set strictly smaller than the console line had just reported. Anchored inside the
  # `findings:` mapping — see the anchoring note in block 1 — and digit-only, because a
  # non-numeric total is not a number to reconcile against.
  _FINDINGS_FM=$(echo "$_FM" | LC_ALL=C awk '/^findings:[[:space:]]*$/{f=1; next} f&&/^[^[:space:]]/{exit} f' || true)
  # ONE PARSER FOR EVERY COUNT THIS BLOCK READS, and both halves of it are load-bearing.
  # `-f2-` keeps everything AFTER the first colon: `-f2` alone takes only the SECOND FIELD, so the
  # malformed `critical: 1: junk` arrives as the perfectly numeric `1`. And the ends are trimmed
  # rather than `tr -d ' '`-ed, which would delete INTERNAL spaces and turn `1 0` into `10`.
  # Both quirks are long-standing in the sibling reads and both were INERT here until this block
  # began reconciling; each one repairs a malformed scalar into a number that then decides whether a
  # shortfall is reported. An adversarial pass drove both: `critical: 1: junk` wrongly suppressed a
  # real `unparsed: 2`, and a LENIENT total beside a STRICT severity was worse still -- `critical: 5 0`
  # with `total: 1 0` repaired only the total, rejected the severity, skipped the contradiction check
  # and INVENTED `unparsed: 7`. A field is either trustworthy or it is not; parsing one leniently and
  # its sibling strictly is the shape that fabricates.
  REVIEW_TOTAL=$(echo "$_FINDINGS_FM" | LC_ALL=C grep -E -m1 "^[[:space:]]*total:" | cut -d: -f2- | LC_ALL=C sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//' || true)
  case "$REVIEW_TOTAL" in ''|*[!0-9]*) REVIEW_TOTAL="" ;; ?????????*) REVIEW_TOTAL="" ;; esac
  # ONE FIELD, ONE TRUST MODEL, ACROSS BOTH FENCES. Block 1 withholds the whole breakdown unless the
  # four counts are numeric AND `critical + warning + info == total`; this fence used to bound `total`
  # for digits and length only and then hand it to the `unparsed:` reconciliation, so a REVIEW.md whose
  # `findings:` block is internally inconsistent (`total: 10` beside `critical: 1, warning: 1, info: 1`)
  # made block 1 print the countless form -- breakdown suppressed as untrustworthy -- while this block
  # still computed an `unparsed:` shortfall from that same untrusted number. It fails in the SAFE
  # direction (over-reports a possible gap rather than hiding one), which is why it is not a blocker;
  # it is still two trust models for one field, one fence apart, and the weaker one is downstream.
  # `blocker:` is the documented tier-equivalent of `critical:` (gsd-code-reviewer.md 'Label
  # equivalence') -- the same alternation block 1 reads, because a mirror that drops it would diverge
  # on exactly the reviews that use it.
  # TRIM THE ENDS, NEVER `tr -d ' '`, AND THE DIFFERENCE DECIDES A SUPPRESSION. `tr -d` deletes
  # INTERNAL spaces too, so a malformed `critical: 1 0` would arrive as the perfectly numeric `10`.
  # Every read in this step now takes the end-trim instead -- the sibling reads were moved off `tr -d`
  # in the same round, so this is no longer a divergence between blocks -- and the reason it matters
  # HERE is that a value which LOOKS numeric can satisfy the sum test and SUPPRESS a real
  # `unparsed:` shortfall. Suppression is the new
  # behaviour, so the admission test for it is strict -- an internal space survives the trim, fails the
  # digit `case` below, and the shortfall is reported. Fail-safe in the only direction that matters:
  # when the frontmatter is malformed we decline to suppress, rather than trusting a repaired number.
  _c_crit=$(echo "$_FINDINGS_FM" | LC_ALL=C grep -E -m1 "^[[:space:]]*(critical|blocker):" | cut -d: -f2- | LC_ALL=C sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//' || true)
  _c_warn=$(echo "$_FINDINGS_FM" | LC_ALL=C grep -E -m1 "^[[:space:]]*warning:" | cut -d: -f2- | LC_ALL=C sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//' || true)
  _c_info=$(echo "$_FINDINGS_FM" | LC_ALL=C grep -E -m1 "^[[:space:]]*info:" | cut -d: -f2- | LC_ALL=C sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//' || true)
  # THE CHECK IS NARROWER THAN BLOCK 1'S, DELIBERATELY, AND THE DIFFERENCE IS NOT AN OVERSIGHT.
  # Block 1 withholds on `REVIEW_COUNTS_OK`, which demands ALL FOUR counts be numeric -- because it
  # DISPLAYS all four, and `6 findings --  critical` is the half-filled line that rule exists to
  # prevent. This fence displays none of them: it uses `total` alone, to reconcile against the number
  # of headings the row parser matched. So the all-four rule does not port. Applied verbatim here it
  # would blank `total` on a REVIEW.md carrying `total: 5` and no severity keys -- a review whose total
  # is perfectly usable -- and SILENTLY DROP an `unparsed:` shortfall this step reports correctly today.
  # That trades a safe-direction over-report for a silent under-report, which is the wrong way round
  # and is the exact failure class the `unparsed:` key was added to close.
  # What DOES port is the CONTRADICTION: when the three severities are all present and numeric and do
  # not sum to `total`, the frontmatter disagrees with itself and `total` is not a number to reconcile
  # against. Block 1 already suppresses its breakdown on that input; this fence now declines to compute
  # a shortfall from it. Absent counts are not a contradiction -- there is nothing to disagree.
  # AN ABSENT SEVERITY STILL BOUNDS THE SUM FROM BELOW, and that is enough to prove a contradiction
  # in one direction. Counts are non-negative, so a missing one can only ADD: if the severities that
  # ARE present and numeric already sum to MORE than `total`, the block disagrees with itself whatever
  # the missing value is. Requiring all three before comparing missed that -- driven by an adversarial
  # pass: `critical: 4`, `warning: 4`, no `info:`, `total: 5` reconciled against a total the present
  # counts had already refuted. So the comparison is two-armed: EQUALITY when all three are known,
  # and a LOWER BOUND when they are not. `_p_sum` accumulates only the present-and-numeric ones.
  _sum_ok=1; _p_sum=0
  for _c in "$_c_crit" "$_c_warn" "$_c_info"; do
    # Present AND numeric AND within the same length bound the total carries -- `10#` below needs
    # digits, and bash integers wrap at 2^64.
    case "$_c" in
      ''|*[!0-9]*) _sum_ok=0 ;;
      ?????????*)  _sum_ok=0 ;;
      *)           _p_sum=$(( _p_sum + 10#$_c )) ;;
    esac
  done
  # `10#` on every operand, for block 1's reason: bash infers the base from a leading zero, so
  # `critical: 08` makes $(( )) fail with "value too great for base" and, under `set -e`, takes the
  # whole advisory step down -- strictly worse than the stale count this check exists to prevent.
  if [ -n "$REVIEW_TOTAL" ]; then
    _t=$(( 10#$REVIEW_TOTAL ))
    if [ "$_sum_ok" = "1" ]; then
      # All three known: the sum must match exactly.
      if [ "$_p_sum" -ne "$_t" ]; then REVIEW_TOTAL=""; fi
    elif [ "$_p_sum" -gt "$_t" ]; then
      # Not all known: only an OVERSHOOT is provable. An undershoot is the absent count's job.
      REVIEW_TOTAL=""
    fi
  fi
fi
# Skip a clean/skipped/absent review ONLY when there is nothing to reconcile AT ALL. An EXISTING
# ledger is still brought up to date -- freezing it would leave findings showing open that the
# review no longer reports, and an unconditional skip would make the reconciliation path
# unreachable on exactly the run that needs it.
# A FIX REPORT IS THE SECOND REASON TO PROCEED: a direct `/gsd:code-review N --auto` writes no gate
# ledger and a converged loop leaves `status: clean`, so a fully fixed phase recorded nothing.
_fix_any=0
[ -f "${_pd}/${PADDED}-REVIEW-FIX.md" ] && _fix_any=1
# Backups count too -- a converged loop's earlier iterations live only there. No backup is the
# common case, and zsh's default NOMATCH aborts an unmatched glob (`no matches found`): nullglob
# makes it expand to nothing in both shells, via the #2962 idiom of the cleanup_iteration_backups
# step in code-review-fix.md, which restores the caller's setting.
NG_WAS_SET=false; { shopt -q nullglob || [[ -o NULL_GLOB ]]; } 2>/dev/null && NG_WAS_SET=true
shopt -s nullglob 2>/dev/null || true; setopt NULL_GLOB 2>/dev/null || true
# $(printf '%s' "$PADDED") per lint-workflow-shellcheck's #4109 remedy: a bare $VAR in a `for x in`
# splits differently under bash and zsh.
for _f in "${_pd}/$(printf '%s' "$PADDED")-REVIEW-FIX.iter"*.md; do
  _n=${_f##*/}; _n=${_n#*.iter}; _n=${_n%.md}
  case "$_n" in ''|*[!0-9]*) ;; *) [ -f "$_f" ] && _fix_any=1 ;; esac
done
[ "$NG_WAS_SET" = true ] || shopt -u nullglob 2>/dev/null || unsetopt NULL_GLOB 2>/dev/null || :
# The word for an empty status names WHICH empty it is, for the same reason block 1 does: a
# review that was read and could not be parsed is 'unparsed', an absent one is 'none'.
_st="${REVIEW_STATUS:-none}"; [ -z "$REVIEW_STATUS" ] && [ "$REVIEW_READ" = "1" ] && _st="unparsed"
case "$REVIEW_STATUS" in
  ''|clean|skipped)
    if [ ! -f "$DISPOSITION_FILE" ] && [ "$_fix_any" = "0" ]; then
      echo "Code review disposition skipped (status: ${_st})"
      return 0 2>/dev/null || exit 0
    fi
    echo "Code review status ${_st}; reconciling the fix report and any existing disposition ledger."
    ;;
esac
_GSD_SHIM_NAME="gsd-tools.cjs"; _GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"; GSD_TOOLS="${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"; _gsd_at() { for _p; do if [ -f "$_p" ]; then GSD_TOOLS="$_p"; return 0; fi; done; return 1; }; _gsd_main() { _G="$(git -C "$_GSD_RUNTIME_ROOT" worktree list --porcelain 2>/dev/null | LC_ALL=C sed -n '1s/^worktree //p')"; [ -n "$_G" ] || return 1; for _h in "" /.claude /.codex; do _gsd_at "$_G$_h/gsd-core/bin/$_GSD_SHIM_NAME" && return 0; done; return 1; }; _gsd_id_ok() { case "$("$1" runtime-identity --raw 2>/dev/null || true)" in '{"packageName":"@opengsd/gsd-core"'*'}') return 0;; *) return 1;; esac; }; _gsd_homes() { set -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/antigravity}" "$HOME/.gemini/antigravity-ide" "$HOME/.gemini/antigravity-cli" "${AUGMENT_CONFIG_DIR:-$HOME/.augment}" "${CLINE_CONFIG_DIR:-$HOME/.cline}" "${CODEBUDDY_CONFIG_DIR:-$HOME/.codebuddy}" "${CODEX_HOME:-$HOME/.codex}" "${COPILOT_CONFIG_DIR:-${COPILOT_HOME:-$HOME/.copilot}}" "${CURSOR_CONFIG_DIR:-$HOME/.cursor}" "${HERMES_HOME:-$HOME/.hermes}" "${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}" "${KIMI_CONFIG_DIR:-$HOME/.config/agents}" "$HOME/.agents" "${KIMI_CODE_HOME:-$HOME/.kimi-code}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${QWEN_CONFIG_DIR:-$HOME/.qwen}" "${TRAE_CONFIG_DIR:-$HOME/.trae}" "${WINDSURF_CONFIG_DIR:-$HOME/.codeium/windsurf}" "${ZCODE_CONFIG_DIR:-$HOME/.zcode}" "${GROK_AGENTS_HOME:-$HOME/.agents}"; for _h; do _gsd_at "$_h/gsd-core/bin/${_GSD_SHIM_NAME}" && return 0; done; return 1; }; if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.claude/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.codex/gsd-core/bin/${_GSD_SHIM_NAME}" || _gsd_main; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif _gsd_homes; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif unset -f gsd_run; _G="$(command -v gsd_run)"; [ -n "$_G" ] && _gsd_id_ok "$_G"; then GSD_TOOLS="$_G"; gsd_run() { "$GSD_TOOLS" "$@"; }; else echo "ERROR: gsd-tools.cjs not found at $GSD_TOOLS and no identity-proving gsd_run is on PATH. Run: npx -y @opengsd/gsd-core@latest --claude --local" >&2; exit 1; fi; GSD_IDENTITY_STATUS=unverified; _gsd_id_ok gsd_run && GSD_IDENTITY_STATUS=ok; export GSD_IDENTITY_STATUS; [ "$GSD_IDENTITY_STATUS" = ok ] || echo "WARNING: \"$GSD_TOOLS\" did not prove it is @opengsd/gsd-core - it is either a different package or an @opengsd/gsd-core older than the runtime-identity verb. See docs/how-to/diagnose-a-foreign-gsd-tools.md" >&2; if [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -n "${GSD_TOOLS:-}" ]; then printf "export PATH='%s':\"\$PATH\"\n" "${GSD_TOOLS%/*}" >> "$CLAUDE_ENV_FILE" 2>/dev/null || true; fi
# Built before the command for READABILITY, not as a fix. ShellCheck's SC2097/SC2098 here is a FALSE
# POSITIVE: prefix assignments take effect left to right (driven, bash and dash).
FIX_REPORT_FILE="${_pd}/${PADDED}-REVIEW-FIX.md"
_CRD_OUT=$(REVIEW_FILE="${REVIEW_FILE}" DISPOSITION_FILE="${DISPOSITION_FILE}" PADDED="${PADDED}" \
REVIEW_TOTAL="${REVIEW_TOTAL}" \
FIX_REPORT_FILE="${FIX_REPORT_FILE}" node -e "
  (function main() {
  const fs = require('fs'), path = require('path');
  const norm = (s) => s.replace(/\r\n/g, '\n');
  const DF = process.env.DISPOSITION_FILE;
  const at = fs.lstatSync(DF, { throwIfNoEntry: false });
  if (at && !at.isFile()) {
    console.log('Code review disposition skipped: ' + DF + ' exists and is not a regular file; refusing to read or write through it.');
    return;
  }
  // Captures the id AND the title: the title is what tells a stale fix report apart from a
  // current one, because finding ids are reused across re-reviews.
  const ID_RE = /^###\s+((?:CR|BL|WR|IN)-\d+)\s*:\s*(.*)\$/;
  // BL- is Critical-tier-equivalent to CR- (gsd-code-reviewer.md 'Label equivalence').
  const sectionSev = new Map();
  // PREFIX severity -- the LAST resort, an inference from the id alone. Used only when neither
  // the current review's section nor a severity this ledger already RECORDED is available; the
  // precedence and the reason for it are stated at sev(), defined below once identity is known.
  const prefixSev = (id) => ({ CR: 'critical', BL: 'critical', WR: 'warning' }[id.split('-')[0]] || 'info');
  const headings = (text) => {
    // Fenced blocks are skipped: review and fix bodies quote example findings, and a heading
    // inside a fence is an illustration, not a finding.
    const out = [];
    let fence = null;
    for (const l of norm(text).split('\n')) {
      const f = l.match(/^ {0,3}(\`{3,}|~{3,})/);   // >3 spaces is an indented block, not a fence
      if (f) {
        const ch = f[1][0], len = f[1].length;
        if (!fence) { fence = { ch: ch, len: len }; out.push({ fence: true }); continue; }
        // A CLOSER carries nothing but whitespace after the marker; an info string makes it
        // an opener's shape, never a close.
        if (ch === fence.ch && len >= fence.len && /^\s*\$/.test(l.slice(l.indexOf(f[1]) + f[1].length))) {
          fence = null; out.push({ fence: true }); continue;
        }
        out.push({ skip: true, line: l }); continue;   // a foreign marker inside a fence is content
      }
      if (fence) { out.push({ skip: true, line: l }); continue; }
      const m = l.match(ID_RE);
      const pm = m ? null : l.match(/^###\s+([A-Za-z0-9_.-]+?-(?:CR|BL|WR|IN)-\d+)\s*:/);
      out.push(m ? { id: m[1], title: m[2].trim(), line: l } : pm ? { prefixed: pm[1], line: l } : { line: l });
    }
    return out;
  };
  const order = [], title = new Map(), prefixedIds = [];
  // An ABSENT review still has a ledger to reconcile: the step's own guard proceeds when
  // one exists, and throwing here would send that run to the trailing non-blocking fallback
  // with the
  // ledger untouched -- the freeze the reconciliation path exists to prevent.
  const reviewText = fs.existsSync(process.env.REVIEW_FILE) ? fs.readFileSync(process.env.REVIEW_FILE, 'utf-8') : '';
  const SECTION_SEV = [[/^##\s+Critical Issues\s*\$/, 'critical'], [/^##\s+Warnings\s*\$/, 'warning'], [/^##\s+Info\s*\$/, 'info']];
  let curSection = null;
  for (const h of headings(reviewText)) {
    if (h.fence || h.skip) continue;
    if (h.line !== undefined && /^##\s+/.test(h.line)) {
      const hit = SECTION_SEV.find(([re]) => re.test(h.line));
      curSection = hit ? hit[1] : null;   // an unrecognized ## section falls back to the prefix
    }
    if (h.prefixed && prefixedIds.indexOf(h.prefixed) === -1) prefixedIds.push(h.prefixed);
    if (h.id && order.indexOf(h.id) === -1) {
      order.push(h.id); title.set(h.id, h.title);
      if (curSection) sectionSev.set(h.id, curSection);
    }
  }
  // THE FIX REPORTS THIS RUN MAY RECONCILE AGAINST. --auto overwrites REVIEW-FIX.md each iteration
  // and the re-review drops what was fixed, so an iteration-1 fix is in NEITHER final artifact.
  // Read the backups too, newest first.
  // #7304: a backup decides only a finding the current review no longer lists. A re-review follows each backup,
  // so of the fix reports only the current one decides a listed finding; row() then keeps an earlier ledger decision.
  const FIX_FINAL = process.env.FIX_REPORT_FILE;
  const fixStem = path.basename(FIX_FINAL).slice(0, -3);        // '<NN>-REVIEW-FIX'
  const iterMarker = fixStem + '.iter';
  // String ops, not a built RegExp: every backslash is one more thing bash rewrites first.
  // ONE expression, no 'return': ShellCheck lints this fence as shell and would mark the rest
  // unreachable (SC2317) against a ratchet baseline.
  const iterDigits = (n) => (n.indexOf(iterMarker) === 0 && n.slice(-3) === '.md') ? n.slice(iterMarker.length, -3) : '';
  const iterOf = (n) => /^[0-9]+\$/.test(iterDigits(n)) ? Number(iterDigits(n)) : null;
  const fixReports = [];
  if (fs.existsSync(FIX_FINAL)) fixReports.push(FIX_FINAL);
  let iterFiles = [];
  // Guarded: the phase directory is not guaranteed readable, and this step never aborts.
  try { iterFiles = fs.readdirSync(path.dirname(FIX_FINAL)).map((n) => [iterOf(n), n]).filter((e) => e[0] !== null); } catch (e) { iterFiles = []; }
  iterFiles.sort((a, b) => b[0] - a[0]);
  for (const e of iterFiles) fixReports.push(path.join(path.dirname(FIX_FINAL), e[1]));
  const declaredTotal = /^[0-9]+\$/.test(process.env.REVIEW_TOTAL || '') ? Number(process.env.REVIEW_TOTAL) : null;
  // Against order.length -- the CURRENT review's findings -- never rows.length, which also counts
  // rows carried from earlier reviews and would understate the shortfall or invent one.
  const shortfall = declaredTotal !== null && declaredTotal > order.length ? declaredTotal - order.length : 0;
  // A heading with a review-scoped prefix (W6-CR-01) is a finding the grammar does not read: counted and named, never skipped.
  const unparsed = Math.max(shortfall, prefixedIds.length);
  const unparsedNote = unparsed ? ' (' + unparsed + ' finding(s) recorded NOWHERE: ' + (shortfall ? 'the review reports ' + declaredTotal + ', but only ' + order.length + ' matched the expected heading shape \`### <CR|BL|WR|IN>-NN: <title>\`' : '') + (shortfall && prefixedIds.length ? '; ' : '') + (prefixedIds.length ? prefixedIds.length + ' heading(s) carry a prefix before the id (' + prefixedIds.slice(0, 3).join(', ') + (prefixedIds.length > 3 ? ', ...' : '') + ') and are not recognised, so write the id with no prefix' : '') + ')' : '';
  if (order.length === 0 && !unparsed && !at && fixReports.length === 0) return;
  const prior = new Map();
  const priorTitle = new Map();
  const SEV_VOCAB = ['critical', 'warning', 'info'];
  const priorSev = new Map();
  const reused = [], badRows = [], dupIds = new Set();
  var _fmId = null, _fmSec = null;
  var _fmJson = false;
  // Only the frontmatter, title, table and legend are generated (#7394).
  const buf = at ? fs.readFileSync(DF) : Buffer.alloc(0);
  const text = buf.toString('utf-8');
  if (!Buffer.from(text).equals(buf)) { console.log('Code review disposition skipped: ' + DF + ' is not UTF-8; it is left as it is.'); return; }
  const old = text.replace(/^\uFEFF/, '');
  const raw = old ? old.split('\n') : [];
  const txt = raw.map((l) => l.replace(/\r\$/, ''));
  const find = (a, test) => txt.findIndex((l, i) => i >= a && test(l, i));
  const PIPE = /^\s*\|/;
  const sepAt = (i) => /^\s*\|[-:|\s]*\$/.test(txt[i] || '') && txt[i].includes('-');
  const header = (l, i) => /^\s*\|\s*Finding\s*\|\s*Severity\s*\|\s*Disposition\s*\|\s*Source\s*(\|\s*)?\$/.test(l) && sepAt(i + 1);
  const rowed = (l, i) => header(l, i) && PIPE.test(txt[i + 2] || '');
  const fence = (a, b, set) => {
    let o = null;
    for (let i = a; i < b; i++) {
      const f = txt[i].match(/^ {0,3}(\`{3,}|~{3,})(.*)\$/);
      if (!f) continue;
      if (!o) { if (f[1][0] === '~' || f[2].indexOf('\`') < 0) o = { m: f[1], i: i }; }
      else if (f[1].startsWith(o.m) && !f[2].trim()) { for (let k = o.i; k <= i; k++) set.add(k); o = null; }
    }
  };
  const quote = new Set();
  fence(0, txt.length, quote);
  const bare = (test) => (l, i) => !quote.has(i) && test(l, i);
  // An unfenced match wins over a fenced one.
  const pick = (a, test) => { const i = find(a, bare(test)); return i < 0 ? find(a, test) : i; };
  const closer = (l) => /^---[ \t]*\$/.test(l);
  const blocks = [];
  let open0 = -1, marked = false;
  txt.forEach((l, i) => {
    if (open0 >= 0 && closer(l)) { if (marked) blocks.push([open0, i]); open0 = -1; }
    if (open0 < 0 && l === '---' && /^phase: /.test(txt[i + 1] || '')) { open0 = i; marked = false; }
    else if (/^(recorded|titles): /.test(l)) marked = true;
  });
  const lastHeader = txt.findLastIndex(header);
  const titled = (l, i) => /^# Phase .*: Code Review Disposition\s*\$/.test(l) && (lastHeader < 0 ? !quote.has(i) : i < lastHeader);
  const block1 = blocks.find((b) => !quote.has(b[0])) || blocks[0];
  let ti = block1 ? pick(block1[1] + 1, titled) : -1;
  if (ti < 0) ti = pick(0, titled);
  const hh = find(0, bare(rowed));
  const near = blocks.filter((b) => b[1] < (ti >= 0 ? ti : hh >= 0 ? hh : txt.length));
  const plain = near.filter((b) => !quote.has(b[0]));
  const [top, fe] = (plain.length ? plain : near).at(-1) || [-1, -1];
  const start = (ti < 0 ? fe : ti) + 1;
  const cells = (l) => {
    const m = l.match(/^\|\s*((?:CR|BL|WR|IN)-\d+)\s*\|([^|]*)\|\s*([A-Za-z]+)\s*\|(.*)\$/);
    return m && ['open', 'fixed', 'skipped', 'deferred'].indexOf(m[3].toLowerCase()) !== -1 ? m : null;
  };
  const isLegend = (l) => l.startsWith('Dispositions: \`open\` (');
  const l0 = pick(start, isLegend);
  const search = (b) => {
    for (const test of [bare(rowed), bare(header), header]) { const i = find(start, test); if (i >= 0 && i < b) return i; }
    return -1;
  };
  const z = l0 < 0 ? txt.length : l0;
  let hi = search(z);
  if (hi < 0 && !txt.slice(start, z).some(cells)) hi = search(txt.length);
  const li = hi < 0 ? l0 : pick(hi + 2, isLegend);
  const end = li < 0 ? txt.length : li;
  let le = li + 1;
  if (li >= 0) for (const s of ['Set \`deferred\` by hand', 'Re-running the gate keeps']) {
    let j = le;
    while (j < txt.length && !txt[j].trim()) j++;
    if ((txt[j] || '').startsWith(s)) le = j + 1;
  }
  const taken = new Set(), fenced = new Set();
  const place = (a, b) => {
    fence(a, b, fenced);
    const pipe = (i) => i < b && PIPE.test(txt[i]) && !fenced.has(i);
    for (let i = a, j; i < b; i = j + 1) {
      for (j = i; pipe(j); j++);
      const own = j - i > 1 && sepAt(i + 1);
      if (own && !txt.slice(i, j).some(cells)) continue;
      for (let k = i; k < j; k++) if (cells(txt[k]) || !(own && k === i) && !sepAt(k) && !/^\s*\|\s*Finding\s*\|/.test(txt[k])) taken.add(k);
    }
  };
  if (hi < 0) place(start, end); else { place(start, hi); place(hi + 2, end); }
  for (let i = 0; i < txt.length; i++) {
    const l = txt[i];
    if (taken.has(i)) {
      const m = cells(l);
      if (m) {
        // Two rows for one id: the last wins, and the loss is NAMED below.
        if (prior.has(m[1])) dupIds.add(m[1]);
        const mark = '(not in the current review)';
        let src = m[4].trim();
        if (src.endsWith('|')) src = src.slice(0, -1).trim();
        if (src.endsWith(mark)) src = src.slice(0, -mark.length).trim();
        prior.set(m[1], { d: m[3].toLowerCase(), src: src });
        // The table wins over the frontmatter (set unconditionally here, only-if-absent below),
        // whichever order the two appear in the file.
        const sevCell = m[2].trim();
        if (SEV_VOCAB.indexOf(sevCell) !== -1) priorSev.set(m[1], sevCell);
      } else badRows.push(l);
    }
    // Keys: the frontmatter's; without one, the unfenced lines before the legend.
    if (top < 0 ? i < end && !fenced.has(i) : i > top && i < fe) {
      // Frontmatter is walked in the same pass, as a SECTIONED list rather than by one line shape.
      if (/^titles: json\s*\$/.test(l)) { _fmJson = true; continue; }
      var msec = l.match(/^(findings):\s*\$/);
      if (msec) { _fmSec = msec[1]; _fmId = null; continue; }
      // An id outside the grammar still ENDS the previous entry: left on the earlier id, the next title: line overwrote its title.
      var mi = l.match(/^  - id: (.*)\$/);
      if (mi && _fmSec) { _fmId = /^(?:CR|BL|WR|IN)-\d+\$/.test(mi[1].trim()) ? mi[1].trim() : null; continue; }
      // The frontmatter's own copy of the severity -- the fallback when the table cell is unusable.
      var msv = l.match(/^    severity: (critical|warning|info)\s*\$/);
      if (msv && _fmId && _fmSec === 'findings') { if (!priorSev.has(_fmId)) priorSev.set(_fmId, msv[1]); continue; }
      var mkv = l.match(/^    title: (.*)\$/);
      if (mkv && _fmId && _fmSec === 'findings') {
        var _v = mkv[1];
        if (_fmJson) { try { _v = JSON.parse(_v); } catch (e) { /* keep the raw scalar */ } }
        priorTitle.set(_fmId, _v);
        continue;
      }
    }
  }
  const sameTitle = (a, b) => String(a === undefined ? '' : a).replace(/\s+/g, ' ').trim()
                           === String(b === undefined ? '' : b).replace(/\s+/g, ' ').trim();
  // Section headings are matched WHOLE: a prefix match would let '## Fixed Issues Verification'
  // classify every finding under it as fixed.
  const applied = new Map(), staleFix = [], orphaned = [], fixPrefixed = [];
  for (const fixPath of fixReports) {
    let sect = null;
    for (const h of headings(fs.readFileSync(fixPath, 'utf-8'))) {
      if (h.fence || h.skip) continue;
      if (h.prefixed && fixPrefixed.indexOf(h.prefixed) === -1) fixPrefixed.push(h.prefixed);
      if (/^##\s+Fixed(\s+Issues)?\s*\$/.test(h.line)) { sect = 'fixed'; continue; }
      if (/^##\s+Skipped(\s+Issues)?\s*\$/.test(h.line)) { sect = 'skipped'; continue; }
      if (/^##\s+/.test(h.line)) { sect = null; continue; }
      // A finding heading under no recognised section is never lost silently (#6126): it is named on the verdict line.
      if (h.id && !sect) orphaned.push({ id: h.id, src: path.basename(fixPath) });
      if (h.id && sect && !applied.has(h.id)) {
        var _acted = { d: sect, src: path.basename(fixPath), t: h.title };
        if (!title.has(h.id)) applied.set(h.id, _acted);
        else if (!sameTitle(title.get(h.id), h.title)) { if (staleFix.indexOf(h.id) === -1) staleFix.push(h.id); }
        else if (fixPath === FIX_FINAL) applied.set(h.id, _acted);
      }
    }
  }
  // Precedence: an applied outcome is evidence of an action on code and wins; a recorded
  // non-'open' decision wins over the default. 'open' never overwrites a decision.
  // Inherited only while the id names the SAME finding. An ABSENT prior title inherits: a
  // pre-titles ledger has none, and refusing would reset every decision in it.
  const sameFinding = (id) => !priorTitle.has(id) || !title.has(id) || sameTitle(priorTitle.get(id), title.get(id));
  const sev = (id) => sectionSev.get(id) || (priorSev.has(id) && sameFinding(id) ? priorSev.get(id) : prefixSev(id));
  const row = (id) => {
    if (applied.has(id)) {
      const a = applied.get(id), pw = prior.get(id);
      if (pw && pw.d !== 'open' && !sameFinding(id) && reused.indexOf(id + '=' + pw.d) === -1) reused.push(id + '=' + pw.d);
      return { id, sev: sev(id), d: a.d, src: a.src, t: title.has(id) ? title.get(id) : a.t };
    }
    const was = prior.get(id);
    if (was && was.d !== 'open' && sameFinding(id)) return { id, sev: sev(id), d: was.d, src: was.src || 'recorded', t: title.get(id) };
    // Reused id: the NEW finding is untriaged and renders 'open'; the prior decision loses its row,
    // and that is REPORTED.
    if (was && was.d !== 'open' && reused.indexOf(id + '=' + was.d) === -1) reused.push(id + '=' + was.d);
    return { id, sev: sev(id), d: 'open', src: '-', t: title.get(id) };
  };
  const rows = order.map(row);
  const orphanedLeft = orphaned.filter((o, i) => !applied.has(o.id) && orphaned.findIndex((q) => q.id === o.id && q.src === o.src) === i);
  const orphanNote = orphanedLeft.length ? ' (' + orphanedLeft.length + ' fix-report finding heading(s) sit under no recognised section (## Fixed Issues, ## Skipped Issues, ## Fixed, ## Skipped), so they were not reconciled: ' + orphanedLeft.map((o) => o.id + ' in ' + o.src).join(', ') + ')' : '';
  const prefNote = fixPrefixed.length ? ' (' + fixPrefixed.length + ' fix-report heading(s) carry a prefix before the id (' + fixPrefixed.slice(0, 3).join(', ') + (fixPrefixed.length > 3 ? ', ...' : '') + ') and were not reconciled)' : '';
  const carriedIds = new Set([...prior.keys(), ...applied.keys()].filter((id) => order.indexOf(id) === -1));
  for (const id of carriedIds) {
    const act = applied.get(id), was = prior.get(id);
    if (act && was && was.d !== 'open' && priorTitle.has(id) && !sameTitle(priorTitle.get(id), act.t) && reused.indexOf(id + '=' + was.d) === -1) reused.push(id + '=' + was.d);
    const d = act ? act.d : (was ? was.d : 'open');
    const src = act ? act.src : (was && was.src) || (d === 'open' ? '-' : 'recorded');
    const kt = act && typeof act.t === 'string' ? act.t : priorTitle.get(id);
    rows.push({ id, sev: sev(id), d: d, src: src, t: kt, carried: true });
  }
  const open = rows.filter((r) => r.d === 'open').length;
  const cell0 = (l) => (l.split('|')[1] || '').trim();
  // Ledger text reaches the console: control characters are masked and the list is capped, as the prefixed ids are.
  const msk = (x) => String(x).replace(/[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2060\u2066-\u2069\ufeff]/g, '?').slice(0, 40);
  const nm = (l) => msk(cell0(l)) || '?';
  const names = (a) => a.slice(0, 3).join(', ') + (a.length > 3 ? ', ...' : '');
  // A row outside the grammar whose id a regenerated row now owns is reset to open (a value outside the enum is
  // coerced to the safe default, ADR-227); it is NAMED with what it held, never replaced silently.
  const ids = new Set(rows.map((r) => r.id));
  const resetRows = badRows.filter((l) => ids.has(cell0(l)));
  const keptBad = badRows.filter((l) => !ids.has(cell0(l)));
  const cellAt = (l, i) => msk((l.split('|')[i] || '').trim());
  const resetNote = resetRows.length ? ' (' + resetRows.length + ' ledger row(s) not in the id | severity | disposition | source shape were reset to open and their text is not kept: ' + names(resetRows.map((l) => nm(l) + ' was ' + cellAt(l, 3) + ' / ' + cellAt(l, 4))) + ')' : '';
  const badNote = keptBad.length ? ' (' + keptBad.length + ' ledger row(s) not in the id | severity | disposition | source shape: ' + names(keptBad.map(nm)) + '; kept verbatim, not counted)' : '';
  const dupNote = dupIds.size ? ' (' + dupIds.size + ' finding id(s) have more than one ledger row, and the last row of each was used: ' + names([...dupIds]) + ')' : '';
  const reusedNote = reused.length ? ' (' + reused.length + ' recorded decision(s) DROPPED -- the id now names a different finding, so the decision no longer has a row: ' + reused.join(', ') + ')' : '';
  const staleNote = staleFix.length ? ' (' + staleFix.length + ' fix-report entr' + (staleFix.length === 1 ? 'y titles its' : 'ies title their') + ' finding differently from the review, so ' + (staleFix.length === 1 ? 'it was' : 'they were') + ' not reconciled -- a stale report, or a re-titled one: ' + staleFix.join(', ') + ')' : '';
  const unread = txt.map((l, i) => { const m = !taken.has(i) && cells(l); return m && prior.get(m[1])?.d !== m[3].toLowerCase() ? [m[1], i] : null; }).filter(Boolean);
  const lost = [...new Set(unread.map((u) => u[0]))].sort((a, b) => prior.has(b) - prior.has(a));
  const lostNote = lost.length ? ' (' + lost.length + ' finding row(s) ' + (unread.every((u) => li >= 0 && u[1] >= le) ? 'below the legend' : 'outside the ledger table') + ' are notes and are not counted: ' + names(lost.map(msk)) + ') (compare them with the table: a row that was not read may be the current one)' : '';
  const used = [blocks.length > (top >= 0 && !quote.has(top)) && (top < 0 ? 'no frontmatter, none stands above the ' + (ti < 0 ? 'table' : 'title') : 'the frontmatter at line ' + (top + 1)), hi >= 0 && txt.filter((l, i) => i > hi && !quote.has(i) && isLegend(l)).length > 1 && 'the legend at line ' + (li + 1)].filter(Boolean);
  const twoNote = used.length ? ' (used ' + used.join('; ') + ')' : '';
  if (rows.length === 0 && !unparsed && !orphanedLeft.length && !fixPrefixed.length && !at) return;
  const escapePipes = (t) => t.replace(/\\\\.|\|/g, (m) => (m === '|' ? '\\\\|' : m));
  const table = ['| Finding | Severity | Disposition | Source |', '|---------|----------|-------------|--------|']
    .concat(rows.map((r) => { const src = escapePipes(r.src || '-'); const mark = r.carried && !/\(not in the current review\)\s*\$/.test(src) ? ' (not in the current review)' : ''; return '| ' + r.id + ' | ' + r.sev + ' | ' + r.d + ' | ' + src + mark + ' |'; }))
    .concat(keptBad);
  const legend = ['Dispositions: \`open\` (recorded, not yet triaged), \`fixed\`, \`skipped\`, \`deferred\`.', 'Set \`deferred\` by hand and put the reason in the Source cell; both are preserved. A \`|\` in the reason is kept as prose and escaped on the next run.', 'Re-running the gate keeps every row it can. A row the current review no longer reports is kept and its Source cell flagged, so a finding does not leave this record silently. ONE exception: when a finding id is REUSED by a different finding, the earlier decision cannot keep a row — the id is taken — and it is dropped. A RECORDED decision (anything but \`open\`) is named on the console when that happens; a row still at \`open\` is replaced silently, because \`open\` records no decision to lose.'];
  // The person's lines stay where they were, byte for byte; an empty place gets the one blank line.
  const cr = raw.filter((l) => l.endsWith('\r')).length * 2 > raw.length ? '\r' : '';
  const gen = (a) => a.join('\n').split('\n').map((l) => l + cr);
  const seg = (a, b, d) => { const s = raw.slice(a, b).filter((l, k) => !taken.has(a + k)); return s.some((l) => l.trim()) ? s : d; };
  const above = top > 0 ? seg(0, top, []) : [];
  const beforeTitle = ti >= 0 ? seg(fe + 1, ti, [cr]) : [cr];
  const beforeTable = hi >= 0 ? seg(start, hi, [cr]) : [cr];
  const beforeLegend = seg(hi < 0 ? start : hi + 2, end, [cr]);
  if (li < 0 && beforeLegend.some((l) => l.trim())) {
    const z = beforeLegend.pop();
    if (z) beforeLegend.push(z.endsWith('\r') ? z : z + cr);
    beforeLegend.push(cr);
  }
  const after = li >= 0 && le < raw.length ? raw.slice(le) : [''];
  const body = [].concat(beforeTitle, gen(['# Phase ' + process.env.PADDED + ': Code Review Disposition']), beforeTable, gen(table), beforeLegend, gen(legend), after);
  // One line: the value feeds a line-oriented record a regex re-reads.
  const oneLine = (t) => String(t === undefined || t === null ? '' : t).replace(/[\r\n]+/g, ' ').trim();
  // JSON.stringify: YAML 1.2 is a JSON superset, so a colon, quote or leading '#' survives. The
  // bare form emitted 'title: Parser: loses data', which a real YAML reader rejects (driven).
  const yv = (t) => JSON.stringify(oneLine(t));
  const head = ['---', 'phase: ' + process.env.PADDED, 'review: ' + path.basename(process.env.REVIEW_FILE), 'titles: json', 'findings:']
    .concat(rows.map((r) => '  - id: ' + r.id + '\n    severity: ' + r.sev + '\n    disposition: ' + r.d
                          // Emitted whenever KNOWN, empty included ('### CR-01:'). Known-empty vs NOT
                          // KNOWN is the distinction; conflating them was a leak. Unknown stays absent.
                          + (typeof r.t === 'string' ? '\n    title: ' + yv(r.t) : '')))
    .concat(['open: ' + open, 'total: ' + rows.length])
    // Emitted only when there IS a shortfall, so an ordinary ledger gains no noise key and the
    // unchanged-run check below is unaffected on every review that parses cleanly.
    .concat(unparsed ? ['unparsed: ' + unparsed] : []).join('\n');
  const render = (stamp) => [].concat(above, gen([head, 'recorded: ' + stamp, '---']), body).join('\n');
  const stamped = txt.slice(top, fe).find((l) => l.startsWith('recorded: ')) || '';
  const notes = staleNote + unparsedNote + reusedNote + orphanNote + prefNote + dupNote + resetNote + badNote + lostNote + twoNote;
  if (old && norm(old) === norm(render(stamped.slice(10)))) {
    console.log('Code review disposition unchanged: ' + open + ' of ' + rows.length + ' finding(s) open' + notes);
    return;
  }
  fs.writeFileSync(DF, render(new Date().toISOString()));
  console.log('Code review disposition recorded: ' + open + ' of ' + rows.length + ' finding(s) open' + notes + ' — ' + DF);
  })();
" || echo "Code review disposition record skipped (non-blocking).")
[ -z "$_CRD_OUT" ] || printf '%s\n' "$_CRD_OUT"
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
# #4772: this file is Read, not textually substituted - write the parent command's original argument string in place of $ARGUMENTS so --ws reaches the query.
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
# code-review:post (#5745): rendered only when this run wrote the ledger, so two callers never dispatch one ledger state twice.
if printf '%s\n' "$_CRD_OUT" | LC_ALL=C grep -q '^Code review disposition recorded:'; then
  CODE_REVIEW_POST_HOOKS_JSON=$(gsd_run loop render-hooks code-review:post ${GSD_WS:+--ws=${GSD_WS##* }} --raw 2>/dev/null) || { CODE_REVIEW_POST_HOOKS_JSON=""; echo "Warning: code-review:post hooks could not be rendered (non-blocking)." >&2; }
  if [[ "$CODE_REVIEW_POST_HOOKS_JSON" == @file:* ]]; then CODE_REVIEW_POST_HOOKS_JSON=$(cat "${CODE_REVIEW_POST_HOOKS_JSON#@file:}" 2>/dev/null || true); fi
  # An envelope with no active hook dispatches nothing, so it is not printed.
  if [ -n "$CODE_REVIEW_POST_HOOKS_JSON" ] && ! printf '%s' "$CODE_REVIEW_POST_HOOKS_JSON" | tr -d '[:space:]' | LC_ALL=C grep -qF '"activeHooks":[]'; then
    printf 'CODE_REVIEW_POST_HOOKS_JSON=%s\n' "$CODE_REVIEW_POST_HOOKS_JSON"
  fi
fi

: "${GSD_WS?}"
COMMIT_DOCS=$(gsd_run query config-get commit_docs --raw ${GSD_WS:+--ws=${GSD_WS##* }} 2>/dev/null || echo "true")
# `-f` FOLLOWS a symlink, so this could hand the commit helper a link the script above just
# refused to write through -- the guard and its consumer disagreeing about the same path.
if [ "$COMMIT_DOCS" = "true" ] && [ -f "${DISPOSITION_FILE}" ] && [ ! -L "${DISPOSITION_FILE}" ]; then
  gsd_run query commit "docs(${PADDED}): record code review disposition" ${GSD_WS:+--ws=${GSD_WS##* }} --files "${DISPOSITION_FILE}" || true
fi
```

**`code-review:post` (#5745).** When the block above printed a `CODE_REVIEW_POST_HOOKS_JSON=` line, read its `activeHooks` in-context and dispatch each `kind == "step"` hook per @~/.claude/gsd-core/references/loop-hook-dispatch.md, with these argument forms instead of the reference's: `ref.skill` takes `args="${PHASE_NUMBER} --phase-dir ${PHASE_DIR}${GSD_WS:+ ${GSD_WS}}"`; `ref.command` runs as `: "${GSD_WS?}"; gsd_run ${ref.command} --phase "${PHASE_NUMBER}" --phase-dir "${PHASE_DIR}" ${GSD_WS:+--ws=${GSD_WS##* }} --raw`; a `ref.agent` prompt names both values. With no such line, dispatch nothing: the ledger did not change, no hook is active, or the render failed. A failing hook records a warning and this step continues, whatever its `onError`.
