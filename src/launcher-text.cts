/**
 * How an installed text names the launchers (#7875, ADR-7874 D7 point 2). Claude Code gets
 * `gsd_run` and `gsd_exec` from its PATH hook. Every other runtime has no such hook, so its
 * installed texts name each launcher by the full path. Pure: it reads and writes no file.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7875: runtime-name-policy is a CommonJS export, read as other modules read it
import runtimeNamePolicy = require('./runtime-name-policy.cjs');

import { locateFrontmatterFence } from './frontmatter-fence.cjs';

const { getDirName, hostBehaviorsFor } = runtimeNamePolicy;

export interface LauncherTarget {
  runtime: string;
  /** The install root as the emit paths substitute it: `$HOME/…/`, absolute, or project-relative. */
  pathPrefix: string;
  /** Set for an install that names project-relative paths although `pathPrefix` does not. */
  projectDir?: string | null;
}

/** The `gsd-core/bin` folder of an install, escaped for a double-quoted shell word. */
export interface LauncherReference { bin: string }

const GIT_ROOT = '$(git rev-parse --show-toplevel 2>/dev/null || pwd)';

const escapeForDoubleQuotes = (text: string): string => text.replace(/[\\$`"]/g, '\\$&');

/** `null` for Claude Code: its texts keep the plain names. */
export function launcherReference(target: LauncherTarget): LauncherReference | null {
  if (target.runtime === 'claude') return null;
  let prefix = target.projectDir || target.pathPrefix;
  // A backslash separates folders in a Windows path only; in a POSIX folder name it is a character.
  if (/^(?:[A-Za-z]:|\\\\|~\\)/.test(prefix)) prefix = prefix.replace(/\\/g, '/');
  prefix = prefix.replace(/\/+$/, '');
  if (prefix.startsWith('~/')) prefix = `$HOME/${prefix.slice(2)}`;
  const home = prefix === '$HOME' || prefix.startsWith('$HOME/');
  const absolute = prefix.startsWith('/') || /^[A-Za-z]:\//.test(prefix);
  let base: string;
  if (home) base = `$HOME${escapeForDoubleQuotes(prefix.slice('$HOME'.length))}`;
  else if (absolute) base = escapeForDoubleQuotes(prefix);
  else {
    const relative = prefix.replace(/^(?:\.(?:\/|$))+/, '');
    base = relative ? `${GIT_ROOT}/${escapeForDoubleQuotes(relative)}` : GIT_ROOT;
  }
  return { bin: `${base}/gsd-core/bin` };
}

/**
 * The step of each emit path, after its own rewrites, so that no path rule sees the inserted
 * path. A local install of a runtime that declares `noPathRewrite` names project-relative paths,
 * whatever prefix the installer computed, so its launcher is found through git too.
 */
export function nameInstalledLaunchers(content: string, runtime: string, pathPrefix: string, isGlobal = true): string {
  const projectDir = !isGlobal && hostBehaviorsFor(runtime).noPathRewrite === true ? getDirName(runtime) : null;
  return nameLaunchers(content, launcherReference({ runtime, pathPrefix, projectDir }));
}

/** How the text around a name quotes it. */
type Quoting = 'none' | 'double' | 'single' | 'metadata';

const NAME_AT = /gsd_(?:run|exec)/y;

/** The name that stands at `at`, or null: a longer word, a path and a permission rule are not calls. */
function nameAt(text: string, at: number): string | null {
  NAME_AT.lastIndex = at;
  const match = NAME_AT.exec(text);
  if (!match) return null;
  const before = text.charAt(at - 1);
  if (/[A-Za-z0-9_\-./\\]/.test(before) || text.slice(at - 5, at) === 'Bash(') return null;
  const after = text.slice(at + match[0].length, at + match[0].length + 2);
  if (/^(?:[A-Za-z0-9_\-/=]|\.[A-Za-z0-9]|\(\))/.test(after)) return null;
  return match[0];
}

function written(name: string, reference: LauncherReference, quoting: Quoting): string {
  const launcher = `${reference.bin}/${name}`;
  if (quoting === 'double' || quoting === 'metadata') return launcher;
  if (quoting === 'single') return `"${launcher}"`.replace(/'/g, "'\\''");
  return `"${launcher}"`;
}

/** Every name in `text`, written for one quoting. */
function nameAll(text: string, reference: LauncherReference, quoting: Quoting): string {
  let out = '';
  let copied = 0;
  for (let at = text.indexOf('gsd_'); at !== -1; at = text.indexOf('gsd_', at + 4)) {
    const name = nameAt(text, at);
    if (name === null) continue;
    out += text.slice(copied, at) + written(name, reference, quoting);
    copied = at + name.length;
  }
  return out + text.slice(copied);
}

/**
 * Shell code, read far enough to know the quoting at each name: comments, both quote kinds,
 * `$( )`, backticks and here-documents. A quote with no partner is an ordinary character.
 */
function nameInShell(code: string, reference: LauncherReference): string {
  const open: Array<{ kind: 'code' | 'double'; close: string; depth: number }> = [{ kind: 'code', close: '', depth: 0 }];
  const heredocs: string[] = [];
  let out = '';
  let at = 0;
  const take = (length: number): void => { out += code.slice(at, at + length); at += length; };
  while (at < code.length) {
    const top = open[open.length - 1];
    const char = code[at];
    const name = char === 'g' ? nameAt(code, at) : null;
    if (name !== null) {
      out += written(name, reference, top.kind === 'double' ? 'double' : 'none');
      at += name.length;
    } else if (char === '\\') {
      // `\gsd_run` is not a call, and an escaped quote opens nothing.
      take(2);
    } else if (code.startsWith('$(', at)) {
      open.push({ kind: 'code', close: ')', depth: 0 });
      take(2);
    } else if (char === '`') {
      if (top.close === '`') open.pop();
      else open.push({ kind: 'code', close: '`', depth: 0 });
      take(1);
    } else if (top.kind === 'double') {
      if (char === '"') open.pop();
      take(1);
    } else if (char === '#' && (at === 0 || /[\s;&|(]/.test(code[at - 1]))) {
      const end = code.indexOf('\n', at);
      const stop = end === -1 ? code.length : end;
      out += nameAll(code.slice(at, stop), reference, 'none');
      at = stop;
    } else if (char === "'" && code.indexOf("'", at + 1) !== -1) {
      const end = code.indexOf("'", at + 1);
      out += `'${nameAll(code.slice(at + 1, end), reference, 'single')}'`;
      at = end + 1;
    } else if (char === '"') {
      if (code.indexOf('"', at + 1) !== -1) open.push({ kind: 'double', close: '"', depth: 0 });
      take(1);
    } else if (char === '(') {
      top.depth += 1;
      take(1);
    } else if (char === ')') {
      if (top.depth > 0) top.depth -= 1;
      else if (top.close === ')') open.pop();
      take(1);
    } else if (code.startsWith('<<', at)) {
      const heredoc = /^<<(?!<)-?[ \t]*\\?(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(code.slice(at, at + 200));
      if (heredoc) heredocs.push(heredoc[2]);
      take(heredoc ? heredoc[0].length : code.startsWith('<<<', at) ? 3 : 2);
    } else if (char === '\n' && heredocs.length > 0) {
      take(1);
      for (const delimiter of heredocs.splice(0)) {
        let end = at;
        while (end < code.length) {
          const next = code.indexOf('\n', end);
          const stop = next === -1 ? code.length : next + 1;
          const line = code.slice(end, stop).trim();
          end = stop;
          if (line === delimiter) break;
        }
        out += nameAll(code.slice(at, end), reference, 'none');
        at = end;
      }
    } else {
      take(1);
    }
  }
  return out;
}

/** One line of prose: an inline code span is read as shell, the rest is plain text. */
function nameInProse(line: string, reference: LauncherReference): string {
  const parts = line.split(/(`+)/);
  let out = '';
  for (let i = 0; i < parts.length; i += 1) {
    if (i % 2 === 0) { out += nameAll(parts[i], reference, 'none'); continue; }
    let close = i + 2;
    while (close < parts.length && parts[close] !== parts[i]) close += 2;
    if (close >= parts.length) { out += parts[i]; continue; }
    const code = nameInShell(parts.slice(i + 1, close).join(''), reference);
    // A folder name can hold a backtick. The span then needs a longer delimiter, or Markdown ends
    // it inside the path.
    let delimiter = parts[i];
    while (code.split(/(`+)/).includes(delimiter)) delimiter += '`';
    out += delimiter + code + delimiter;
    i = close;
  }
  return out;
}

