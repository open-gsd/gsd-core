/**
 * Deterministic eval scoring verb (#10).
 * Moves coverage/infra/overall arithmetic out of the gsd-eval-auditor prompt
 * into code, per the framework's code-delegation discipline.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports -- #5178: io.cjs is an export= CommonJS module
import io = require('./io.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6090: cli-surface.cts is CommonJS, named as the other routers name it
import cliSurface = require('./cli-surface.cjs');

/** #5178: a usage refusal (typed envelope under `--json-errors`, else the human text); exit code stays 1. */
function refuse(message: string): void {
  io.writeUsageRefusal((s) => process.stderr.write(s), message);
  process.exitCode = 1;
}

interface EvalScoreResult {
  coverage_score: number;
  infra_score: number;
  overall_score: number;
  verdict: string;
}

const INFRA_VALUE: Record<string, number> = { ok: 1, partial: 0.5, missing: 0 };
const INFRA_TOKENS = new Set(Object.keys(INFRA_VALUE));

function computeEvalScore(covered: number, total: number, infra: string[]): EvalScoreResult {
  const coverage = total > 0 ? (covered / total) * 100 : 0;
  // unknown/typo tokens are treated as `missing` (score 0) by design — upstream agent only passes ok|partial|missing
  const infraSum = infra.reduce((acc, s) => acc + (INFRA_VALUE[s.trim().toLowerCase()] ?? 0), 0);
  const infraScore = (infraSum / 5) * 100;
  const overall = coverage * 0.6 + infraScore * 0.4;
  const round = (n: number) => Math.round(n * 100) / 100;
  const o = round(overall);
  const verdict =
    o >= 80 ? 'PRODUCTION READY' :
    o >= 60 ? 'NEEDS WORK' :
    o >= 40 ? 'SIGNIFICANT GAPS' : 'NOT IMPLEMENTED';
  return { coverage_score: round(coverage), infra_score: round(infraScore), overall_score: o, verdict };
}

function cmdEvalScore(_cwd: string, args: string[], raw: boolean): void {
  // `args` is the whole argv, the verb tokens first; a flag given bare reads as ''.
  const read = cliSurface.readHandlerFlags(args.slice(2), 'eval.score');
  if ('refusal' in read) {
    refuse(`${read.refusal}\n`);
    return;
  }
  const flags = read.flags as Record<string, string | null>;
  const coveredRaw = flags['covered'] ?? undefined;
  const totalRaw = flags['total'] ?? undefined;
  const infraRaw = flags['infra'] || '';
  const infra = infraRaw ? infraRaw.split(',').map((s) => s.trim().toLowerCase()) : [];
  const covered = Number(coveredRaw);
  const total = Number(totalRaw);
  if (
    coveredRaw === undefined || coveredRaw.trim() === '' ||
    totalRaw === undefined || totalRaw.trim() === '' ||
    !Number.isFinite(covered) || !Number.isFinite(total) ||
    infra.length !== 5
  ) {
    refuse('Usage: gsd-tools query eval.score --covered N --total N --infra a,b,c,d,e (each ok|partial|missing)\n');
    return;
  }
  // Domain validation: this is a public CLI verb, so reject out-of-domain inputs
  // rather than emit nonsense (covered>total -> coverage_score>100; negatives ->
  // negative scores). Counts must be non-negative integers and covered cannot
  // exceed total; infra tokens must match the documented ok|partial|missing set.
  if (!Number.isInteger(covered) || !Number.isInteger(total) || covered < 0 || total < 0 || covered > total) {
    refuse('Invalid eval.score domain: require integer counts with 0 <= covered <= total.\n');
    return;
  }
  const invalidInfra = infra.find((s) => !INFRA_TOKENS.has(s));
  if (invalidInfra !== undefined) {
    refuse(`Invalid eval.score infra token: ${invalidInfra || '<empty>'}. Expected ok|partial|missing.\n`);
    return;
  }
  const result = computeEvalScore(covered, total, infra);
  process.stdout.write(raw ? JSON.stringify(result) : JSON.stringify(result, null, 2));
  process.stdout.write('\n');
}

export = { cmdEvalScore, computeEvalScore };
