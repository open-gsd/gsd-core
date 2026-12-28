/**
 * `query executor.automated --plan-file <path>`: step 0c, the `<automated>` command guard, as a
 * single command (#4767, #6216, ADR-6216 §5).
 *
 * VERIFY-ONLY and fail-closed: it reads the plan, reads every `<automated>` command in it as shell
 * text, never runs one, and exits 42 when a command would leave the worktree, names a path inside the
 * main checkout, or cannot be read. The text is read by a quote-aware reader of the shell grammar a
 * planner writes (lists, pipelines, groups, substitutions, heredocs), not by a regular expression, so
 * quoted prose is data and a verb after `if`, `do` or `$(` is a command. What it leaves out is stated
 * in `gsd-core/references/worktree-path-safety.md` step 0c.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6216 CJS interop import, as in the sibling modules
import io = require('./io.cjs');
import fs from 'node:fs';
import path from 'node:path';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6216 CJS interop import, as in adr-parser.cts
import cliExitModule = require('./cli-exit.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6216 CJS interop import of an `export =` module
import grounding = require('./verify-command-grounding.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6216 CJS interop import of an `export =` module
import capabilityLedger = require('./capability-ledger.cjs');
import { GUARD_EXIT_CODE, readWorktree, type ExecutorGuardDeps } from './executor-guard.cjs';
import { extractTaggedBlocks, stripTaggedBlocks } from './markdown-sectionizer.cjs';
import { tryWithinRootLexical } from './security.cjs';

const { output } = io;
const { ExitError } = cliExitModule;

/** The deepest nesting read: groups, substitutions and interpreter payloads together. Deeper is refused. */
export const MAX_NESTING = 64;

/** A plan larger than this is refused unread. */
export const PLAN_MAX_BYTES = 8 * 1024 * 1024;

/** The longest path followed; no system opens a longer one. */
export const PATH_MAX_CHARS = 32768;

/** How much text one command may make the check read, its payloads read again at each level included. */
export const READ_MAX_CHARS = 32 * 1024 * 1024;

const WIN = process.platform === 'win32';

/** What separates a path list. On Windows, `;`, and the `:` of a Git Bash list, but not a drive's: one letter at the start of a path, ahead of `:/` or `:\`. */
const PATH_LIST_RE = WIN ? /;|:(?![\\/])|(?<!(?:^|[^\w.\-\\/])[\\/]*[A-Za-z]):/ : /:/;

/**
 * The `:` that PATH_LIST_RE takes for a drive's, where a Git Bash drive (`/c/`, or `///c/` as `native` reads it) follows: `a:/c/x` is also
 * a list of `a` and `/c/x`. Another path after it is left alone: in `D:/repo/x` it would be read on the current drive.
 */
const AFTER_ONE_LETTER_RE = /:(?=(?:\/|\/{3,})[A-Za-z]\/)/;

/** The two checkouts a command is judged against, both resolved. */
export interface CommandRoots {
  worktree: string;
  main: string;
}

/** Why a command is refused; thrown out of the scan at the first one. */
class Refused extends Error {}

function unreadable(why: string): never {
  throw new Refused(`cannot be read as shell: ${why}`);
}

/** The one-letter escapes of `$'…'` and a `printf` format; `echo` and `%b` leave the last three as written. */
const ESCAPES: Record<string, string> = {
  n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?',
};
/** `control` is the letter of `\cx`, which only `$'…'` has; there `\c\\` is one character. */
const escapeRe = (control: string): RegExp => new RegExp(
  String.raw`\\(?:x\{([0-9A-Fa-f]*)\}?|x([0-9A-Fa-f]{1,2})|u([0-9A-Fa-f]{1,4})|U([0-9A-Fa-f]{1,8})|(0?)([0-7]{1,3})|${control}(\\\\|[\s\S])|([\s\S]))`, 'g');
const ANSI_ESCAPE_RE = escapeRe('c');
const PRINT_ESCAPE_RE = escapeRe('(?!)');

/**
 * `text` with its backslash escapes decoded as bash does, as bytes, so `\xc3\xa9` is one character. `ansi` is `$'…'`, where
 * `\cx` is a control character and `\x{2f}` an escape; `format` is printf's; `echo` and `operand` (printf's `%b`) take three octal digits after a
 * leading `0`, which `echo` requires, and have no escaped quotes. `sh` is the `echo` of `dash`, which needs no `0` and has no `\x`, `\u`, `\U` or `\E`.
 * An escape the shell does not know keeps its backslash.
 */
