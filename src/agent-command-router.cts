/**
 * Agent command router — classify-failure subcommand handler.
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/agent-command-router.cjs
 * collapsed to a TypeScript source of truth. Behaviour is preserved byte-for-behaviour
 * from the prior hand-written .cjs; only types are added.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// eslint-disable-next-line @typescript-eslint/no-require-imports
import io = require('./io.cjs');
const { output, error, ERROR_REASON } = io;
// eslint-disable-next-line @typescript-eslint/no-require-imports -- export= CommonJS module (#6053)
import cliSurface = require('./cli-surface.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- export= CommonJS module (#6053)
import shellProjection = require('./shell-command-projection.cjs');
const { platformRemoveSync } = shellProjection;

// ─── Types ────────────────────────────────────────────────────────────────────

type QuotaExceededResult = {
  class: 'quota-exceeded';
  sentinel: string;
  retryAfterSeconds?: number;
};

type ClassifyHandoffBugResult = {
  class: 'classify-handoff-bug';
  sentinel: string;
};

type UnknownFailureResult = {
  class: 'unknown-failure';
};

type AgentFailureResult = QuotaExceededResult | ClassifyHandoffBugResult | UnknownFailureResult;

interface RouteAgentCommandOptions {
  args: string[];
  raw: boolean;
}

// ─── Constants ────────────────────────────────────────────────────────────────

/**
 * #2296 — The runtime enum of failure classes `classifyAgentFailure` can emit.
 *
 * `AgentFailureResult`'s class strings are TypeScript types, which erase at
 * runtime. Any second surface that needs to validate a class (the
 * `resolve-execution --failure-class` flag) would otherwise have to re-declare
 * the literals, giving two lists that can silently diverge. This frozen enum is
 * the single runtime source both surfaces consume.
 */
const AGENT_FAILURE_CLASSES = Object.freeze({
  QUOTA_EXCEEDED: 'quota-exceeded',
  CLASSIFY_HANDOFF_BUG: 'classify-handoff-bug',
  UNKNOWN_FAILURE: 'unknown-failure',
} as const);

const QUOTA_SENTINELS: string[] = [
  '429',
  'usage_limit_reached',
  'usage limit',
  'rate limit',
  'rate-limited',
  'rate_limit',
  'resource_exhausted',
  'quota',
  'too many requests',
  'exceeded your',
];

const CLASSIFY_HANDOFF_SENTINEL = 'classifyhandoffifneeded is not defined';

// ─── Implementation ───────────────────────────────────────────────────────────

function parseRetryAfter(body: unknown): number | undefined {
  // eslint-disable-next-line @typescript-eslint/no-base-to-string
  const match = String(body ?? '').match(/\bretry[-_ ]after[:\s]+(\d+)\b/i);
  if (!match) return undefined;
  const seconds = Number.parseInt(match[1], 10);
  return Number.isFinite(seconds) ? seconds : undefined;
}

function classifyAgentFailure(body: unknown): AgentFailureResult {
  // eslint-disable-next-line @typescript-eslint/no-base-to-string
  const normalized = String(body ?? '').toLowerCase();
  if (normalized.trim() === '') {
    return { class: AGENT_FAILURE_CLASSES.UNKNOWN_FAILURE };
  }

  for (const sentinel of QUOTA_SENTINELS) {
    if (normalized.includes(sentinel)) {
      const retryAfterSeconds = parseRetryAfter(body);
      return retryAfterSeconds === undefined
        ? { class: AGENT_FAILURE_CLASSES.QUOTA_EXCEEDED, sentinel }
        : { class: AGENT_FAILURE_CLASSES.QUOTA_EXCEEDED, sentinel, retryAfterSeconds };
    }
  }

  if (normalized.includes(CLASSIFY_HANDOFF_SENTINEL)) {
    return {
      class: AGENT_FAILURE_CLASSES.CLASSIFY_HANDOFF_BUG,
      sentinel: CLASSIFY_HANDOFF_SENTINEL,
    };
  }

  return { class: AGENT_FAILURE_CLASSES.UNKNOWN_FAILURE };
}

/** The bytes of a reply that are read: a longer one is classified by its start. */
const MAX_REPLY_BYTES = 1024 * 1024;

/**
 * The text of a reply file, which is then removed. Only a regular file (no link) with a `gsd-reply-` name, directly
 * in the temporary folder, is taken. The folders are compared as real paths: the temporary folder can be a link, and
 * it can have a short name on Windows.
 */
function takeReplyFile(file: string): string {
  const refuse = (why: string): never => error(`--reply-file takes a gsd-reply-* file of mktemp: ${why}`, ERROR_REASON.INVALID_ARGUMENT);
  if (!path.basename(file).startsWith('gsd-reply-')) refuse('the name is another one');
  const attempt = <T,>(read: () => T): T => {
    try {
      return read();
    } catch (cause) {
      return refuse(io.printableArg((cause as Error).message));
    }
  };
  if (!attempt(() => fs.lstatSync(file).isFile())) refuse('it is not a regular file');
  if (attempt(() => fs.realpathSync.native(path.dirname(path.resolve(file))) !== fs.realpathSync.native(os.tmpdir()))) {
    refuse('it is not directly in the temporary folder');
  }
  return attempt(() => {
    const buffer = Buffer.alloc(Math.min(fs.statSync(file).size, MAX_REPLY_BYTES));
    // No link and no pipe that replaced the file after the check.
    const handle = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    let body: string;
    try {
      body = buffer.toString('utf8', 0, fs.readSync(handle, buffer, 0, buffer.length, 0));
    } finally {
      fs.closeSync(handle);
    }
    platformRemoveSync(file, { force: true });
    return body;
  });
}

function routeAgentCommand({ args, raw }: RouteAgentCommandOptions): void {
  const subcommand = args[1];
  if (subcommand !== 'classify-failure') {
    error('Unknown agent subcommand. Available: classify-failure', ERROR_REASON.SDK_UNKNOWN_COMMAND);
  }

  // Every word is text to classify, so only the seam's own refusals apply: a leftover {GSD_WS} (#6053).
  const { flags } = cliSurface.readVerbArgs(args, 'agent.classify-failure', error);
  // `--reply-file <path>` reads the reply that the orchestrator wrote to its `mktemp` file, then removes that file.
  const file = flags['reply-file'];
  if (typeof file === 'string') {
    output(classifyAgentFailure(takeReplyFile(file)), raw, undefined);
    return;
  }
  const bodyArgs = args.slice(2).filter((arg) => arg !== '--');
  output(classifyAgentFailure(bodyArgs.join(' ')), raw, undefined);
}

export = {
  AGENT_FAILURE_CLASSES,
  classifyAgentFailure,
  routeAgentCommand,
};
