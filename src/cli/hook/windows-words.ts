/**
 * A cmd.exe and PowerShell word reader for the safety hook on native Windows. A Windows host runs a command line in a shell
 * that rh does not choose (cmd, Windows PowerShell, pwsh or Git Bash), so the hook reads the line with this reader as well as
 * with the POSIX reader and judges the union. Like the POSIX reader it is not an interpreter: it removes quotes, marks words
 * that change at run time, reads redirects and splits the line into simple commands.
 *
 * - A backslash is a path separator, never an escape; each word comes back with `/` separators, which Windows accepts.
 * - `^` (cmd, outside quotes) and the backtick (PowerShell) escape the next character.
 * - `'...'` is a PowerShell literal string (`''` is one quote); `"..."` keeps its text, and `$` or `%` inside it changes at run time.
 * - `*` and `?` are wildcards also inside quotes, because cmd and PowerShell `-Path` expand them in the program, not in the shell.
 * - `&&`, `||`, `&`, `|`, `;`, a newline and grouping characters end a simple command; an unquoted `,` ends a word.
 */
import { isAbsolute, resolve } from 'path';
import { statSync } from 'fs';
import { escapePattern, type Command, type Redirect, type SimpleCommand, type Word } from './shell-words';

const SEPARATORS = new Set(['&', '|', ';', '\n', '\r', '(', ')', '{', '}']);
const CHANGE_DIRECTORY = new Set(['cd', 'chdir', 'set-location', 'sl', 'pushd']);

/** The program name of a word: its last path segment, lower case, without `.exe` or `.com`. */
export function windowsProgram(word: Word): string {
  return (word.value.split('/').at(-1) ?? '').toLowerCase().replace(/\.(?:exe|com)$/, '');
}

/** A Windows word for a value with `/` separators: every character is literal except the `*` and `?` wildcards. */
export function windowsWord(value: string, expand: boolean, quoted: boolean): Word {
  return {
    kind: 'word', value, pattern: escapePattern(value).replace(/\\([*?])/g, '$1'), expand, glob: /[*?]/.test(value), quoted, assign: false,
  };
}

interface Statement { words: Word[]; redirects: Redirect[]; after: string }

function lexStatements(text: string): Statement[] {
  const statements: Statement[] = [];
  let words: Word[] = [], redirects: Redirect[] = [];
  let word: Word | null = null;
  /** The operator of a redirect whose target word comes next. */
  let pendingOp: string | null = null;
  const current = (): Word => word ??= { kind: 'word', value: '', pattern: '', expand: false, glob: false, quoted: false, assign: false };
  const flush = () => {
    if (!word) return;
    const done = windowsWord(word.value.replaceAll('\\', '/'), word.expand, word.quoted);
    if (pendingOp === null) words.push(done); else { redirects.push({ op: pendingOp, target: done }); pendingOp = null; }
    word = null;
  };
  const end = (separator: string) => {
    flush();
    if (pendingOp !== null) { redirects.push({ op: pendingOp, target: null }); pendingOp = null; }
    if (words.length || redirects.length) statements.push({ words, redirects, after: separator });
    words = []; redirects = [];
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '`' || ch === '^') {
      // A trailing escape continues the line.
      if (i + 1 < text.length && text[i + 1] !== '\n' && text[i + 1] !== '\r') { const w = current(); w.value += text[++i]; w.quoted = true; }
      continue;
    }
    if (ch === "'") {
      const w = current();
      w.quoted = true;
      for (i++; i < text.length; i++) {
        if (text[i] === "'" && text[i + 1] === "'") { w.value += "'"; i++; continue; }
        if (text[i] === "'") break;
        w.value += text[i];
      }
      continue;
    }
    if (ch === '"') {
      const w = current();
      w.quoted = true;
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === '`' && i + 1 < text.length) { w.value += text[++i]; continue; }
        if (text[i] === '$' || text[i] === '%') w.expand = true;
        w.value += text[i];
      }
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === ',') { flush(); continue; }
    if (ch === '>' || ch === '<') {
      // A lone `1`, `2` or `*` right before the operator is its stream number.
      const before = word as Word | null;
      const stream = before && !before.quoted && /^[\d*]$/.test(before.value) ? before.value : '';
      if (stream) word = null; else flush();
      let op = ch;
      if (ch === '>' && text[i + 1] === '>') { op = '>>'; i++; }
      // Stream duplication such as 2>&1 has no file.
      if (text[i + 1] === '&' && /\d/.test(text[i + 2] ?? '')) { i += 2; continue; }
      pendingOp = `${stream}${op}`;
      continue;
    }
    if (SEPARATORS.has(ch)) {
      const double = (ch === '&' || ch === '|') && text[i + 1] === ch;
      if (double) i++;
      end(double ? ch + ch : ch);
      continue;
    }
    if (ch === '$' || ch === '%') current().expand = true;
    current().value += ch;
  }
  end('end');
  return statements;
}

/** The existing directory that a literal change-directory command enters, or null. */
function changeDirectory(words: readonly Word[], dirs: readonly string[] | null): readonly string[] | null {
  const operands = words.slice(1).filter(word => !/^(?:\/d|-path|-literalpath)$/i.test(word.value));
  const operand = operands[0];
  if (operands.length !== 1 || operand!.expand || operand!.glob || !operand!.value || operand!.value.startsWith('~')) return null;
  const target = isAbsolute(operand!.value) ? resolve(operand!.value) : dirs?.[0] !== undefined ? resolve(dirs[0], operand!.value) : null;
  return target !== null && statSync(target, { throwIfNoEntry: false })?.isDirectory() ? [target] : null;
}

/**
 * Each simple command of a Windows command line with the directory it runs from. A change of directory moves the directory only
 * for the rest of its `&&` chain; after any other separator the directory is not certain.
 */
export function windowsSimpleCommands(text: string, cwd: string | null): SimpleCommand[] {
  const result: SimpleCommand[] = [];
  let dirs: readonly string[] | null = cwd === null ? null : [cwd];
  let chained = false;
  let before = '';
  for (const statement of lexStatements(text)) {
    if (chained && before !== '&&') { dirs = null; chained = false; }
    const command: Command = {
      kind: 'command', words: statement.words, redirects: statement.redirects, before, after: statement.after, last: true, size: 1,
    };
    result.push({ command, dirs });
    const program = statement.words[0];
    if (program && CHANGE_DIRECTORY.has(windowsProgram(program))) {
      dirs = statement.after === '&&' ? changeDirectory(statement.words, dirs) : null;
      chained = dirs !== null;
    }
    before = statement.after;
  }
  return result;
}