const FENCE = /^[ \t>]*(`{3,}|~{3,})[ \t]*([A-Za-z0-9_-]*)/;
const SHELL_LANGUAGES = new Set(['bash', 'sh', 'shell', 'zsh']);

/**
 * `content` with each `gsd_run` and `gsd_exec` written as the launcher of `reference`. With no
 * reference the text is unchanged, and a second pass changes nothing.
 */
export function nameLaunchers(content: string, reference: LauncherReference | null): string {
  if (reference === null || !content.includes('gsd_')) return content;
  const lines = content.split(/(?<=\n)/);
  let out = '';
  let at = 0;
  const frontmatter = locateFrontmatterFence(content);
  if (frontmatter?.closed) {
    // Frontmatter is data: a quote added here can break its YAML.
    at = content.slice(0, frontmatter.closingFenceEnd).split('\n').length;
    out += nameAll(lines.slice(0, at).join(''), reference, 'metadata');
  }
  while (at < lines.length) {
    const fence = FENCE.exec(lines[at]);
    if (!fence || (fence[1][0] === '`' && lines[at].slice(lines[at].indexOf(fence[1]) + fence[1].length).includes('`'))) {
      out += nameInProse(lines[at], reference);
      at += 1;
      continue;
    }
    let end = at + 1;
    while (end < lines.length) {
      const closing = lines[end].replace(/^[ \t>]*/, '').trimEnd();
      if (closing.length >= fence[1].length && closing === fence[1][0].repeat(closing.length)) break;
      end += 1;
    }
    const body = lines.slice(at + 1, end).join('');
    out += nameAll(lines[at], reference, 'none')
      + (SHELL_LANGUAGES.has(fence[2].toLowerCase()) ? nameInShell(body, reference) : nameAll(body, reference, 'none'))
      + (lines[end] ?? '');
    at = end + 1;
  }
  return out;
}