function unescaped(text: string, kind: 'ansi' | 'format' | 'operand' | 'echo' | 'sh'): string {
  const printing = kind === 'operand' || kind === 'echo' || kind === 'sh';
  const bytes = Buffer.from(text, 'utf8').toString('latin1').replace(kind === 'ansi' ? ANSI_ESCAPE_RE : PRINT_ESCAPE_RE, (
    whole: string, braced?: string, hex?: string, u4?: string, u8?: string, zero?: string, octal?: string, control?: string, other?: string,
  ) => {
    if (braced !== undefined && kind !== 'ansi') return whole;
    if (kind === 'sh' && ((hex ?? u4 ?? u8) !== undefined || other === 'E')) return whole;
    if (braced !== undefined || hex !== undefined) return String.fromCharCode(parseInt((braced ?? hex) || '0', 16) & 0xff);
    const point = u4 ?? u8;
    if (point !== undefined) {
      const code = parseInt(point, 16);
      return code > 0x10ffff ? '' : Buffer.from(String.fromCodePoint(code), 'utf8').toString('latin1');
    }
    if (octal !== undefined) {
      if (kind === 'echo' && zero !== '0' && octal[0] !== '0') return whole;
      const digits = `${zero ?? ''}${octal}`;
      const length = printing && zero === '0' ? 4 : 3;
      return String.fromCharCode(parseInt(digits.slice(0, length), 8) & 0xff) + digits.slice(length);
    }
    if (control !== undefined) return control === '?' ? '\x7f' : String.fromCharCode(control.charCodeAt(0) & 0x1f);
    return printing && /['"?]/.test(other ?? '') ? whole : ESCAPES[other ?? ''] ?? whole;
  });
  return Buffer.from(bytes, 'latin1').toString('utf8');
}

/** The part of `text` that `echo` or `%b` prints: a `\c` ends the output. */
function untilStop(text: string): string {
  for (const m of text.matchAll(/\\([\s\S])/g)) if (m[1] === 'c') return text.slice(0, m.index);
  return text;
}

// ─── Reading: shell text to commands ────────────────────────────────────────────────────────────

interface Simple {
  kind: 'simple';
  /** Words as the shell would pass them; an expansion is kept as a placeholder without `/`. */
  words: string[];
  /** Redirect targets. */
  targets: string[];
  /** Heredoc bodies and here-strings. */
  input: string[];
  /** Command and process substitutions: each runs in its own subshell. */
  subs: List[];
  /** The head of a `for`, `select` or `case`, or a group's redirects: words, not a command. */
  data: boolean;
}

interface Group {
  kind: 'group';
  /** `( … )` runs in a subshell; `{ … }`, `if`, a loop and `case` do not. A function's body moves nothing where it is defined. */
  subshell: boolean;
  /** A loop's or `case`'s head, and the redirects after the group. */
  parts: Simple[];
  list: List;
}

type Command = Simple | Group;

/** Pipelines joined by `&&` or `||`, and whether `&` sends the whole to the background. */
interface AndOr {
  pipelines: Command[][];
  background: boolean;
}

type List = AndOr[];

const BOUNDARY = String.raw`(?=[\s;&|()<>]|$)`;
const OPENER_RE = new RegExp(String.raw`(\{|if|while|until|for|select|case)${BOUNDARY}`, 'y');
/** Words that may stand before a command without being one. */
const PREFIX_RE = new RegExp(String.raw`(?:then|do|else|elif|!|coproc|time(?:[ \t]+-p)?|function[ \t]+[^\s;&|()<>]+)${BOUNDARY}`, 'y');
const CLOSER: Record<string, string> = { '{': '}', if: 'fi', while: 'done', until: 'done', for: 'done', select: 'done', case: 'esac' };
const DEFINITION_RE = /\([ \t]*\)/y;
/** The number or name before a redirect after a group: `done 2>&1`. */
const DESCRIPTOR_RE = /(?:\d+|\{\w+\})?(?=[<>]|&>)/y;
const REDIRECT_RE = /&>>?|<<<|<<-?|<>|<&|>&|>>|>\||<|>/y;
const WORD_END = new Set([' ', '\t', '\r', '\n', ';', '&', '|', '(', ')', '<', '>']);

/** What is left of `READ_MAX_CHARS`, shared by every reader of one command. */
interface Budget {
  left: number;
}

function spend(budget: Budget, chars: number): void {
  budget.left -= chars + 64;
  if (budget.left < 0) unreadable(`its payloads add up to over ${READ_MAX_CHARS} characters`);
}

class ShellReader {
  private pos = 0;
  private pending: { delimiter: string; strip: boolean; literal: boolean; into: Simple }[] = [];

  constructor(private readonly text: string, private nesting: number, private readonly budget: Budget) {
    spend(budget, text.length);
  }

  /** Read a list up to `close`: `)`, a closing word, or (null) the end of the text. */
  list(close: string | null): List {
    if (this.nesting > MAX_NESTING) unreadable(`nested more than ${MAX_NESTING} deep`);
    this.nesting += 1;
    const out: List = [];
    let pipelines: Command[][] = [];
    let pipe: Command[] = [];
    // After `&&`, `||` or `|` the next command joins what came before, across a newline too.
    let joins: '' | 'list' | 'pipe' = '';
    let defining = false; // the next group is a function's body
    const endPipe = (): void => {
      if (pipe.length > 0) pipelines.push(pipe);
      pipe = [];
    };
    const endList = (background: boolean): void => {
      endPipe();
      if (pipelines.length > 0) out.push({ pipelines, background });
      pipelines = [];
      joins = '';
    };
    const add = (command: Command): void => {
      if (joins !== 'pipe') endPipe();
      pipe.push(command);
      joins = '';
      defining = false;
    };
    const addGroup = (subshell: boolean, close: string, parts: Simple[]): void => {
      const list = this.list(close);
      add({ kind: 'group', subshell: subshell || defining, list, parts: [...parts, this.redirects()] });
    };
    for (;;) {
      this.blanks();
      const c = this.text[this.pos];
      if (c === undefined) {
        if (close !== null) unreadable(`'${close}' is missing`);
        endList(false);
        break;
      }
      if (c === ')') {
        this.pos += 1;
        if (close === 'esac') { endList(false); continue; } // the end of a `case` pattern
        if (close !== ')') unreadable("a ')' closes nothing");
        endList(false);
        break;
      }
      if (c === '\n') {
        this.pos += 1;
        this.readHeredocs();
        if (joins === '') endList(false);
        continue;
      }
      if (c === ';') { this.pos += 1; endList(false); continue; }
      if (c === '&' && this.text[this.pos + 1] !== '>') {
        const both = this.text[this.pos + 1] === '&';
        this.pos += both ? 2 : 1;
        if (both) { endPipe(); joins = 'list'; } else endList(true);
        continue;
      }
      if (c === '|') {
        const next = this.text[this.pos + 1];
        this.pos += next === '|' || next === '&' ? 2 : 1;
        if (next === '|') { endPipe(); joins = 'list'; } else joins = 'pipe';
        continue;
      }
      if (c === '(') {
        if (this.isArithmetic(this.pos)) {
          const subs: List[] = [];
          this.arithmetic(subs);
          add({ kind: 'simple', words: [], targets: [], input: [], subs, data: true });
          continue;
        }
        if (this.match(DEFINITION_RE) !== null) { defining = true; continue; }
        this.pos += 1;
        addGroup(true, ')', []);
        continue;
      }
      if (close !== null && close !== ')' && this.takeWord(close)) { endList(false); break; }
      const prefix = this.match(PREFIX_RE);
      if (prefix !== null) { defining = prefix[0].startsWith('function'); continue; }
      const opener = this.match(OPENER_RE);
      if (opener !== null) {
        const word = opener[1];
        const headed = word === 'for' || word === 'select' || word === 'case';
        addGroup(false, CLOSER[word], headed ? [{ ...this.simple(), data: true }] : []);
        continue;
      }
      add(this.simple());
    }
    this.nesting -= 1;
    return out;
  }

  private match(re: RegExp): RegExpExecArray | null {
    re.lastIndex = this.pos;
    const m = re.exec(this.text);
    if (m !== null) this.pos += m[0].length;
    return m;
  }

  private takeWord(word: string): boolean {
    const next = this.text[this.pos + word.length];
    if (!this.text.startsWith(word, this.pos) || (next !== undefined && !WORD_END.has(next))) return false;
    this.pos += word.length;
    return true;
  }

  /** Skip blanks, line continuations and a comment. */
  private blanks(): void {
    for (;;) {
      const c = this.text[this.pos];
      if (c === ' ' || c === '\t' || c === '\r') this.pos += 1;
      else if (c === '\\' && /^\\\r?\n/.test(this.text.slice(this.pos, this.pos + 3))) {
        this.pos = this.text.indexOf('\n', this.pos) + 1;
      } else if (c === '#') {
        const end = this.text.indexOf('\n', this.pos);
        this.pos = end === -1 ? this.text.length : end;
      } else return;
    }
  }

  private simple(): Simple {
    const cmd: Simple = { kind: 'simple', words: [], targets: [], input: [], subs: [], data: false };
    for (;;) {
      this.blanks();
      const c = this.text[this.pos];
      const next = this.text[this.pos + 1];
      if (c === undefined || c === '\n' || c === ';' || c === '|' || c === ')') return cmd;
      if (c === '(') {
        // `name=( … )` is an array; `name()` ends here, and its body is read as the next command.
        if (this.text[this.pos - 1] !== '=') return cmd;
        this.pos += 1;
        cmd.subs.push(this.list(')'));
      } else if ((c === '<' || c === '>') && next === '(') {
        this.pos += 2;
        cmd.subs.push(this.list(')'));
      } else if (c === '<' || c === '>' || (c === '&' && next === '>')) {
        this.redirect(cmd);
      } else if (c === '&') {
        return cmd;
      } else {
        const word = this.word(cmd.subs);
        const after = this.text[this.pos];
        // `2>file`, `{fd}>file`: the number or name belongs to the redirect.
        if (!((after === '<' || after === '>') && /^(\d+|\{\w+\})$/.test(word))) cmd.words.push(word);
      }
    }
  }

  /** The redirects after a group, which belong to the group and not to the next command. */
  private redirects(): Simple {
    const cmd: Simple = { kind: 'simple', words: [], targets: [], input: [], subs: [], data: true };
    for (;;) {
      this.blanks();
      if (this.match(DESCRIPTOR_RE) === null) return cmd;
      this.redirect(cmd);
    }
  }

  private redirect(cmd: Simple): void {
    const op = (this.match(REDIRECT_RE) as RegExpExecArray)[0];
    this.blanks();
    const from = this.pos;
    // `< <(…)` and `> >(…)`: the target is a process substitution.
    if (/^[<>]\($/.test(this.text.slice(from, from + 2)) && !op.startsWith('<<')) {
      this.pos += 2;
      cmd.subs.push(this.list(')'));
      return;
    }
    const word = this.word(cmd.subs);
    if (this.pos === from) unreadable(`'${op}' has no target`);
    if (op === '<<' || op === '<<-') {
      const literal = /['"\\]/.test(this.text.slice(from, this.pos));
      this.pending.push({ delimiter: word, strip: op === '<<-', literal, into: cmd });
    } else if (op === '<<<') cmd.input.push(word);
    else cmd.targets.push(word);
  }

  /** The bodies of the heredocs opened on the line just ended. */
  private readHeredocs(): void {
    for (const doc of this.pending) {
      const lines: string[] = [];
      while (this.pos < this.text.length) {
        const nl = this.text.indexOf('\n', this.pos);
        const end = nl === -1 ? this.text.length : nl;
        let line = this.text.slice(this.pos, end).replace(/\r$/, '');
        this.pos = nl === -1 ? end : nl + 1;
        if (doc.strip) line = line.replace(/^\t+/, '');
        if (line === doc.delimiter) break;
        lines.push(line);
      }
      const body = lines.join('\n');
      doc.into.input.push(body);
      if (!doc.literal) new ShellReader(body, this.nesting, this.budget).expansions(doc.into.subs);
    }
    this.pending = [];
  }

  /** The substitutions the shell runs in a heredoc body whose delimiter is not quoted. */
  private expansions(subs: List[]): void {
    while (this.pos < this.text.length) {
      const c = this.text[this.pos];
      if (c === '$') this.dollar(subs, true);
      else if (c === '`') this.backtick(subs);
      else this.pos += c === '\\' ? 2 : 1;
    }
  }

  private word(subs: List[]): string {
    let out = '';
    for (;;) {
      const c = this.text[this.pos];
      if (c === undefined || WORD_END.has(c)) return out;
      if (c === '\\') {
        const next = this.text[this.pos + 1];
        this.pos += 2;
        if (next === '\r' && this.text[this.pos] === '\n') this.pos += 1;
        else if (next !== '\n') out += next ?? '\\';
      } else if (c === "'") out += this.single();
      else if (c === '"') out += this.double(subs);
      else if (c === '$') out += this.dollar(subs, false);
      else if (c === '`') out += this.backtick(subs);
      else {
        out += c;
        this.pos += 1;
      }
    }
  }

  private single(): string {
    const end = this.text.indexOf("'", this.pos + 1);
    if (end === -1) unreadable("a ' is not closed");
    const out = this.text.slice(this.pos + 1, end);
    this.pos = end + 1;
    return out;
  }

  private double(subs: List[]): string {
    let out = '';
    this.pos += 1;
    for (;;) {
      const c = this.text[this.pos];
      if (c === undefined) return unreadable('a " is not closed');
      if (c === '"') { this.pos += 1; return out; }
      if (c === '\\') {
        const next = this.text[this.pos + 1] ?? '';
        if (next === '\n') { this.pos += 2; continue; }
        out += next !== '' && '$`"\\'.includes(next) ? next : c + next;
        this.pos += 2;
      } else if (c === '$') out += this.dollar(subs, true);
      else if (c === '`') out += this.backtick(subs);
      else {
        out += c;
        this.pos += 1;
      }
    }
  }

  /** `$…`: an expansion yields a placeholder, and a command substitution is read as a list. */
  private dollar(subs: List[], quoted: boolean): string {
    const next = this.text[this.pos + 1];
    if (next === "'" && !quoted) return this.ansi();
    if (next === '"' && !quoted) { this.pos += 1; return this.double(subs); }
    if (next === '(') {
      if (this.isArithmetic(this.pos + 1)) {
        this.pos += 1;
        this.arithmetic(subs);
        return '$((…))';
      }
      this.pos += 2;
      subs.push(this.list(')'));
      return '$(…)';
    }
    if (next === '{') {
      this.pos += 2;
      this.parameter(subs, quoted);
      return '${…}';
    }
    this.pos += 1;
    return '$';
  }

  /** `$'…'`, its escapes decoded; bash ends the text at a NUL. */
  private ansi(): string {
    this.pos += 2;
    const start = this.pos;
    for (;;) {
      const c = this.text[this.pos];
      if (c === undefined) return unreadable("a $' is not closed");
      if (c === "'") break;
      this.pos += c === '\\' ? 2 : 1;
    }
    this.pos += 1;
    return unescaped(this.text.slice(start, this.pos - 1), 'ansi').split('\0')[0];
  }

  private parameter(subs: List[], quoted: boolean): void {
    for (;;) {
      const c = this.text[this.pos];
      if (c === undefined) unreadable("a ${ is not closed");
      if (c === '}') { this.pos += 1; return; }
      if (c === '\\') this.pos += 2;
      else if (c === '"') this.double(subs);
      else if (c === "'" && !quoted) this.single();
      else if (c === '$') this.dollar(subs, quoted);
      else if (c === '`') this.backtick(subs);
      else this.pos += 1;
    }
  }

  private backtick(subs: List[]): string {
    let body = '';
    this.pos += 1;
    for (;;) {
      const c = this.text[this.pos];
      if (c === undefined) return unreadable('a ` is not closed');
      this.pos += 1;
      if (c === '`') break;
      const next = this.text[this.pos];
      if (c === '\\' && next !== undefined && '$`\\'.includes(next)) {
        body += next;
        this.pos += 1;
      } else body += c;
    }
    subs.push(new ShellReader(body, this.nesting, this.budget).list(null));
    return '$(…)';
  }

  /** Whether the `(` at `at` opens `(( … ))`, whose inner parenthesis closes right before the outer one. */
  private isArithmetic(at: number): boolean {
    if (this.text[at + 1] !== '(') return false;
    let depth = 0;
    for (let i = at; i < this.text.length; i++) {
      if (this.text[i] === '(') depth += 1;
      else if (this.text[i] === ')') {
        depth -= 1;
        if (depth === 1) return this.text[i + 1] === ')';
      }
    }
    return false;
  }

  /** Skip `(( … ))`, reading only the command substitutions in it. */
  private arithmetic(subs: List[]): void {
    let depth = 0;
    for (;;) {
      const c = this.text[this.pos];
      if (c === undefined) unreadable('a (( is not closed');
      if (c === '$' && this.text[this.pos + 1] === '(') { this.dollar(subs, true); continue; }
      if (c === '`') { this.backtick(subs); continue; }
      this.pos += 1;
      if (c === '(') depth += 1;
      else if (c === ')') {
        depth -= 1;
        if (depth === 0) return;
      }
    }
  }
}

// ─── Resolving: where a path lands ──────────────────────────────────────────────────────────────

/** Git Bash spells a drive as `/c/…`; a file URL puts slashes ahead of one (`///C:/…`). Three slashes or more are one. `\\?\UNC\host` is `\\host`. */
function native(p: string): string {
  if (!WIN) return p;
  const plain = p.replace(/^[\\/]{2}[.?][\\/]UNC(?=[\\/])/i, '/').replace(/^[\\/]+(?=[A-Za-z]:[\\/])/, '').replace(/^[\\/]{3,}/, '/');
  const drive = /^\/([A-Za-z])(?=\/|$)/.exec(plain);
  return drive ? `${drive[1]}:\\${plain.slice(3)}` : plain;
}

function real(p: string): string | null {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

/**
 * Follow `p` (relative to `from`, itself already followed) one segment at a time, through each link. A segment that does not exist yet (a
 * directory an earlier task or the command itself makes) is kept as written.
 */
function follow(p: string, from: string, hops = 0): string {
  if (hops > 40) unreadable(`${p} is a chain of links that does not end`);
  if (p.length + from.length > PATH_MAX_CHARS) unreadable(`a path of over ${PATH_MAX_CHARS} characters`);
  const root = path.isAbsolute(p) ? path.parse(p).root : '';
  let cur = root === '' ? from : real(root) ?? root;
  let missing = 0; // how many segments at the end of `cur` do not exist
  for (const segment of p.slice(root.length).split(WIN ? /[\\/]+/ : /\/+/)) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      cur = path.dirname(cur);
      missing = Math.max(0, missing - 1);
      continue;
    }
    const next = cur.endsWith(path.sep) ? cur + segment : cur + path.sep + segment;
    if (missing > 0) { cur = next; missing += 1; continue; }
    const resolved = real(next);
    if (resolved !== null) { cur = resolved; continue; }
    let link: string | null = null;
    try {
      link = fs.readlinkSync(next);
    } catch { /* not a link: a missing segment, kept as written */ }
    if (link === null) { cur = next; missing = 1; } else cur = follow(link, cur, hops + 1);
  }
  return cur;
}

function within(p: string, root: string): boolean {
  const fold = (s: string): string => (WIN ? s.toLowerCase() : s);
  return tryWithinRootLexical(fold(p), fold(root)) !== null;
}

// ─── Judging: what a command does with the paths it names ───────────────────────────────────────

/** Launchers run the command after their options; each names its options that take a separate operand. */
const LAUNCHERS = new Map<string, { short: string; long: string[] }>([
  ['env', { short: 'uCSaP', long: ['unset', 'chdir', 'split-string', 'argv0'] }],
  ['timeout', { short: 'sk', long: ['signal', 'kill-after'] }],
  ['stdbuf', { short: 'ioe', long: ['input', 'output', 'error'] }],
  ['nice', { short: 'n', long: ['adjustment'] }],
  ['ionice', { short: 'cnpPu', long: ['class', 'classdata', 'pid', 'pgid', 'uid'] }],
  ['nohup', { short: '', long: [] }],
  ['setsid', { short: '', long: [] }],
]);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const PROGRAMS_RE = /^(python[\d.]*|node|perl|ruby)$/;
const PACKAGE_MANAGERS = new Set(['npm', 'npx', 'pnpm', 'yarn']);
const ASSIGNMENT_RE = /^[A-Za-z_]\w*\+?=/;

/** Read `words` from `from` as getopt options: each option with its operand, and where they end. GNU takes a shortened long name (`--chd`). */
function options(words: string[], from: number, short: string, long: string[]): { seen: [string, string | null][]; next: number } {
  const seen: [string, string | null][] = [];
  let i = from;
  for (; i < words.length; i++) {
    const word = words[i];
    if (word === '--') { i += 1; break; }
    if (!word.startsWith('-') || word === '-') break;
    if (word.startsWith('--')) {
      const eq = word.indexOf('=');
      const given = eq === -1 ? word.slice(2) : word.slice(2, eq);
      const name = long.includes(given) ? given : long.find((l) => l.startsWith(given)) ?? given;
      seen.push([name, eq !== -1 ? word.slice(eq + 1) : long.includes(name) ? words[++i] ?? null : null]);
      continue;
    }
    for (let k = 1; k < word.length; k++) {
      if (!short.includes(word[k])) { seen.push([word[k], null]); continue; }
      seen.push([word[k], word.slice(k + 1) || (words[++i] ?? null)]);
      break;
    }
  }
  return { seen, next: i };
}

/** Every value given to one of `flags`, as `--flag dir`, `--flag=dir`, or `-C dir` and the joined forms `joinedShort` matches, up to a `--`. */
function flagValues(words: string[], flags: string[], joinedShort: RegExp): string[] {
  const out: string[] = [];
  for (let i = 1; i < words.length && words[i] !== '--'; i++) {
    for (const flag of flags) {
      const long = flag.startsWith('--');
      const joined = long ? words[i].startsWith(`${flag}=`) : joinedShort.test(words[i]);
      if (words[i] !== flag && !joined) continue;
      const value = words[i] === flag ? '' : words[i].slice(long ? flag.length + 1 : words[i].indexOf('C') + 1);
      if (value !== '') out.push(value);
      else if (i + 1 < words.length) out.push(words[++i]);
      break;
    }
  }
  return out;
}

/** A tool named by a bare word or an absolute path. */
function toolName(word: string): string {
  const p = native(word);
  return path.isAbsolute(p) ? path.basename(p).replace(/\.exe$/i, '') : word;
}

interface ShellState {
  /** The directory as the shell spells it (`$PWD`): `cd link` keeps the link, so a later `cd ..` leaves the link, not what it points to. */
  cwd: string;
  previous: string | null;
  stack: string[];
}

/** What a command prints, when its text says so: `cat` of a heredoc, `echo` and `printf` of their words. */
function printed(command: Command | undefined): string[] {
  if (command === undefined || command.kind !== 'simple' || command.data) return [];
  const [name, ...rest] = command.words;
  if (name === 'cat') return command.input;
  if (name !== 'echo' && name !== 'printf') return [];
  // `printf` ends its options at a `--`; `echo` has none, and prints it.
  const from = name === 'printf' ? Number(rest[0] === '--') : rest.findIndex((w) => !/^-[neE]+$/.test(w));
  if (from === -1 || from >= rest.length) return [];
  const words = rest.slice(from);
  const texts: string[] = [];
  if (name === 'printf') texts.push(formatted(words[0], words.slice(1)));
  else {
    // `bash` decodes the escapes with `-e` alone, `zsh` without `-E`, and `dash`, a common `sh`, always and fewer of them. Each text is judged.
    const flag = /[eE](?=[^eE]*$)/.exec(rest.slice(0, from).join(''))?.[0];
    const line = words.join(' ');
    if (flag !== 'e') texts.push(line);
    if (flag !== 'E') texts.push(unescaped(untilStop(line), 'echo'));
    texts.push(unescaped(untilStop(line), 'sh'));
  }
  // A shell drops the NULs in what it reads.
  return [...new Set(texts.map((t) => t.replaceAll('\0', '')))];
}

/** `printf`: the format, used again until its operands run out. */
function formatted(format: string, operands: string[]): string {
  const pieces = format.split(/(%%|%[-+ #0-9.*]*[hjlLtz]*[A-Za-z])/).map((piece, i) => (i % 2 === 0 ? unescaped(piece, 'format') : piece));
  let out = '';
  let at = 0;
  do {
    const before = at;
    for (const [i, piece] of pieces.entries()) {
      if (i % 2 === 0) out += piece;
      else if (piece === '%%') out += '%';
      else {
        at += piece.split('*').length - 1; // each `*` takes its width from an operand
        const operand = operands[at++] ?? '';
        if (!piece.endsWith('b')) out += operand;
        else {
          const shown = untilStop(operand);
          out += unescaped(shown, 'operand');
          if (shown !== operand) return out;
        }
      }
    }
    if (at === before) break;
    if (out.length > READ_MAX_CHARS) unreadable(`printf writes over ${READ_MAX_CHARS} characters`);
  } while (at < operands.length);
  return out;
}

class CommandScan {
  private readonly budget: Budget = { left: READ_MAX_CHARS };

  constructor(private readonly roots: CommandRoots) {}

  text(text: string, state: ShellState, nesting: number): void {
    this.list(new ShellReader(text, nesting, this.budget).list(null), state, nesting);
  }

  private list(list: List, state: ShellState, nesting: number): void {
    if (nesting > MAX_NESTING) unreadable(`nested more than ${MAX_NESTING} deep`);
    for (const { pipelines, background } of list) {
      const outer = background ? this.subshell(state) : state;
      for (const pipeline of pipelines) {
        // Each side of a pipe runs in its own subshell, so a `cd` in it moves nothing after it.
        pipeline.forEach((command, i) => {
          this.command(command, pipeline.length > 1 ? this.subshell(outer) : outer, nesting, printed(pipeline[i - 1]));
        });
      }
    }
  }

  private subshell(state: ShellState): ShellState {
    return { ...state, stack: [...state.stack] };
  }

  /** `piped`: what the command before it in the pipeline prints, when known. */
  private command(command: Command, state: ShellState, nesting: number, piped: string[] = []): void {
    spend(this.budget, 0);
    if (command.kind === 'group') {
      for (const part of command.parts) this.command(part, state, nesting);
      this.list(command.list, command.subshell ? this.subshell(state) : state, nesting + 1);
      return;
    }
    for (const sub of command.subs) this.list(sub, this.subshell(state), nesting + 1);
    if (!command.data) {
      const at = command.words.findIndex((w) => !ASSIGNMENT_RE.test(w));
      if (at !== -1) this.run(command.words.slice(at), command.input.length > 0 ? command.input : piped, command.subs, state, nesting);
    }
    for (const word of [...command.words, ...command.targets]) this.names(word);
    for (const body of command.input) this.literals(body);
  }

  private run(argv: string[], input: string[], subs: List[], shell: ShellState, nesting: number): void {
    let words = argv;
    let state = shell;
    let builtins = true;
    for (;;) {
      if (words.length === 0) return;
      const name = toolName(words[0]);
      const launcher = LAUNCHERS.get(name);
      let next: number;
      if (builtins && words[0] === 'builtin') {
        next = words[1] === '--' ? 2 : 1;
      } else if (builtins && words[0] === 'command') {
        const parsed = options(words, 1, '', []);
        // `command -v name` looks a name up and runs nothing.
        if (parsed.seen.some(([o]) => o === 'v' || o === 'V')) return;
        next = parsed.next;
      } else if (builtins && words[0] === 'exec') {
        next = options(words, 1, 'a', []).next;
        builtins = false;
      } else if (launcher !== undefined) {
        let parsed = options(words, 1, launcher.short, launcher.long);
        const seen = parsed.seen;
        // A lone `-` is `env -i`; BSD's `env` reads more options after it.
        while (name === 'env' && words[parsed.next] === '-') {
          parsed = options(words, parsed.next + 1, launcher.short, launcher.long);
          seen.push(...parsed.seen);
        }
        next = parsed.next;
        if (builtins) state = this.subshell(state);
        builtins = false;
        if (name === 'timeout') next += 1; // the duration
        if (name === 'env') {
          for (const [option, value] of seen) {
            if ((option === 'C' || option === 'chdir') && value !== null) state.cwd = this.relocate(value, state.cwd);
          }
          // Any word with a `=` is a variable to `env`, whatever its name: `env a.b=1 cmd`.
          while (next < words.length && words[next].includes('=')) next += 1;
        }
      } else break;
      words = words.slice(next);
    }
    const name = toolName(words[0]);
    if (builtins && /^(cd|pushd|popd)$/.test(words[0])) this.moveShell(words, state);
    else if (words[0] === 'eval') {
      for (const text of this.payloads(words.slice(words[1] === '--' ? 2 : 1).join(' '), subs)) this.text(text, state, nesting + 1);
    } else if (SHELLS.has(name)) {
      const payload = this.shellPayload(words);
      for (const text of payload === null ? input : this.payloads(payload, subs)) this.text(text, this.subshell(state), nesting + 1);
    } else if (PROGRAMS_RE.test(name)) {
      // The source stands behind `-c`, `-e`, `-pe`, `--eval=` …, joined or not: every word is searched.
      for (const word of words) this.literals(word);
    } else if (PACKAGE_MANAGERS.has(name)) {
      for (const dir of flagValues(words, ['--prefix', '--cwd', '--dir', '-C'], /^-C/)) this.relocate(dir, state.cwd);
    } else if (name === 'make' || name === 'git') {
      // git's own `-C` stands before the subcommand (`git commit -C <commit>` names no directory).
      const dirs = name === 'make'
        ? flagValues(words, ['--directory', '-C'], /^-[A-Za-z]*C/)
        : options(words, 1, 'Cc', ['git-dir', 'work-tree', 'namespace', 'config-env']).seen
          .filter(([o, v]) => o === 'C' && v !== null).map(([, v]) => v as string);
      let cwd = state.cwd;
      for (const dir of dirs) cwd = this.relocate(dir, cwd);
    }
  }

  /** `cd`, `pushd` and `popd`, which move the shell the rest of the command runs in. */
  private moveShell(words: string[], state: ShellState): void {
    let at = 1;
    let physical = false;
    while (at < words.length && /^-[LPe@n]+$/.test(words[at])) {
      physical = words[at].includes('P') || (physical && !words[at].includes('L'));
      at += 1;
    }
    if (words[at] === '--') at += 1;
    const target = words[at];
    const from = state.cwd;
    if (words[0] === 'popd' || (words[0] === 'pushd' && target === undefined)) {
      const top = state.stack.pop();
      if (top === undefined) return;
      if (words[0] === 'pushd') state.stack.push(from);
      state.cwd = top;
    } else if (words[0] === 'cd' && target === '-') {
      state.cwd = state.previous ?? from;
    } else {
      // A bare `cd` goes home, as `cd ~` does: an expansion, not judged.
      state.cwd = physical ? this.relocate(target ?? '~', from) : this.changeDirectory(target ?? '~', from);
      if (words[0] === 'pushd') state.stack.push(from);
    }
    state.previous = from;
  }

  /** A payload; when it is one substitution, what that prints, if known: `bash -c "$(cat <<'EOF' …)"`. */
  private payloads(payload: string, subs: List[]): string[] {
    if (payload !== '$(…)') return [payload];
    const known = subs.map((sub) => (sub.length === 1 && sub[0].pipelines.length === 1 && sub[0].pipelines[0].length === 1 ? printed(sub[0].pipelines[0][0]) : []));
    return known.flat();
  }

  /** The command string of `sh -c`; null when the shell reads its commands from its input; '' for a script file. */
  private shellPayload(words: string[]): string | null {
    let i = 1;
    let command = false;
    let stdin = false;
    for (; i < words.length; i++) {
      const word = words[i];
      if (word === '--' || word === '-') { i += 1; break; }
      if (/^--(rcfile|init-file)$/.test(word)) i += 1;
      else if (/^[-+][A-Za-z]/.test(word)) {
        command = command || (word[0] === '-' && word.includes('c'));
        stdin = stdin || (word[0] === '-' && word.includes('s'));
        if (/[oO]/.test(word)) i += 1; // `-o pipefail`, `-O extglob`
      } else if (!word.startsWith('--')) break;
    }
    if (command) return words[i] ?? '';
    return stdin || i >= words.length ? null : '';
  }

  /** `cd` without `-P` folds `..` in the path as spelled, then follows its links. */
  private changeDirectory(target: string, from: string): string {
    const wanted = native(target);
    if (this.elsewhere(wanted)) this.inWorktree(wanted, target);
    const spelled = path.normalize(path.isAbsolute(wanted) ? wanted : from + path.sep + wanted);
    const landing = real(spelled);
    if (landing === null) {
      // Where the folded path does not exist, bash goes to the path as written, if that one does.
      const written = this.relocate(target, from);
      if (real(written) !== null) return written;
    }
    this.inWorktree(landing ?? follow(spelled, ''), target);
    return spelled;
  }

  /** A directory a tool, or `cd -P`, moves to: each link is followed before the `..` after it. */
  private relocate(target: string, from: string): string {
    const wanted = native(target);
    if (this.elsewhere(wanted)) this.inWorktree(wanted, target);
    const landing = follow(wanted, real(from) ?? follow(from, ''));
    this.inWorktree(landing, target);
    return landing;
  }

  /**
   * Whether `p` names a Windows network share (`//host/share`, which is also what a URL leaves behind its `:`) that holds neither checkout.
   * It is not looked up, because that would contact the host.
   */
  private elsewhere(p: string): boolean {
    if (!WIN || !/^[\\/]{2}(?![.?][\\/])/.test(p)) return false;
    const share = (s: string): string => path.parse(path.normalize(s)).root.toLowerCase();
    return share(p) !== share(this.roots.main) && share(p) !== share(this.roots.worktree);
  }

  private inWorktree(landing: string, target: string): void {
    if (within(landing, this.roots.worktree)) return;
    throw new Refused(`relocates to ${target} -> ${landing}, outside the worktree (${this.roots.worktree})`);
  }

  /** A word that is, or whose value after `=`, `:` or a short option is, a path inside the main checkout. */
  private names(word: string): void {
    const value = /^(?:[A-Za-z_]\w*\+?|--?[\w-]+)=([\s\S]*)$/.exec(word)?.[1] ?? /^-[A-Za-z]([\s\S]+)$/.exec(word)?.[1];
    const text = value ?? word;
    const entries = text.split(PATH_LIST_RE);
    if (WIN) entries.push(...entries.flatMap((entry) => entry.split(AFTER_ONE_LETTER_RE).slice(1)));
    for (const candidate of [text, ...entries]) this.refuseMain(candidate);
  }

  private refuseMain(candidate: string): void {
    const p = native(candidate);
    if (!path.isAbsolute(p) || p.includes('\0') || this.elsewhere(p)) return;
    const landing = follow(p, '');
    if (!within(landing, this.roots.worktree) && within(landing, this.roots.main)) {
      throw new Refused(`names ${candidate} (-> ${landing}) inside the main checkout, outside the worktree (${this.roots.worktree})`);
    }
  }

  /** The absolute paths written in text that is not shell: a program's source, a heredoc body. */
  private literals(text: string): void {
    for (const m of text.matchAll(/"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`/g)) this.refuseMain(m[1] ?? m[2] ?? m[3]);
    for (const word of text.split(/[\s"'`(){}[\],;|&<>=]+/)) this.refuseMain(word);
  }
}

/** Why `command` must not run from the worktree root, or null when nothing in it leaves the worktree. */
export function scanCommand(command: string, roots: CommandRoots): string | null {
  try {
    new CommandScan(roots).text(command, { cwd: roots.worktree, previous: null, stack: [] }, 0);
    return null;
  } catch (err) {
    if (err instanceof Refused) return err.message;
    return `cannot be checked: ${(err as Error).message}`;
  }
}

// ─── The verb ───────────────────────────────────────────────────────────────────────────────────

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };

/** The command as the executor reads it: `&amp;&amp;` is `&&` (#4730), `&#39;` is `'`, and a code fence around it is markup. */
function commandText(raw: string): string {
  const text = raw.replace(/&(?:(lt|gt|quot|apos|amp)|#(\d{1,7})|#[xX]([0-9A-Fa-f]{1,6}));/g, (entity: string, name?: string, dec?: string, hex?: string) => {
    if (name !== undefined) return ENTITIES[name];
    const code = dec !== undefined ? parseInt(dec, 10) : parseInt(hex ?? '', 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
  const lines = text.trim().split('\n');
  const fence = /^(`{3,}|~{3,})[^`]*$/.exec(lines[0])?.[1];
  return fence !== undefined && lines.length > 1 && lines[lines.length - 1].trim() === fence ? lines.slice(1, -1).join('\n') : text;
}

export interface AutomatedCommandResult {
  task: string;
  command: string;
  ok: boolean;
  detail: string;
}

export interface AutomatedResult {
  ok: boolean;
  plan_file: string;
  worktree_root: string;
  main_checkout: string;
  commands: AutomatedCommandResult[];
}

function readPlan(file: string): string {
  const text = capabilityLedger.readSmallRegularFile(file, PLAN_MAX_BYTES);
  if (text === null) throw new Error('it does not exist (ENOENT)');
  if (text.includes('\0')) throw new Error('it is not UTF-8 text');
  return text;
}

/**
 * Whether the plan holds an `<automated>` tag the extractor returned no command for: a closed block
 * it did not reach, or an opening tag with no closing one (or in capitals). An opening tag counts
 * only where nothing but tags and a list marker stands before it on its line, so prose that mentions
 * the tag does not halt a plan.
 */
function hasUnreadCommand(plan: string, found: number): boolean {
  if (extractTaggedBlocks(plan, 'automated', true).filter((body) => body.trim() !== '').length > found) return true;
  return stripTaggedBlocks(plan, 'automated', true, true).split('\n').some((line) => {
    const at = line.search(/<automated[\s>]/i);
    if (at === -1) return false;
    const before = line.slice(0, at).replace(/<\w[^<>]{0,1000}>[^<>`]{0,1000}<\/\w{1,100}>|<[^<>`]{0,1000}>/g, '');
    return /^\s*(?:[-*+]|\d{1,9}[.)])?\s*$/.test(before);
  });
}

/**
 * CLI: `gsd-tools query executor.automated --plan-file <PLAN.md>`. Prints every `<automated>`
 * command of the plan with its verdict as JSON; exits 42 when one is refused, or when the plan or
 * the worktree cannot be read.
 */
export function cmdExecutorAutomated(
  invokedFrom: string,
  planFile: string,
  raw: boolean,
  deps?: ExecutorGuardDeps,
): AutomatedResult {
  const writeDiagnostic = deps?.writeDiagnostic ?? ((s: string) => process.stderr.write(s));
  const result: AutomatedResult = {
    ok: true, plan_file: path.resolve(invokedFrom, planFile), worktree_root: '', main_checkout: '', commands: [],
  };
  const refuse = (line: string): void => {
    result.ok = false;
    writeDiagnostic(`FATAL: ${line}\n`);
  };
  try {
    const facts = readWorktree(deps, invokedFrom);
    const worktree = facts.root === null ? null : real(facts.root);
    let plan: string | null = null;
    try {
      plan = readPlan(result.plan_file);
    } catch (err) {
      refuse(`executor.automated: cannot read the plan ${result.plan_file}: ${(err as Error).message}`);
    }
    if (worktree === null) {
      refuse(`executor.automated: the worktree of ${invokedFrom} could not be read${facts.stops.toplevel ? `: ${facts.stops.toplevel}` : ''}`);
    } else if (facts.commonDir === null) {
      refuse(`executor.automated: the git layout of ${worktree} could not be read${facts.stops.layout ? `: ${facts.stops.layout}` : ''}`);
    } else if (plan !== null) {
      const roots = { worktree, main: path.dirname(real(facts.commonDir) ?? facts.commonDir) };
      result.worktree_root = roots.worktree;
      result.main_checkout = roots.main;
      const found = grounding.extractAutomatedCommands(plan);
      if (found.length > grounding.MAX_BLOCK_WALK) refuse(`executor.automated: the plan holds more than ${grounding.MAX_BLOCK_WALK} <automated> commands`);
      if (hasUnreadCommand(plan, found.length)) refuse('executor.automated: the plan holds an <automated> tag whose command cannot be read: it has no closing tag, is not in lower case, or stands in a <task> that cannot be read');
      for (const { task, command } of found) {
        // `MISSING …` on one line is the planner's note that no test exists yet: prose, never run.
        const note = grounding.MISSING_SENTINEL_RE.test(command) && !command.includes('\n');
        const reason = note ? null : scanCommand(commandText(command), roots);
        result.commands.push({ task, command, ok: reason === null, detail: reason ?? (note ? 'a MISSING note, not a command' : 'stays inside the worktree') });
        if (reason !== null) refuse(`<automated> command ${reason}. Task: ${task || '(none)'}. Command: ${JSON.stringify(command)}`);
      }
    }
  } catch (err) {
    refuse(`executor.automated: the check could not run: ${(err as Error).message}`);
  }
  if (result.ok) {
    output(result, raw, 'true');
    return result;
  }
  writeDiagnostic(result.commands.some((c) => !c.ok)
    ? 'Refusing to continue: run no <automated> command of this plan, do not rewrite one in place (#3050), halt and report the plan defect (#4767).\n'
    : 'Refusing to continue: the check did not cover the plan, so run no <automated> command of it, halt and report the lines above (#4767).\n');
  try {
    output(result, raw, 'false');
  } catch { /* the verdict below stands even when the JSON cannot be written */ }
  throw new ExitError(GUARD_EXIT_CODE);
}
