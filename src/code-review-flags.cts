/**
 * Typed flag parser for the /gsd:code-review command (ADR-457 build-at-publish:
 * the hand-written bin/lib/code-review-flags.cjs collapsed to a TypeScript
 * source of truth). Behaviour is preserved byte-for-behaviour from the prior
 * hand-written .cjs; only types are added.
 *
 * This is the canonical IR for code-review argument parsing. The workflow
 * (code-review.md) delegates flag dispatch to this module so that tests assert
 * on a structured IR rather than rendered bash text, and the dispatch decision
 * is testable without instantiating the workflow.
 */

/** Parsed code-review flags. `--all` and `--auto` both imply `--fix`. */
export interface CodeReviewFlags {
  /** true when --fix is present (or implied by --all/--auto) */
  fix: boolean;
  /** true when --all is present (implies fix) */
  all: boolean;
  /** true when --auto is present (implies fix) */
  auto: boolean;
  /** --depth override value (`--depth=V` or `--depth V`), or '' if not supplied */
  depth: string;
  /** --files override value (`--files=V` or `--files V`), or '' if not supplied */
  files: string;
}

/** Workflow filename the orchestrator should load. */
export type CodeReviewWorkflow = 'code-review.md' | 'code-review-fix.md';

/**
 * Parse code-review flags from an argv array. The first positional argument
 * (phase number) is ignored — phase validation is handled by
 * `gsd-tools query init.phase-op`. Unknown flags are silently ignored.
 */
export function parseCodeReviewFlags(argv: string[]): CodeReviewFlags {
  const flags: CodeReviewFlags = {
    fix: false,
    all: false,
    auto: false,
    depth: '',
    files: '',
  };

  // #6235/#6240: the command documents `--files <list>` and `--depth <level>` with a space as
  // well as the `=` spelling. A bare flag takes the next token as its value unless that token
  // is itself a `--flag` (or absent), in which case the value stays empty, as for `--files=`.
  const takeValue = (index: number): string => {
    const next = argv[index + 1];
    return next !== undefined && !next.startsWith('--') ? next : '';
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    // eslint-disable-next-line local/named-args-spec-from-registry -- #6090: the arguments of the code-review command's own text, not a gsd-tools verb's flags
    if (arg === '--fix') {
      flags.fix = true;
    // eslint-disable-next-line local/named-args-spec-from-registry -- #6090: the arguments of the code-review command's own text, not a gsd-tools verb's flags
    } else if (arg === '--all') {
      flags.all = true;
    // eslint-disable-next-line local/named-args-spec-from-registry -- #6090: the arguments of the code-review command's own text, not a gsd-tools verb's flags
    } else if (arg === '--auto') {
      flags.auto = true;
    // eslint-disable-next-line local/named-args-spec-from-registry -- #6090: the arguments of the code-review command's own text, not a gsd-tools verb's flags
    } else if (arg.startsWith('--depth=')) {
      flags.depth = arg.slice('--depth='.length);
    // eslint-disable-next-line local/named-args-spec-from-registry -- #6090: the arguments of the code-review command's own text, not a gsd-tools verb's flags
    } else if (arg === '--depth') {
      flags.depth = takeValue(i);
      if (flags.depth !== '') i++;
    // eslint-disable-next-line local/named-args-spec-from-registry -- #6090: the arguments of the code-review command's own text, not a gsd-tools verb's flags
    } else if (arg.startsWith('--files=')) {
      flags.files = arg.slice('--files='.length);
    // eslint-disable-next-line local/named-args-spec-from-registry -- #6090: the arguments of the code-review command's own text, not a gsd-tools verb's flags
    } else if (arg === '--files') {
      flags.files = takeValue(i);
      if (flags.files !== '') i++;
    }
  }

  // --all and --auto imply --fix
  if (flags.all || flags.auto) {
    flags.fix = true;
  }

  return flags;
}

/**
 * Determine which workflow to dispatch based on parsed flags:
 *  - 'code-review-fix.md' when fix=true (--fix, --all, or --auto present)
 *  - 'code-review.md'     otherwise (review-only pass)
 */
export function resolveCodeReviewWorkflow(flags: CodeReviewFlags): CodeReviewWorkflow {
  return flags.fix ? 'code-review-fix.md' : 'code-review.md';
}
