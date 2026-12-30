# An STE writing skill and a better STE lint for gsd-core

**Date:** 2026-12-29

**Question:** What must maintainers know to define an agent skill that writes ASD-STE100 Simplified Technical English (STE), and a better STE lint?

**Status:** Research and design input. No skill, lint, ADR, policy file or GitHub state was changed.

[#7903](https://github.com/open-gsd/gsd-core/issues/7903) implements the main lint findings of this document.

**Read first:** The project already has an STE decision and an STE lint. [ADR-7849](../adr/7849-asd-ste100-simplified-technical-english.md), issue [#7849](https://github.com/open-gsd/gsd-core/issues/7849) and PR [#7850](https://github.com/open-gsd/gsd-core/pull/7850) added them on 2026-12-29. This work must change them. It must not start again.

**Source labels:**

| Label | Meaning |
|---|---|
| **[S]** | ASD-STE100 Issue 9, 2025-01-15. "p111" is page 111 of the PDF file, not the printed page number. |
| **[P]** | A file in this repository, as `path:line`. |
| **[M]** | Measured for this document. Section 7 gives the method. |
| **[W]** | A web page, read on 2026-12-29. |
| **[I]** | Inference. No source states it. |

---

## 1. Conclusions

1. **The lint passes on text that STE rejects.** It checks six things. Issue 9 has 53 rules. The default run reports 0 violations in 73 command files [M].
2. **Semicolons are not checked.** Rule 8.1 does not permit them [S p108]. There are 4,262 in the corpus, and 96 are in `commands/gsd/` [M].
3. **The word count does not agree with section 8 of the standard.** The prototype matched 2,781 of the 3,625 length findings. Of these, 777 (28%) have 25 words or less with the STE count [M].
4. **Wrapped sentences escape.** The lint reads one line at a time. It gives no finding for 2,055 sentences of more than 25 words in wrapped blocks [M].
5. **The changed-line check can pass without a check.** With an unknown `--base` ref, the lint reports success [M] [P `scripts/lint-ste.cjs:307-325`]. The CI job for a pull request gets the full Git history [P `.github/workflows/test.yml:208`]. Thus, the failure probably does not occur there today [I].
6. **A dictionary check cannot be a gate now.** A first prototype gave 95,713 findings, which is approximately one word in six [M].
7. **Do not commit the dictionary or a list that comes from it.** The standard does not give this project that permission [S p2, p38] [I].
8. **No external tool is a good dependency today.** Extend the local script (section 6).

**Recommendation:** Do the work in two parts. First, repair the lint: STE word count, sentences across lines, semicolons, and a hard failure for an unknown base ref. Then add a skill that applies the rules that a script cannot decide, and add a list of project terms.

---

## 2. What Issue 9 requires, and what a lint can decide

The standard has 53 writing rules in 9 sections, and a controlled dictionary [S p41, p131]. It also has 8 general recommendations (GR). They are not rules [S p123].

The standard gives three text types. Procedural text gives instructions in the imperative [S p89]. Descriptive text gives information and does not use the imperative [S p95]. Safety instructions tell the reader about a risk [S p103]. A note is descriptive text [S p91].

Columns: **Type** is P (procedural), D (descriptive), S (safety) or all. **Check** is one of these:

- **L**: a deterministic lint can decide it.
- **H**: a lint can find candidates with a heuristic. The text gives the risk of a false positive (FP).
- **W**: only a writer or a reviewer with the skill can decide it.

The L, H and W values are inference from the rule text and from section 7.

| Rule | Requirement in brief | PDF | Type | Check |
|---|---|---|---|---|
| 1.1 | Use only approved words, technical nouns and technical verbs. | p46 | all | H. FP high without a full term list. |
| 1.2 | Use an approved word only as its given part of speech. | p46 | all | H. Needs a part-of-speech tagger. FP high. |
| 1.3 | Use an approved word only with its approved meaning. | p48 | all | W |
| 1.4 | Use only the approved forms of verbs and adjectives. | p48 | all | H. Needs the dictionary. |
| 1.5 | A word is a technical noun if it fits one of 22 categories. | p49 | all | W. The result goes into the term list. |
| 1.6 | Use an unapproved dictionary word only as a technical noun, or as part of one. | p53 | all | H, with a term list. |
| 1.7 | Do not use a technical noun as a verb. | p55 | all | H. Needs a tagger and the term list. |
| 1.8 | Use the technical noun that the company or field approved. | p55 | all | H, with a term list. |
| 1.9 | Select a short, clear technical noun. | p56 | all | W |
| 1.10 | Do not use slang, jargon or regional words as technical nouns. | p56 | all | H for a short list. FP low on idioms. |
| 1.11 | Use one technical noun for one item. | p57 | all | H, with a list of rejected synonyms. |
| 1.12 | A technical verb must fit a category. Use an approved verb if one says the same thing. | p57-p59 | all | W. The result goes into the term list. |
| 1.13 | Do not use a technical verb as a noun. | p60 | all | H. Needs a tagger and the term list. |
| 1.14 | Use American spelling, unless a directive says differently. | p61 | all | H. FP from quoted output text. |
| 2.1 | A multi-word noun has three words or less. | p63 | all | H. Needs a tagger. FP high. |
| 2.2 | Write a long technical noun in full. Then shorten it or hyphenate it. | p64 | all | W |
| 3.1 | Use only the verb forms in the dictionary. | p67 | all | H, with the dictionary. |
| 3.2 | Use infinitive, imperative, simple tenses and the past participle as an adjective only. | p68 | all | H. FP medium. |
| 3.3 | Use the past participle as an adjective. | p68 | all | W |
| 3.4 | Do not use auxiliary verbs to make complex verb forms. | p69 | all | L for `has`, `have`, `had` with a participle. H for forms such as "must be adjusted", which the passive check also finds. |
| 3.5 | Use an "-ing" form only as a technical noun or a modifier in one. | p70 | all | H for the progressive. A general "-ing" check has FP high. |
| 3.6 | Use the active voice. A description can use the passive if the agent is unknown. | p71 | all | H. A script cannot know if the agent is unknown. |
| 3.7 | Describe an action with a verb, not a noun. | p75 | all | W |
| 4.1 | Write short, clear sentences with one topic. | p77 | all | W. Length is in 5.1 and 6.3. |
| 4.2 | Do not omit words and do not use contractions. | p79 | all | L for contractions. W for omitted words. |
| 4.3 | Use a vertical list for complex text, with set punctuation. | p80 | all | L for a comma or semicolon at the end of an item, and for an uppercase first letter. H for the period. |
| 4.4 | Connect related sentences with connecting words. | p83 | all | W |
| 4.5 | Use an article or a demonstrative adjective before a noun when applicable. | p84 | all | W |
| 5.1 | A procedural sentence has 20 words or less. This includes safety instructions. A note has 25. | p87 | P, S | H. The script must find the text type. |
| 5.2 | Give one instruction in a sentence, unless actions occur together. | p88 | P | H. Recall is low. |
| 5.3 | Write instructions in the imperative. | p89 | P | H. FP medium. |
| 5.4 | Put a necessary condition first, then a comma. | p90 | P | H. FP medium. |
| 5.5 | A note gives information only. | p91 | P | H for an imperative after "Note". |
| 6.1 | Give information gradually, one subject for each sentence. | p95 | D | W |
| 6.2 | Use key words and phrases to give structure. | p96 | D | W |
| 6.3 | A descriptive sentence has 25 words or less. | p98 | D | L |
| 6.4 | Use paragraphs for related information. | p99 | D | W |
| 6.5 | A paragraph has one topic. | p100 | D | W |
| 6.6 | A paragraph has six sentences or less. | p101 | D | L |
| 7.1 | Name the risk level with a word such as "warning" or "caution". | p104 | S | W |
| 7.2 | Start a safety instruction with a command or a condition. | p105 | S | H |
| 7.3 | Explain the risk or the result. | p106 | S | W |
| 8.1 | Do not use the semicolon. | p108 | all | L |
| 8.2 | Hyphenate words that are directly related. | p108 | all | W |
| 8.3 | Parentheses are permitted for seven stated purposes. | p109 | all | W |
| 8.4 | In a vertical list, the colon and each item end a sentence for the count. | p110 | all | L (count rule) |
| 8.5 | Text in parentheses counts as one word. Its contents are a separate sentence. | p111 | all | L (count rule) |
| 8.6 | Numbers, number with unit, abbreviations, identifiers, quoted text, titles and proper names count as one word. | p111-p114 | all | L for most. H for titles and proper names. |
| 8.7 | A hyphenated group counts as one word. | p114 | all | L (count rule) |
| 9.1 | If one word cannot replace another, write a different sentence. | p115 | all | W |
| 9.2 | Use each approved word correctly. | p119 | all | W |
| 9.3 | Do not make phrasal verbs from approved words. | p121 | all | H, with a list. FP low. |
| 9.4 | Keep a consistent style and wording. | p122 | all | W |
| GR-1 | Use "that" after verbs such as "make sure". | p123 | all | H. FP medium. |
| GR-2 | Make sure that "with" is not ambiguous. | p124 | all | W |
| GR-3 | Make sure that each pronoun is clear. | p125 | all | W |
| GR-4 | Make sure that the pronoun "this" is clear. | p125 | all | H for `This is`. FP high. |
| GR-5 | Look for false friends. | p126 | all | W |
| GR-6 | Do not use Latin abbreviations. | p126 | all | L |
| GR-7 | Use gender-neutral language. | p127 | all | L for a pronoun list. |
| GR-8 | Use the possessive form correctly, or not at all. | p127 | all | W |

---

## 3. How the current lint maps to the standard

### 3.1 Rules

| Lint rule | Issue 9 basis | Finding |
|---|---|---|
| `ste/no-contraction` | 4.2 [S p79] | Correct basis. It also flags quoted text. Quoted text can be outside STE [S p113] [I]. Possessives are correctly permitted. |
| `ste/no-latin-abbrev` | GR-6 [S p126] | GR-6 is a recommendation, not a rule. The project can be stricter, but the ADR must say so. |
| `ste/no-prose-arrow` | None | Issue 9 has no arrow rule. The text of the standard has "arrow" only as a noun. This is a project rule [I]. |
| `ste/unapproved-word` | 1.1, 1.10, 9.3 in part | A hand-written list of 34 patterns, not the dictionary [P `scripts/lint-ste.cjs:72-107`]. |
| `ste/sentence-length` | 6.3 only | One limit of 25 words [P `scripts/lint-ste.cjs:26`]. No 20-word limit (5.1). No section 8 count. |
| `ste/untracked-ignore` | None | A project rule. It is useful. |

The idea that the arrow rule has no STE basis is correct. The idea that the Latin rule has a rule basis is only partly correct.

### 3.2 Suggested replacements

The dictionary status comes from the extraction of section 4.

| Lint pattern or suggestion (line) | Status in Issue 9 | Action |
|---|---|---|
| `at this point in time` suggests `now` (86) | `now` is not approved. The dictionary gives `AT THIS TIME` [S p145]. | Change the suggestion. |
| `stays lean` suggests `remains concise` (100) | `remain` (verb) is not approved. `concise` has no entry. | Suggest a full rewrite. |
| `amongst` suggests `among` (80) | `among` is not approved (dictionary, p162). | Suggest `between` or `in`, by meaning [I]. |
| `sanity check` suggests `verification check` (91) | `verification` has no entry. `verify` gives `MAKE SURE` [S p422]. | Suggest `make sure that`. |
| `deep dive` suggests `detailed analysis` (89) | Neither word has an entry. | Suggest `full check` only after a dictionary check. |
| `bikeshed` suggests `debate minor details` (106) | `minor` is not approved. `debate` has no entry. | Change the suggestion. |
| `gotcha`, `heads-up`, `bulletproof`, `silver bullet`, `low-hanging fruit`, `yak shave` (92-105) | The suggestions use `constraint`, `notice`, `reliable`, `universal`, `improvement` or `prerequisite`. They have no entry. | Rewrite them. A term list can approve some [I]. |
| `tl;dr` suggests `summary` (97) | `summary` has no entry. It can be a document-part technical noun [I]. | Put it in the term list. |
| `straight to` suggests `directly to` (88) | `straight` is an approved adjective (p391). `directly` is approved (p218). | Keep. The basis is style, not the dictionary. |
| `in order to`, `aforementioned`, `leverage`, `endeavor` (74, 77, 78, 81) | No entry. Rule 1.1 does not permit them unless they are terms. | Keep. |
| `utilize`, `commence`, `facilitate`, `whilst`, `prior to`, `due to` | Each has a "not approved" entry. | Keep. |
| `subsequent to` | This phrase has no entry of its own. | Keep. The basis is style. |
| `footgun` suggests `hazard` | `hazard` (noun) is not approved, but safety regulations can use it [S p269]. | Suggest `risk` or a different sentence, after a dictionary check. |
| Latin suggestions (63-68) | `compare` is approved. GR-6 gives `for example` and `that is` [S p126]. | Keep. |

### 3.3 Gaps and contradictions

| Gap | Evidence |
|---|---|
| No semicolon check. | Rule 8.1 [S p108]. A test sentence with `;` passed [M]. |
| Line-by-line reading. | A 36-word sentence on two lines passed [M] [P `scripts/lint-ste.cjs:168-183`]. |
| Whitespace word count, without parentheses, quotes, units or list colons. | [P `scripts/lint-ste.cjs:252-263`]; [S p110-p114]. Each inline code span counts as one word, which agrees with 8.6 [I]. |
| Unknown base ref gives success. | `resolveGitDiff` returns an empty string [P `scripts/lint-ste.cjs:307-325`] [M]. |
| Outside `commands/gsd/`, only changed lines are checked, and only with a base ref. | [P ADR-7849 section 4]. GitHub sets `GITHUB_BASE_REF` only for pull request events. Thus, a merge group run checks the 73 command files only [I]. |
| `pi/package-agents/` is generated but not excluded. It has 672 findings with `--all`. | [P `scripts/lint-ste.cjs:46-58`] [M]. |
| Command frontmatter is skipped, so routing descriptions are not checked. | [P `scripts/lint-ste.cjs:159-163`]. ADR-7849 section 2 keeps them unchanged. |
| The CONTRIBUTING file cites rule 6.1 for the 25-word limit. The limit is rule 6.3. | [P `CONTRIBUTING.md:308`], [S p95, p98]. |
| The CONTRIBUTING file says "target 20 words". Rule 5.1 gives a maximum. | [P `CONTRIBUTING.md:308`], [S p87]. |
| The ADR speaks of "850-word" dictionary parsing. Issue 9 states 875 approved words. | [P ADR-7849, "Consequences"], [S p131]. |
| Policy says that all English Markdown "must adhere" to STE. The lint cannot show this, and the corpus does not do it. | [P `CONTRIBUTING.md:293`], section 7. |

No STE skill was found. The search covered tracked files under `skills/`, `commands/`, `agents/` and `gsd-core/`, and the local `.claude/skills/` folder.

---

## 4. The dictionary

### 4.1 Format

The word list has four columns [S p131]:

1. The word and its part of speech.
2. The approved meaning, or the approved alternatives.
3. An STE example.
4. A non-STE example.

An uppercase headword is approved. A lowercase headword is not approved [S p132]. There are eight parts of speech [S p132-p133].

Verbs list their permitted forms. Nouns list the singular only, and the plural is permitted unless a note says differently. Adjectives list comparative and superlative forms where applicable [S p133-p136]. Some words are approved as one part of speech and not as another [S p46].

The alternatives are suggestions. They can have a different part of speech, and then the sentence must change [S p137-p138]. An alternative can be a technical noun (TN) or a technical verb (TV).

### 4.2 Counts

| Measure | Approved | Not approved |
|---|---|---|
| Stated in the introduction [S p131] | 875 | 1,274 |
| Headword entries in the extraction [M] | 877 | 1,318 |

Method: PDFKit read the font and the position of each line on PDF pages 149-434. A bold line in the first column, with a part of speech, started an entry. An uppercase headword counted as approved. A few merged lines were repaired. The reason for the difference of 44 in the second column is not known. Visual checks covered pages 149 and 422 only.

| Part of speech | noun | verb | adjective | adverb | other |
|---|---|---|---|---|---|
| Approved entries | 241 | 208 | 228 | 114 | 86 |
| Not approved entries | 211 | 658 | 295 | 101 | 53 |

### 4.3 What a dictionary-backed check needs

1. The dictionary, from a local file that each user makes from a licensed copy. It cannot be in the repository (section 5).
2. A part-of-speech tagger, for rules 1.2, 1.7 and 1.13.
3. Word forms, so that `runs` matches `run`.
4. The project term list, for technical nouns and technical verbs (rules 1.5 to 1.13).

The prototype used only headwords that have no approved part of speech (1,172 headwords). It gave 95,713 findings [M]. It did not count words that the dictionary does not list, and it did not count wrong parts of speech. Thus, this number is a lower limit.

A term list does not solve most of the problem. The most frequent findings are `file` (4,281), `run` (2,942), `never` (2,229), `every` (2,019) and `exist` (2,009) [M]. Most of these are general words, not terms [I].

### 4.4 Proposed term list

**Location:** `docs/ste-terms.json` [I]. The `docs/` folder is not in the npm package [P `package.json:12-45`]. The `scripts/` folder is in the package, so a file there needs an exclude entry.

**Shape:** each entry has `term`, `kind` (TN or TV), `category` (rule 1.5 or 1.12), `meaning` in project words, and `avoid` (rejected synonyms, for rule 1.11). The file must not copy text from the dictionary.

Sample entries, all inference, for a maintainer to check:

| Term | Kind | Category | Note |
|---|---|---|---|
| worktree | TN | 19, computer science | |
| subagent | TN | 19 | `avoid`: "sub-agent" |
| orchestrator | TN | 19 | |
| workflow | TN | 19 | A GSD workflow file. |
| hook | TN | 19 | `hook` (verb) has a "not approved" entry. |
| capability | TN | 19 | A GSD capability. |
| frontmatter | TN | 19 | |
| roadmap, milestone, phase | TN | 15, documentation | GSD planning objects. |
| gate | TN | 19 | |
| commit | TN and TV | 19, and 1.12 category 2 | Both uses fit a category [S p55]. |
| spawn | TV | 2 c, system operations | No dictionary entry. |
| parse, lint, rebase, merge | TV | 2 c | |

Two words need an owner decision. `verify` has the approved alternative `MAKE SURE` [S p422], so rule 1.12 does not let it be a technical verb in the same meaning [S p59]. `run` (verb) has the alternative `OPERATE`. A program that runs can be a computer process verb [S p57], but the listed examples do not include "run".

---

## 5. Copyright and use conditions

### 5.1 What the text says

| Statement | Page |
|---|---|
| "no reproduction or publication of it, in whole or in part, shall be made without the written authority of an officer of ASD" | p2 |
| Irrevocable permission to use and reproduce goes to eight stated groups. These are aerospace associations, their members and customers, defense ministries, airworthiness authorities, and "Universities and research institutes for educational purposes". | p2 |
| The document "is available free of charge to all writers and users" through the STEMG, ASD and ASD-STAN websites. | p38 |
| "Unauthorized distribution of ASD-STE100" is prohibited without written permission from the STEMG. | p38 |
| "ASD-STE100 Simplified Technical English" is a registered EU trademark of ASD. | p2 |
| ASD, the STEMG and related organizations give no endorsement to producers of authoring tools. | p37 |

### 5.2 Inference

This section is not legal advice.

| Question | Inference |
|---|---|
| Is gsd-core in one of the eight groups? | No group describes a general open-source project. |
| Can the dictionary go into the public repository or the npm package? | No, not without written permission. |
| Can a word list that comes from the dictionary go there? | Treat it as "in part". Do not commit it without written permission. A plain list of words can have a different legal status in some countries. This was not examined. |
| Can the project paraphrase the rules and quote short phrases? | This document does that. A rule-by-rule paraphrase in a shipped skill is a larger use. Ask before it ships. |
| Can the project keep its hand-written phrase list? | Probably yes. ADR-7849 calls it a lexical check and does not name the dictionary as its source. Its authors must confirm this. A larger list of replacements from the dictionary needs the same permission. |
| Can the project say that it "complies with" STE? | Do not say so. No tool or check here can show it. |

**Needs confirmation from the owner or the STEMG.** Three uses need permission: a rule summary in a skill, a small replacement table, and a derived word list. The standard gives `stemg@asd-ste100.org` for change forms [S p39]. A permission request can start there.

---

## 6. Existing checkers and prose linters

| Tool | What its own page says | Fit for gsd-core |
|---|---|---|
| Vale | An MIT prose linter in Go, shipped as a binary. It has no writing rules of its own. [W](https://docs.vale.sh/), [W](https://github.com/vale-cli/vale) | Needs a binary in CI. This adds a tool outside npm [I]. |
| [vale-cli/STE](https://github.com/vale-cli/STE) | MIT Vale styles for STE with the section 8 count. No dictionary: the user builds it from a licensed copy. Verb and noun rules use an imperfect tagger and report warnings. 2 commits, 0 stars, no releases. | Good design reference. Too new to depend on [I]. |
| textlint | MIT, Markdown support, no bundled rules, Node 22.12 or later. [W](https://github.com/textlint/textlint) | Fits the Node version. A search found no STE rule package. |
| [abdavid/ste-lint](https://github.com/abdavid/ste-lint) | MIT, 14 checks, local dictionary build, needs `uv`, a PDF reader and a spaCy model, no Windows. Its README reports a 15.7% false-error rate on the STE examples. | No. It adds a Python tool chain. |
| [nurdism/ste-lint](https://github.com/nurdism/ste-lint) | MIT, Rust compiled to WASM, Node 22 or later, local dictionary extraction. 0 stars, 9 commits, 2 releases. The npm package `ste-lint` 0.2.0 comes from it. | No for now. It is less than one month old. Compare its rules when it is stable [I]. |
| [Boeing Simplified English Checker](https://www.boeing.com/company/simplified-english-checker) | A commercial checker for Windows, with an interactive and a batch mode. | No. It is commercial and not for an open-source CI [I]. |
| Other commercial products | The STEMG tools page says that ASD and the STEMG do not endorse or certify tools. This statement comes from a search result. The site refused a direct read. [W](https://www.asd-ste100.org/STEsoftware.html) | HyperSTE and Acrolinx were not checked. |

**What the project already rejected:** ADR-7849 rejected unenforced guidance, an LLM-based CI lint, and one large rewrite of all Markdown [P ADR-7849, "Alternatives considered"]. Issue #7849 also rejected external NLP or LLM linters, because of network use and non-deterministic results.

**Recommendation:** Keep `scripts/lint-ste.cjs` as the owner. `unified` and `remark-parse` are already development dependencies [P `package.json`]. The script is not shipped, so it can use them to read Markdown blocks correctly [I]. Use the rule design of vale-cli/STE as a comparison.

---

## 7. Measurements

### 7.1 The current lint

| Command | Result |
|---|---|
| `node scripts/lint-ste.cjs` | 0 violations, 73 files. |
| `node scripts/lint-ste.cjs --all --json` | 7,572 violations in 767 of 1,561 files. |

| Rule | Violations with `--all` |
|---|---|
| `ste/sentence-length` | 3,625 |
| `ste/no-prose-arrow` | 2,208 |
| `ste/no-contraction` | 873 |
| `ste/no-latin-abbrev` | 799 |
| `ste/unapproved-word` | 67 |
| `ste/untracked-ignore` | 0 |

### 7.2 Candidate checks

A temporary script, not committed, read the tracked Markdown in three groups:

- 73 command files.
- 442 prompt files (`agents/`, `gsd-core/`).
- 467 other files.

It excluded ADRs, translations, generated copies, research, PRDs, changesets and tests. It joined wrapped lines, removed code blocks and tables, and replaced inline code with one word.

**Sample method:** a random sample of 30 findings for each check, or 20 where stated, with a fixed seed. One reader judged each finding. No second reader checked the judgments.

| Candidate (rule) | Commands | Prompts | Other | Total | Files | Correct in sample | Proposal |
|---|---|---|---|---|---|---|---|
| Semicolon (8.1) | 96 | 2,476 | 1,690 | 4,262 | 669 | 29 of 30 | error |
| Over 25 words, STE count (6.3) | 11 | 1,939 | 2,447 | 4,397 | 645 | 28 of 30 | error |
| Procedural over 20 words (5.1) | 4 | 74 | 57 | 135 | 82 | 28 of 30 | warning |
| Perfect tense (3.4) | 7 | 178 | 207 | 392 | 251 | 30 of 30 | error |
| Contraction (4.2) | 0 | 578 | 126 | 704 | 226 | 17 of 20 | error (it is one today), with quote exemption |
| Latin abbreviation (GR-6) | 0 | 491 | 139 | 630 | 279 | 20 of 20 | error (project rule) |
| Arrow (no rule) | 0 | 1,465 | 378 | 1,843 | 282 | 20 of 20 | error (project rule) |
| List item ends in comma or semicolon (4.3) | 0 | 24 | 43 | 67 | 22 | 20 of 20 | error |
| Paragraph over 6 sentences (6.6) | 1 | 53 | 56 | 110 | 69 | 28 of 30 | warning |
| Unapproved modal (1.1) | 4 | 814 | 770 | 1,588 | 496 | 27 of 30 | warning |
| Phrasal verb, short list (9.3) | 11 | 152 | 106 | 269 | 182 | 29 of 30 | warning |
| Two instructions (5.2) | 3 | 45 | 14 | 62 | 49 | 28 of 30 | warning |
| Condition after command (5.4) | 12 | 140 | 43 | 195 | 125 | 24 of 30 | warning |
| Passive (3.6) | 232 | 2,947 | 3,582 | 6,761 | 815 | 24 of 30 | warning |
| Missing "that" (GR-1) | 3 | 123 | 83 | 209 | 135 | 21 of 30 | warning |
| British spelling (1.14) | 0 | 46 | 116 | 162 | 72 | 16 of 20 | warning |
| Progressive (3.2, 3.5) | 15 | 175 | 226 | 416 | 240 | 14 of 30 | warning, with exclusions |
| Any "-ing" word (3.5) | 414 | 9,395 | 6,824 | 16,633 | 935 | 7 of 20 | skill only |
| Dictionary word (1.1) | 2,503 | 55,117 | 38,093 | 95,713 | 978 | 19 of 30 | skill only |

Notes on the table:

- All 16 false progressive findings came from "missing", "nothing", "anything" and "something". An exclusion list removes them. The new precision was not measured.
- The passive count includes state adjectives such as "is set". Rule 3.3 permits them.
- The 20-word check uses a guess for procedural text: a list item that starts with a command verb. It finds few sentences, so its recall is probably low [I].
- The noun-cluster rule (2.1) was not measured. It needs a tagger.

---

## 8. Skill design

### 8.1 Division of work

| The lint does | The skill does |
|---|---|
| Counts words, finds semicolons, contractions, list punctuation and perfect tense. | Selects the text type (procedure, description, note or safety instruction). |
| Reports candidates for passive, progressive, modal and condition order. | Decides meaning, active voice, one instruction, topic, safety content and terms. |
| Reads the term list for rejected synonyms. | Proposes new terms and their category. |

The skill must not contain a copy of the rules that the lint decides. It tells the agent to run the lint and to correct the findings.

### 8.2 Triggers

Use the skill when an agent writes or edits English text for the project. This includes Markdown, commands, agent prompts, workflows, references, user messages, issues and PR bodies. Do not use it for translations or for quoted text.

A draft description: "Write or check gsd-core English in ASD-STE100 Simplified Technical English. Use before you edit English Markdown, commands, agents, workflows or user-facing messages."

### 8.3 Layout

```text
ste-writing/
  SKILL.md              steps, text types, do-not-change list, lint command
  references/
    rules.md            judgment rules in project words, with rule numbers
    terms.md            how to use and extend the term list
    examples.md         before and after pairs from this repository
```

`SKILL.md` stays short, and the agent reads a reference file only when it needs it. The skill must not contain the dictionary. It can name a local dictionary file that the user owns, through an environment variable.

### 8.4 Where it lives

| Option | Effect |
|---|---|
| A new command in `commands/gsd/` | Ships to each user, and adds a description to the skill listing. ADR-0011 sets a budget for this [P `docs/adr/0011-skill-surface-budget-module.md:10`]. |
| `skills/` | Generated from `commands/gsd/` [P ADR-7849 section 2]. It is not a place for hand-written skills. |
| `gsd-core/references/` | No listing cost, but it ships to each user. |
| `.claude/skills/ste-writing/` | No shipped cost. But `.gitignore` excludes `.claude/` [P `.gitignore:12`], and no file there is tracked. |

**Recommendation:** `.claude/skills/ste-writing/`, tracked. This needs a change to `.gitignore`: replace `.claude/` with the four patterns below. The third pattern keeps the other local skills ignored.

```text
.claude/*
!.claude/skills/
.claude/skills/*
!.claude/skills/ste-writing/
```

Add one line to `GEMINI.md` and `CONTRIBUTING.md` so that other runtimes find the file. Also remove this path from the `.claude/` exclusion of the lint, so that the skill is checked.

### 8.5 Text that must not change

The skill must keep these strings byte for byte:

- Frontmatter keys and values, fenced code, inline code, `@` includes and XML-style tags [P ADR-7849 section 2].
- The standing `<arguments>` block and its sentences [P `docs/adr/4780-labeled-arguments-block.md`]. 66 command files contain "An empty block means no arguments were passed." The sentence is passive, but it must stay [M].
- Sentences that code pins. One example is the workstream sentence that the lint itself skips [P `scripts/lint-ste.cjs:199`].
- Lines that the shipped-contract check reads as key lists. These start with `Parse`, `Extract` or a fixed phrase [P `scripts/lib/shipped-bindings.cjs`].
- Output strings, user prompts in quotes, and headings that a tool reads.

Before the agent changes a sentence in a command or workflow, it must search `tests/` and `scripts/` for that sentence. Changes to shipped text can also need an emitted-drift acknowledgment [P `CONTRIBUTING.md`, "Editing shipped content"].

### 8.6 Worked examples from project text

The "after" text is a proposal. No file was changed, and no dictionary check covered every word.

**Example 1.** `commands/gsd/pr-branch.md:18-19`. One sentence has two lines and more than 25 words. The lint passes it.

> Before: "Create a clean branch suitable for pull requests by filtering out `.planning/` commits from the current branch so reviewers see only code changes rather than GSD planning artifacts." <!-- ste-ignore: quoted example of current text -->

> After: "Make a clean branch for a pull request. Remove the `.planning/` commits of the current branch from the new branch. Thus, the reviewers see only the code changes, and not the GSD planning artifacts."

**Example 2.** `commands/gsd/autopause.md:42`. It has a semicolon (8.1).

> Before: "The autopause hooks are not installed here (Claude Code only); run the installer for Claude Code to add them." <!-- ste-ignore: quoted example of current text -->

> After: "The autopause hooks are not installed here (Claude Code only). To add them, run the installer for Claude Code."

**Example 3.** `commands/gsd/code-review.md:34`. It has a semicolon, an "-ing" form and an unapproved verb.

> Before: "Its findings serve as corroborating evidence only; `gsd-code-reviewer` alone verifies each claim against the source and writes `REVIEW.md`." <!-- ste-ignore: quoted example of current text -->

> After: "Use its findings only as more evidence. Only `gsd-code-reviewer` makes sure that each claim agrees with the source. Only this agent writes `REVIEW.md`."

**Example 4.** `commands/gsd/map-codebase.md:41`. It has a condition after a command and a passive form.

> Before: "Load it on demand here; it is deliberately omitted from `<execution_context>` so the common full-map path does not pay for it." <!-- ste-ignore: quoted example of current text -->

> After: "Load this file only when the flag is `--fast`. It is not in `<execution_context>`. Thus, the full-map procedure does not load it."

---

## 9. Lint design

### 9.1 Changes to the engine

1. **Read blocks, not lines.** Join a paragraph or a list item before the sentence split. Keep a map from each sentence to its source lines.
2. **Count as section 8 says.** Cover parentheses, quoted text, inline code, numbers with units, hyphenated groups and list colons.
3. **Scope by sentence.** Report a sentence when one of its lines is in the diff.
4. **Fail closed.** If a base ref is set and Git cannot resolve it, exit with code 2.
5. **Add severity.** An error fails the run. A warning prints and does not fail it. Add `severity` to `--json`.
6. **Exclude generated copies**, such as `pi/package-agents/`.

### 9.2 Rule table

| Rule id | Rule | Severity | Scope | ADR-7849 effect |
|---|---|---|---|---|
| `ste/sentence-length` | 6.3, with the section 8 count | error | changed sentences and all commands | Changes the count. |
| `ste/sentence-length-procedural` | 5.1 | warning | list items with a command verb | New. |
| `ste/no-semicolon` | 8.1 | error | same | New. |
| `ste/no-perfect-tense` | 3.4 | error | same | New. |
| `ste/no-contraction` | 4.2 | error | not in quoted text | Adds the exemption. |
| `ste/list-punctuation` | 4.3 | error | list items | New. |
| `ste/no-latin-abbrev` | GR-6 | error | same | Record it as a project rule. |
| `ste/no-prose-arrow` | project | error | same | Record that STE has no such rule. Keep the id. |
| `ste/unapproved-word` | 1.1, 1.10 | error | same | Repair the suggestions of section 3.2. |
| `ste/avoid-synonym` | 1.11 | warning | term list | New. |
| `ste/paragraph-length` | 6.6 | warning | paragraphs | New. |
| `ste/modal`, `ste/passive`, `ste/progressive`, `ste/phrasal-verb` | 1.1, 3.6, 3.2, 9.3 | warning | same | New. |
| `ste/multiple-instruction`, `ste/condition-first`, `ste/omitted-that`, `ste/spelling` | 5.2, 5.4, GR-1, 1.14 | warning | same | New. |
| `ste/untracked-ignore` | project | error | same | No change. |

A warning can become an error when a new sample shows 90% correct findings or more. This limit is a proposal.

Change the suppression so that it covers one sentence or one block. Today it covers one line, and a wrapped sentence needs a different scope.

### 9.3 Rollout

1. Repair the engine and the current six rules. Then clean `commands/gsd/`: 96 semicolons, 11 long sentences and 7 perfect tenses [M]. These numbers come from the prototype, so the final lint can differ.
2. Add the new error rules for changed sentences only. Do not rewrite old files in one PR. ADR-7849 already chose this.
3. Add the warning rules.
4. Add the term list and the skill.

No baseline file is necessary, because old text is checked only when it changes [I]. A contributor who edits one word in an old sentence must then correct that sentence. If this cost is too high, use a per-file count that can only decrease.

### 9.4 Tests

- One positive and one negative case for each rule id.
- Count tests for each element of rules 8.4 to 8.7, with project sentences, not sentences from the standard.
- A wrapped sentence in a diff where only the second line changed.
- An unknown base ref gives exit code 2.
- A list of excluded paths, which includes `pi/package-agents/`.
- The command corpus passes with 0 errors.

### 9.5 Change to ADR-7849

Amend ADR-7849, or replace section 4 with a new ADR. The amendment must record these items:

- The rule list and severity.
- The project rules that STE does not have.
- The approved-word count of 875.
- The fact that no dictionary is in the repository.
- The claim limit of section 5.

---

## 10. Open decisions for the owner

| Number | Decision | Recommendation |
|---|---|---|
| 1 | Ask ASD or the STEMG for written permission? | Yes. Until then, commit no dictionary data. |
| 2 | Keep the policy words "must adhere to STE"? | No. Say that contributors use the STE writing rules, and that the lint checks a stated subset. |
| 3 | Where does the skill live? | `.claude/skills/ste-writing/`, tracked. |
| 4 | Make semicolons an error? | Yes, for changed sentences. Clean the commands first. |
| 5 | Keep the arrow and Latin rules as errors? | Yes, and record them as project rules. |
| 6 | Who owns the term list, and where is it? | `docs/ste-terms.json`, changed in the PR that needs the term. |
| 7 | Are `verify` and `run` permitted as verbs? | Use "make sure" for `verify` in prose. Permit `run` for programs, and record it as a project exception. |
| 8 | Lint research files and PRDs? | Keep them in the changed-sentence scope. Exclude generated copies only. |
| 9 | Clean agent and workflow prompts? | Yes, as separate tracked work, after the engine is correct. Behavior tests must cover each rewrite. |

The process for this work is an enhancement issue with `approved-enhancement`, as for #7849 [I].

---

## 11. What was not checked

- The dictionary entries were not read one by one. The counts and statuses come from the extraction.
- The figures and tables of part 1 were not all compared with the PDF pages. Visual checks covered pages 2, 38, 111, 149 and 422.
- No external tool was installed or run.
- HyperSTE, Acrolinx, prices and the current STEMG site content were not checked.
- The effect of STE rewrites on agent behavior was not measured. ADR-7849 states a reliability benefit, and this work did not test it.
- The sample judgments have no second reader.
- A second script counted the semicolons again. It agreed for `commands/gsd/` (96). For the other files, only the total before exclusions was compared.
- The lint source was read through an index tool that reported a delay in its updates. The line numbers can differ by a small amount.
- Copyright and database law were not examined.
