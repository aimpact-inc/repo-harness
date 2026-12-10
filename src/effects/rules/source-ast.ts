/**
 * Zero-dependency JavaScript/TypeScript tokenizer and recursive-descent AST
 * parser used by the unified `CodeBoundaries` and `StateBoundaries` rules.
 */
import type { ImportReferenceKind } from '../../core/ci/code-boundaries';

const UNICODE_ID_START = /^[$_\p{ID_Start}]/u;
const UNICODE_ID_PART = /^[$\u200C\u200D\p{ID_Continue}]/u;
export const CONTROL_HEADER_KEYWORDS: ReadonlySet<string> = new Set(['if', 'while', 'for', 'with']);
export const VAR_HEADER_KEYWORDS: ReadonlySet<string> = new Set(['if', 'while', 'for', 'with', 'switch', 'catch']);
const SIMPLE_ESCAPES = new Map([['n', '\n'], ['r', '\r'], ['t', '\t'], ['b', '\b'], ['f', '\f'], ['v', '\v']]);
export const EXPR_PRECEDING_KEYWORDS: ReadonlySet<string> = new Set([
  'return', 'throw', 'case', 'in', 'instanceof', 'typeof', 'void', 'delete',
  'new', 'yield', 'await', 'of', 'else', 'do', 'export', 'default',
]);
export const CONTINUATION_OPS: ReadonlySet<string> = new Set([
  '=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '^=', '|=', '&&=', '||=', '??=',
  '||', '&&', '??', '|', '^', '&', '==', '!=', '===', '!==', '<', '>', '<=', '>=', '<<', '>>', '>>>',
  '+', '-', '*', '/', '%', '**', 'in', 'instanceof', '?',
]);
const MULTI_CHAR_PUNCTS = [
  '>>>=', '===', '!==', '<<=', '>>=', '&&=', '||=', '??=', '**=', '>>>', '...', '?.', '=>', '++', '--',
  '&&', '||', '??', '==', '!=', '<=', '>=', '<<', '>>', '**', '+=', '-=', '*=', '/=', '%=', '&=', '^=', '|=',
] as const;
const FAST_SINGLE_CHAR_PUNCTS = new Set(['(', ')', '{', '}', '[', ']', ';', ',', ':', '~', '@']);
const OBJ_EXPR_BRACE_KEYWORDS = new Set(['return', 'throw', 'case', 'in', 'instanceof', 'typeof', 'void', 'delete', 'new', 'yield', 'await', 'of']);

export type TokenKind =
  | 'ident'
  | 'string'
  | 'template'
  | 'template_head'
  | 'template_middle'
  | 'template_tail'
  | 'number'
  | 'regex'
  | 'jsx'
  | 'jsx_start'
  | 'jsx_expr_start'
  | 'jsx_expr_end'
  | 'jsx_end'
  | 'punct';

export interface Token {
  readonly kind: TokenKind;
  readonly value: string;
  readonly line: number;
  readonly column: number;
  readonly start: number;
  readonly end: number;
}

const isLineTerm = (ch: string): boolean => ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';
export const isMemberPunct = (tok: Token | undefined): boolean => tok?.kind === 'punct' && (tok.value === '.' || tok.value === '?.');

function isAsciiIdentStart(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || code === 95 || code === 36;
}

function isAsciiIdentPart(code: number): boolean {
  return isAsciiIdentStart(code) || (code >= 48 && code <= 57);
}

function readIdentAt(source: string, start: number): number {
  const len = source.length;
  if (start >= len) return start;
  const firstCode = source.charCodeAt(start);
  let i: number;
  if (firstCode < 128) {
    if (!isAsciiIdentStart(firstCode)) return start;
    i = start + 1;
  } else {
    const firstCp = source.codePointAt(start);
    if (firstCp === undefined) return start;
    const first = String.fromCodePoint(firstCp);
    if (!UNICODE_ID_START.test(first)) return start;
    i = start + first.length;
  }
  while (i < len) {
    const code = source.charCodeAt(i);
    if (code < 128) {
      if (!isAsciiIdentPart(code)) break;
      i += 1;
      continue;
    }
    const cp = source.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    if (!UNICODE_ID_PART.test(ch)) break;
    i += ch.length;
  }
  return i;
}

export function tokenizeJs(source: string, allowJsx: boolean, emitJsxMarkers = false): Token[] {
  const tokens: Token[] = [];
  const length = source.length;
  const parenControlStack: Array<'none' | 'ctrl' | 'for'> = [];
  const braceStack: Array<'obj' | 'expr_block' | 'stmt'> = [];
  const delimStack: Array<'(' | '[' | '{'> = [];
  const ternaryStack: number[] = [0];
  const pendingExprBrace: Array<{ readonly brace: number; readonly paren: number; readonly bracket: number }> = [];
  const braceExitStack: Array<{ depth: number; mode: 'template' | 'jsx_child' | 'jsx_attr'; savedJsxDepth: number }> = [];
  let index = 0;
  let line = 1;
  let lineStart = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let jsxTagDepth = 0;
  let lastParenWasControl = false;
  let lastBraceWasExpr = false;
  let lastColonWasExpr = false;
  let asyncColonExpr = false;

  const colOf = (offset: number): number => offset - lineStart + 1;
  const advanceLine = (): void => {
    line += 1;
    index += source[index] === '\r' && source[index + 1] === '\n' ? 2 : 1;
    lineStart = index;
  };
  const pushBraceExit = (mode: 'template' | 'jsx_child' | 'jsx_attr'): void => {
    braceExitStack.push({ depth: braceDepth, mode, savedJsxDepth: jsxTagDepth });
    braceStack.push('stmt');
    delimStack.push('{');
    ternaryStack.push(0);
    jsxTagDepth = 0;
  };
  const isForOfKw = (prevPrev: Token | undefined): boolean =>
    parenControlStack[parenControlStack.length - 1] === 'for'
    && prevPrev !== undefined
    && (prevPrev.kind === 'ident' || (prevPrev.kind === 'punct' && (prevPrev.value === ']' || prevPrev.value === '}' || prevPrev.value === ')')));

  if (source.startsWith('#!')) {
    while (index < length && !isLineTerm(source[index]!)) index += 1;
    if (index < length) advanceLine();
  }

  const isExprPred = (
    p: Token | undefined,
    pp: Token | undefined,
    curLine: number,
    colonExpr: boolean,
    allowExportDefault: boolean,
    allowArrow: boolean,
    commaInObj: boolean,
  ): boolean => {
    if (p === undefined) return false;
    if (p.kind === 'template_head' || p.kind === 'template_middle') return true;
    if (p.kind === 'ident') {
      if (isMemberPunct(pp) || (pp?.kind === 'punct' && pp.value === '#')) return false;
      if (OBJ_EXPR_BRACE_KEYWORDS.has(p.value)) return !((p.value === 'return' || p.value === 'yield') && p.line !== curLine) && (p.value !== 'of' || isForOfKw(pp));
      return allowExportDefault && p.value === 'default' && pp?.kind === 'ident' && pp.value === 'export';
    }
    return p.kind === 'punct' && (p.value === '(' || p.value === '[' || (p.value === ',' && !commaInObj) || p.value === '...' || (p.value === ':' && colonExpr) || p.value === '!' || p.value === '~' || (allowArrow && p.value === '=>') || CONTINUATION_OPS.has(p.value));
  };

  const canStartExprLiteral = (prevWasControl: boolean, prevBraceWasExpr: boolean): boolean => {
    const prev = tokens[tokens.length - 1];
    const prevPrev = tokens[tokens.length - 2];
    const prev3 = tokens[tokens.length - 3];
    if (prev === undefined) return true;
    if (prev.kind === 'ident') {
      if (isMemberPunct(prevPrev) || (prevPrev?.kind === 'punct' && prevPrev.value === '#')) return false;
      if (prev.value === 'of') return isForOfKw(prevPrev);
      if (EXPR_PRECEDING_KEYWORDS.has(prev.value) || prev.value === 'break' || prev.value === 'continue' || prev.value === 'debugger') return true;
      return prev.line !== line && prevPrev?.kind === 'ident' && (prevPrev.value === 'break' || prevPrev.value === 'continue') && prevPrev.line === prev.line && !isMemberPunct(prev3) && prev3?.value !== '#';
    }
    if (prev.kind === 'string') return prev.line !== line && prevPrev?.kind === 'ident' && (prevPrev.value === 'import' || prevPrev.value === 'from') && !isMemberPunct(prev3);
    if (prev.kind === 'jsx_expr_start') return true;
    return prev.kind === 'punct' && (prev.value === ')' ? prevWasControl : prev.value === '}' ? !prevBraceWasExpr : prev.value !== ']' && prev.value !== '++' && prev.value !== '--');
  };

  const readJsEscape = (): string => {
    if (++index >= length) return '';
    const ch = source[index]!;
    if (isLineTerm(ch)) { advanceLine(); return ''; }
    const rest = source.slice(index);
    const hex = /^x([0-9A-Fa-f]{2})/.exec(rest) ?? /^u([0-9A-Fa-f]{4})/.exec(rest);
    if (hex) { index += hex[0].length; return String.fromCharCode(parseInt(hex[1]!, 16)); }
    const cp = /^u\{([0-9A-Fa-f]+)\}/.exec(rest);
    if (cp && parseInt(cp[1]!, 16) <= 0x10ffff) { index += cp[0].length; return String.fromCodePoint(parseInt(cp[1]!, 16)); }
    const oct = /^([0-3][0-7]{1,2}|[0-7]{1,2})/.exec(rest);
    if (oct) { index += oct[0].length; return String.fromCharCode(parseInt(oct[1]!, 8)); }
    index += 1;
    return SIMPLE_ESCAPES.get(ch) ?? ch;
  };

  const readTemplateChunk = (isHead: boolean, startOffset: number, startLine: number, startCol: number): void => {
    for (let value = ''; index < length; ) {
      const ch = source[index]!;
      if (ch === '\\') { value += readJsEscape(); continue; }
      if (ch === '`') {
        index += 1;
        tokens.push({ kind: isHead ? 'template' : 'template_tail', value, line: startLine, column: startCol, start: startOffset, end: index });
        return;
      }
      if (ch === '$' && source[index + 1] === '{') {
        index += 2;
        tokens.push({ kind: isHead ? 'template_head' : 'template_middle', value, line: startLine, column: startCol, start: startOffset, end: index });
        pushBraceExit('template');
        return;
      }
      if (isLineTerm(ch)) { value += ch === '\r' && source[index + 1] === '\n' ? '\n' : ch; advanceLine(); continue; }
      value += ch;
      index += 1;
    }
    tokens.push({ kind: isHead ? 'template' : 'template_tail', value: '', line: startLine, column: startCol, start: startOffset, end: index });
  };

  const skipCommentAt = (p: number): number => {
    if (source.startsWith('//', p)) { for (let e = p + 2; e < length; e += 1) if (isLineTerm(source[e]!)) return e; return length; }
    return source.startsWith('/*', p) ? (source.indexOf('*/', p + 2) < 0 ? length : source.indexOf('*/', p + 2) + 2) : p;
  };
  const skipWs = (p: number): number => { for (let n; p < length; ) if (/\s/.test(source[p]!)) p += 1; else if ((n = skipCommentAt(p)) !== p) p = n; else break; return p; };
  const skipBalanced = (p: number, open: string, close: string): number => {
    let depth = 1;
    for (p += 1; p < length && depth > 0; ) {
      const c = source[p]!;
      if (c === '\'' || c === '"' || c === '`') { p += 1; while (p < length && source[p] !== c) p += source[p] === '\\' ? 2 : 1; p += 1; }
      else if (source.startsWith('//', p) || source.startsWith('/*', p)) p = skipCommentAt(p);
      else if (open === '<' && source.startsWith('=>', p)) p += 2;
      else { if (c === open) depth += 1; else if (c === close) depth -= 1; p += 1; }
    }
    return depth === 0 ? p : -1;
  };
  const readJsxTagNameEnd = (start: number): number => {
    let scan = readIdentAt(source, start);
    if (scan === start) return start;
    while (scan < length) {
      const code = source.charCodeAt(scan);
      if (code < 128) {
        if (isAsciiIdentPart(code) || code === 46 || code === 58 || code === 45) { scan += 1; continue; }
        break;
      }
      const ch = String.fromCodePoint(source.codePointAt(scan)!);
      if (UNICODE_ID_PART.test(ch)) scan += ch.length;
      else break;
    }
    return scan;
  };
  const hasUnmatchedCloseTag = (startPos: number, tag: string): boolean => {
    if (!tag) return false;
    for (let p = startPos, depth = 0; p < length; p += 1) {
      if (source.charCodeAt(p) !== 60) continue;
      if (source.charCodeAt(p + 1) === 47) {
        const ns = skipWs(p + 2), ne = readJsxTagNameEnd(ns), gt = skipWs(ne);
        if (source.charCodeAt(gt) === 62 && source.slice(ns, ne) === tag) { if (depth === 0) return true; depth -= 1; p = gt; }
      } else {
        const ne = readJsxTagNameEnd(p + 1), after = source[ne] ?? '';
        if (source.slice(p + 1, ne) === tag && (after === '>' || after === '/' || after === '<' || /\s/.test(after))) {
          const end = skipBalanced(p, '<', '>');
          if (end > p) { if (!source.startsWith('/>', end - 2)) depth += 1; p = end - 1; }
        }
      }
    }
    return false;
  };
  const isTsGenericFuncType = (pos: number): boolean => {
    const c1 = source.charCodeAt(pos + 1);
    if (c1 === 62 || c1 === 47) return false;
    let tp = skipWs(pos + 1);
    for (let m = 0; m < 3; m += 1) {
      const e = readIdentAt(source, tp), w = source.slice(tp, e);
      if ((w === 'const' || w === 'in' || w === 'out') && e < length && /\s/.test(source[e]!)) tp = skipWs(e);
      else break;
    }
    const idEnd = readIdentAt(source, tp), afterId = skipWs(idEnd), chAfter = source.charCodeAt(afterId);
    if (idEnd === tp || !(chAfter === 62 || chAfter === 44 || chAfter === 61 || (afterId > idEnd && source.slice(afterId, readIdentAt(source, afterId)) === 'extends'))) return false;
    const afterGt = skipBalanced(pos, '<', '>'), openParen = afterGt >= 0 ? skipWs(afterGt) : -1, afterParen = openParen >= 0 && source.charCodeAt(openParen) === 40 ? skipBalanced(openParen, '(', ')') : -1;
    if (afterParen < 0) return false;
    const afterSig = skipWs(afterParen);
    return (source.startsWith('=>', afterSig) || source.charCodeAt(afterSig) === 58) && !hasUnmatchedCloseTag(afterSig, source.slice(pos + 1, readJsxTagNameEnd(pos + 1)));
  };
  const peekJsxTagStart = (pos: number): boolean => {
    if (source.charCodeAt(pos + 1) === 62) return true;
    let scan = readJsxTagNameEnd(pos + 1);
    if (scan === pos + 1 || (source.charCodeAt(scan) === 60 && (scan = skipBalanced(scan, '<', '>')) < 0)) return false;
    const sc = source.charCodeAt(scan);
    if (sc === 62 || source.startsWith('/>', scan)) return true;
    if (!/\s/.test(source[scan] ?? '')) return false;
    while (scan < length && /\s/.test(source[scan]!)) scan += 1;
    const scc = source.charCodeAt(scan);
    if (scc === 62 || source.startsWith('/>', scan) || scc === 123) return true;
    const attrEnd = readIdentAt(source, scan);
    return attrEnd > scan && source.slice(scan, attrEnd) !== 'extends';
  };
  const continueJsxOpenTag = (): 'self_closing' | 'opened' | 'in_attr_expr' => {
    for (let angle = 0; index < length; ) {
      const ch = source[index]!;
      if (isLineTerm(ch)) advanceLine();
      else if (ch === '\'' || ch === '"') {
        for (index += 1; index < length && source[index] !== ch; ) if (isLineTerm(source[index]!)) advanceLine(); else index += 1;
        if (index < length) index += 1;
      } else if (angle === 0 && ch === '{') {
        const tokStart = index, tokLine = line, tokCol = colOf(index);
        index += 1;
        if (emitJsxMarkers) tokens.push({ kind: 'jsx_expr_start', value: '{', line: tokLine, column: tokCol, start: tokStart, end: index });
        pushBraceExit('jsx_attr');
        return 'in_attr_expr';
      } else if (source.startsWith('=>', index)) index += 2;
      else if (ch === '<') { angle += 1; index += 1; }
      else if (angle > 0 && ch === '>') { angle -= 1; index += 1; }
      else if (source.startsWith('/>', index)) { index += 2; return 'self_closing'; }
      else if (ch === '>') { index += 1; jsxTagDepth += 1; return 'opened'; }
      else index += 1;
    }
    return 'self_closing';
  };
  const openJsxTag = () => source.charCodeAt(index) === 62 ? (index += 1, jsxTagDepth += 1, 'opened' as const) : continueJsxOpenTag();
  const consumeJsxChildren = (rootStart: number, rootLine: number, rootCol: number): void => {
    while (index < length && jsxTagDepth > 0) {
      const ch = source[index]!;
      if (isLineTerm(ch)) advanceLine();
      else if (ch === '{') {
        const tokStart = index, tokLine = line, tokCol = colOf(index);
        index += 1;
        if (emitJsxMarkers) tokens.push({ kind: 'jsx_expr_start', value: '{', line: tokLine, column: tokCol, start: tokStart, end: index });
        pushBraceExit('jsx_child');
        return;
      } else if (ch === '<' && source.charCodeAt(index + 1) === 47) {
        for (index += 2; index < length && source[index] !== '>'; ) if (isLineTerm(source[index]!)) advanceLine(); else index += 1;
        if (index < length) index += 1;
        if (--jsxTagDepth === 0) tokens.push({ kind: emitJsxMarkers ? 'jsx_end' : 'jsx', value: '', line: rootLine, column: rootCol, start: rootStart, end: index });
      } else if (ch === '<' && peekJsxTagStart(index)) {
        index += 1;
        if (openJsxTag() === 'in_attr_expr') return;
      } else index += 1;
    }
  };

  while (index < length) {
    const code = source.charCodeAt(index);
    if (code === 10 || code === 13 || code === 0x2028 || code === 0x2029) { advanceLine(); continue; }
    if (code === 32 || code === 9 || code === 11 || code === 12 || code === 0xFEFF || (code > 127 && /\s/.test(source[index]!))) { index += 1; continue; }
    if (code === 47) {
      const nextCode = source.charCodeAt(index + 1);
      if (nextCode === 47) {
        index += 2;
        while (index < length) {
          const lc = source.charCodeAt(index);
          if (lc === 10 || lc === 13 || lc === 0x2028 || lc === 0x2029) break;
          index += 1;
        }
        continue;
      }
      if (nextCode === 42) {
        for (index += 2; index < length; ) {
          const mc = source.charCodeAt(index);
          if (mc === 42 && source.charCodeAt(index + 1) === 47) { index += 2; break; }
          if (mc === 10 || mc === 13 || mc === 0x2028 || mc === 0x2029) advanceLine();
          else index += 1;
        }
        continue;
      }
    }
    const ch = source[index]!;
    const prevWasControl = lastParenWasControl;
    const prevBraceWasExpr = lastBraceWasExpr;
    const prevColonWasExpr = lastColonWasExpr;
    lastParenWasControl = false;
    lastBraceWasExpr = false;
    lastColonWasExpr = false;

    if (code === 39 || code === 34) {
      const startOffset = index, startLine = line, startCol = colOf(index);
      let plainStart = index + 1;
      let value = '';
      for (index += 1; index < length; ) {
        const cc = source.charCodeAt(index);
        if (cc === 92) {
          value += source.slice(plainStart, index) + readJsEscape();
          plainStart = index;
          continue;
        }
        if (cc === code) {
          value += source.slice(plainStart, index);
          index += 1;
          break;
        }
        if (cc === 10 || cc === 13) {
          value += source.slice(plainStart, index);
          advanceLine();
          break;
        }
        if (cc === 0x2028 || cc === 0x2029) line += 1;
        index += 1;
      }
      tokens.push({ kind: 'string', value, line: startLine, column: startCol, start: startOffset, end: index });
      continue;
    }
    if (ch === '`') {
      const startOffset = index, startLine = line, startCol = colOf(index);
      index += 1;
      readTemplateChunk(true, startOffset, startLine, startCol);
      continue;
    }
    if (allowJsx && ch === '<' && canStartExprLiteral(prevWasControl, prevBraceWasExpr) && !isTsGenericFuncType(index) && peekJsxTagStart(index)) {
      const startOffset = index, startLine = line, startCol = colOf(index);
      if (emitJsxMarkers) tokens.push({ kind: 'jsx_start', value: '<', line: startLine, column: startCol, start: startOffset, end: startOffset + 1 });
      index += 1;
      const out = openJsxTag();
      if (out === 'self_closing') tokens.push({ kind: emitJsxMarkers ? 'jsx_end' : 'jsx', value: '', line: startLine, column: startCol, start: startOffset, end: index });
      else if (out === 'opened') consumeJsxChildren(startOffset, startLine, startCol);
      continue;
    }
    if (ch === '/' && canStartExprLiteral(prevWasControl, prevBraceWasExpr)) {
      const startOffset = index, startCol = colOf(index);
      let scan = index + 1, inClass = false, closed = false;
      for (; scan < length; scan += 1) {
        const c = source[scan]!;
        if (isLineTerm(c)) break;
        if (c === '\\') { scan += 1; continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) { closed = true; for (scan += 1; scan < length && /[A-Za-z]/.test(source[scan]!); scan += 1) { /* flags */ } break; }
      }
      if (closed) {
        tokens.push({ kind: 'regex', value: source.slice(startOffset, scan), line, column: startCol, start: startOffset, end: scan });
        index = scan;
        continue;
      }
    }
    if (code >= 48 && code <= 57) {
      const startOffset = index, startCol = colOf(index);
      for (index += 1; index < length; index += 1) {
        const nc = source.charCodeAt(index);
        if (!((nc >= 48 && nc <= 57) || (nc >= 65 && nc <= 90) || (nc >= 97 && nc <= 122) || nc === 95 || nc === 46)) break;
      }
      tokens.push({ kind: 'number', value: source.slice(startOffset, index), line, column: startCol, start: startOffset, end: index });
      continue;
    }
    const identEnd = readIdentAt(source, index);
    if (identEnd > index) {
      const startOffset = index, startCol = colOf(index), word = source.slice(startOffset, identEnd);
      if (word === 'async') asyncColonExpr = prevColonWasExpr;
      else if ((word === 'function' || word === 'class') && !isMemberPunct(tokens[tokens.length - 1]) && tokens[tokens.length - 1]?.value !== '#') {
        const useAsync = word === 'function' && tokens[tokens.length - 1]?.kind === 'ident' && tokens[tokens.length - 1]!.value === 'async' && tokens[tokens.length - 1]!.line === line && !isMemberPunct(tokens[tokens.length - 2]);
        const bIdx = tokens.length - 1 - (useAsync ? 1 : 0);
        const commaInObj = delimStack[delimStack.length - 1] === '{' && braceStack[braceStack.length - 1] === 'obj';
        if (isExprPred(tokens[bIdx], tokens[bIdx - 1], line, useAsync ? asyncColonExpr : prevColonWasExpr, false, true, commaInObj)) pendingExprBrace.push({ brace: braceDepth, paren: parenDepth, bracket: bracketDepth });
      }
      tokens.push({ kind: 'ident', value: word, line, column: startCol, start: startOffset, end: identEnd });
      index = identEnd;
      continue;
    }
    if (code === 40) {
      const p = tokens[tokens.length - 1], pp = tokens[tokens.length - 2], ppp = tokens[tokens.length - 3];
      const isFor = p?.kind === 'ident' && ((p.value === 'for' && !isMemberPunct(pp) && pp?.value !== '#') || (p.value === 'await' && pp?.kind === 'ident' && pp.value === 'for' && !isMemberPunct(ppp) && ppp?.value !== '#'));
      const isCtrl = !isFor && p?.kind === 'ident' && CONTROL_HEADER_KEYWORDS.has(p.value) && !isMemberPunct(pp) && pp?.value !== '#';
      parenControlStack.push(isFor ? 'for' : isCtrl ? 'ctrl' : 'none');
      delimStack.push('(');
      parenDepth += 1;
      ternaryStack.push(0);
      tokens.push({ kind: 'punct', value: '(', line, column: colOf(index), start: index, end: index + 1 });
      index += 1;
      continue;
    }
    if (code === 41) {
      lastParenWasControl = (parenControlStack.pop() ?? 'none') !== 'none';
      if (delimStack[delimStack.length - 1] === '(') delimStack.pop();
      if (parenDepth > 0) parenDepth -= 1;
      if (ternaryStack.length > 1) ternaryStack.pop();
      while (pendingExprBrace.length > 0 && pendingExprBrace[pendingExprBrace.length - 1]!.paren > parenDepth) pendingExprBrace.pop();
      tokens.push({ kind: 'punct', value: ')', line, column: colOf(index), start: index, end: index + 1 });
      index += 1;
      continue;
    }
    if (code === 123) {
      const p = tokens[tokens.length - 1], pp = tokens[tokens.length - 2], topPend = pendingExprBrace[pendingExprBrace.length - 1];
      const isObj = isExprPred(p, pp, line, prevColonWasExpr, true, false, false);
      const isExprBlk = !isObj && p?.value !== ':' && topPend !== undefined && topPend.brace === braceDepth && topPend.paren === parenDepth && topPend.bracket === bracketDepth;
      if (isExprBlk) pendingExprBrace.pop();
      braceStack.push(isExprBlk ? 'expr_block' : isObj ? 'obj' : 'stmt');
      delimStack.push('{');
      ternaryStack.push(0);
      braceDepth += 1;
      tokens.push({ kind: 'punct', value: '{', line, column: colOf(index), start: index, end: index + 1 });
      index += 1;
      continue;
    }
    if (code === 125) {
      const topExit = braceExitStack[braceExitStack.length - 1];
      if (topExit !== undefined && topExit.depth === braceDepth) {
        const startOffset = index, startLine = line, startCol = colOf(index);
        braceExitStack.pop();
        braceStack.pop();
        if (delimStack[delimStack.length - 1] === '{') delimStack.pop();
        if (ternaryStack.length > 1) ternaryStack.pop();
        jsxTagDepth = topExit.savedJsxDepth;
        index += 1;
        if (topExit.mode === 'template') {
          readTemplateChunk(false, startOffset, startLine, startCol);
        } else if (topExit.mode === 'jsx_child') {
          if (emitJsxMarkers) tokens.push({ kind: 'jsx_expr_end', value: '}', line: startLine, column: startCol, start: startOffset, end: index });
          consumeJsxChildren(startOffset, startLine, startCol);
        } else {
          if (emitJsxMarkers) tokens.push({ kind: 'jsx_expr_end', value: '}', line: startLine, column: startCol, start: startOffset, end: index });
          const out = continueJsxOpenTag();
          if (out === 'self_closing') {
            if (jsxTagDepth === 0) tokens.push({ kind: emitJsxMarkers ? 'jsx_end' : 'jsx', value: '', line: startLine, column: startCol, start: startOffset, end: index });
            else consumeJsxChildren(startOffset, startLine, startCol);
          } else if (out === 'opened') consumeJsxChildren(startOffset, startLine, startCol);
        }
        continue;
      }
      if (braceDepth > 0) braceDepth -= 1;
      while (pendingExprBrace.length > 0 && pendingExprBrace[pendingExprBrace.length - 1]!.brace > braceDepth) pendingExprBrace.pop();
      lastBraceWasExpr = (braceStack.pop() ?? 'stmt') !== 'stmt';
      if (delimStack[delimStack.length - 1] === '{') delimStack.pop();
      if (ternaryStack.length > 1) ternaryStack.pop();
      tokens.push({ kind: 'punct', value: '}', line, column: colOf(index), start: index, end: index + 1 });
      index += 1;
      continue;
    }
    const startOffset = index, startCol = colOf(index);
    const c1 = source.charCodeAt(index + 1);
    let punct: string;
    switch (code) {
      case 59: punct = ';'; break;
      case 44: punct = ','; break;
      case 58: punct = ':'; break;
      case 91: punct = '['; break;
      case 93: punct = ']'; break;
      case 126: punct = '~'; break;
      case 64: punct = '@'; break;
      case 46: punct = (c1 === 46 && source.charCodeAt(index + 2) === 46) ? '...' : '.'; break;
      case 61: punct = c1 === 61 ? (source.charCodeAt(index + 2) === 61 ? '===' : '==') : c1 === 62 ? '=>' : '='; break;
      case 33: punct = c1 === 61 ? (source.charCodeAt(index + 2) === 61 ? '!==' : '!=') : '!'; break;
      case 63:
        if (c1 === 46) { const c2 = source.charCodeAt(index + 2); punct = (c2 >= 48 && c2 <= 57) ? '?' : '?.'; }
        else if (c1 === 63) punct = source.charCodeAt(index + 2) === 61 ? '??=' : '??';
        else punct = '?';
        break;
      case 38: punct = c1 === 38 ? (source.charCodeAt(index + 2) === 61 ? '&&=' : '&&') : c1 === 61 ? '&=' : '&'; break;
      case 124: punct = c1 === 124 ? (source.charCodeAt(index + 2) === 61 ? '||=' : '||') : c1 === 61 ? '|=' : '|'; break;
      case 43: punct = c1 === 43 ? '++' : c1 === 61 ? '+=' : '+'; break;
      case 45: punct = c1 === 45 ? '--' : c1 === 61 ? '-=' : '-'; break;
      case 42: punct = c1 === 42 ? (source.charCodeAt(index + 2) === 61 ? '**=' : '**') : c1 === 61 ? '*=' : '*'; break;
      case 47: case 37: case 94: punct = c1 === 61 ? `${ch}=` : ch; break;
      case 60: punct = c1 === 60 ? (source.charCodeAt(index + 2) === 61 ? '<<=' : '<<') : c1 === 61 ? '<=' : '<'; break;
      case 62:
        if (c1 === 62) {
          const c2 = source.charCodeAt(index + 2);
          punct = c2 === 62 ? (source.charCodeAt(index + 3) === 61 ? '>>>=' : '>>>') : c2 === 61 ? '>>=' : '>>';
        } else punct = c1 === 61 ? '>=' : '>';
        break;
      default:
        punct = code < 128 ? ch : String.fromCodePoint(source.codePointAt(index)!);
    }
    if (punct === '[') { delimStack.push('['); bracketDepth += 1; ternaryStack.push(0); }
    else if (punct === ']') {
      if (delimStack[delimStack.length - 1] === '[') delimStack.pop();
      if (bracketDepth > 0) bracketDepth -= 1;
      if (ternaryStack.length > 1) ternaryStack.pop();
      while (pendingExprBrace.length > 0 && pendingExprBrace[pendingExprBrace.length - 1]!.bracket > bracketDepth) pendingExprBrace.pop();
    } else if (punct === '?') ternaryStack[ternaryStack.length - 1]! += 1;
    else if (punct === ':') {
      const td = ternaryStack[ternaryStack.length - 1]!;
      if (td > 0) { ternaryStack[ternaryStack.length - 1] = td - 1; lastColonWasExpr = true; }
      else lastColonWasExpr = braceStack[braceStack.length - 1] === 'obj';
    } else if (punct === ';') {
      if (braceStack[braceStack.length - 1] !== 'obj') ternaryStack[ternaryStack.length - 1] = 0;
      const topPend = pendingExprBrace[pendingExprBrace.length - 1];
      if (topPend !== undefined && topPend.brace === braceDepth && topPend.paren === parenDepth && topPend.bracket === bracketDepth) pendingExprBrace.pop();
    }
    tokens.push({ kind: 'punct', value: punct, line, column: startCol, start: startOffset, end: index + punct.length });
    index += punct.length;
  }
  return tokens;
}

// ---------- Typed AST Definitions ----------

export interface AstBase {
  readonly kind: string;
  readonly start: number;
  readonly end: number;
  readonly line: number;
  readonly column: number;
  parent?: AstNode;
}

export interface AstIdentifier extends AstBase { readonly kind: 'Identifier'; readonly text: string; }
export interface AstStringLiteral extends AstBase { readonly kind: 'StringLiteral'; readonly text: string; }
export interface AstTemplateSpan { readonly expression: AstExpression; readonly literal: AstStringLiteral; }
export interface AstTemplateExpression extends AstBase { readonly kind: 'TemplateExpression'; readonly head: AstStringLiteral; readonly templateSpans: readonly AstTemplateSpan[]; }
export interface AstRegexLiteral extends AstBase { readonly kind: 'RegularExpressionLiteral'; readonly text: string; }
export interface AstKeywordLiteral extends AstBase { readonly kind: 'KeywordLiteral'; readonly keyword: 'true' | 'false' | 'null' | 'undefined' | 'this' | 'super' | 'import' | 'number' | 'other'; }

export type AstPropertyName = AstIdentifier | AstStringLiteral | AstComputedPropertyName;
export interface AstComputedPropertyName extends AstBase { readonly kind: 'ComputedPropertyName'; readonly expression: AstExpression; }

export type AstBindingName = AstIdentifier | AstObjectBindingPattern | AstArrayBindingPattern;
export interface AstBindingElement extends AstBase {
  readonly kind: 'BindingElement';
  readonly dotDotDot: boolean;
  readonly propertyName?: AstPropertyName;
  readonly name: AstBindingName;
  readonly initializer?: AstExpression;
}
export interface AstOmittedExpression extends AstBase { readonly kind: 'OmittedExpression'; }
export interface AstObjectBindingPattern extends AstBase { readonly kind: 'ObjectBindingPattern'; readonly elements: readonly AstBindingElement[]; }
export interface AstArrayBindingPattern extends AstBase { readonly kind: 'ArrayBindingPattern'; readonly elements: readonly (AstBindingElement | AstOmittedExpression)[]; }

export interface AstParameterDeclaration extends AstBase {
  readonly kind: 'ParameterDeclaration';
  readonly dotDotDot: boolean;
  readonly name: AstBindingName;
  readonly type?: AstTypeNode;
  readonly initializer?: AstExpression;
}

export interface AstVariableDeclaration extends AstBase {
  readonly kind: 'VariableDeclaration';
  readonly name: AstBindingName;
  readonly type?: AstTypeNode;
  readonly initializer?: AstExpression;
}
export interface AstVariableDeclarationList extends AstBase {
  readonly kind: 'VariableDeclarationList';
  readonly flag: 'var' | 'let' | 'const';
  readonly declarations: readonly AstVariableDeclaration[];
}

export interface AstImportSpecifierNode extends AstBase { readonly kind: 'ImportSpecifier'; readonly propertyName?: AstIdentifier; readonly name: AstIdentifier; }
export interface AstImportDeclaration extends AstBase {
  readonly kind: 'ImportDeclaration';
  readonly isTypeOnly: boolean;
  readonly defaultName?: AstIdentifier;
  readonly namespaceName?: AstIdentifier;
  readonly namedImports?: readonly AstImportSpecifierNode[];
  readonly moduleSpecifier?: AstStringLiteral;
}
export interface AstImportEqualsDeclaration extends AstBase {
  readonly kind: 'ImportEqualsDeclaration';
  readonly isExport: boolean;
  readonly isTypeOnly: boolean;
  readonly name: AstIdentifier;
  readonly moduleSpecifier?: AstStringLiteral;
}
export interface AstExportSpecifierNode extends AstBase { readonly kind: 'ExportSpecifier'; readonly propertyName?: AstIdentifier; readonly name: AstIdentifier; }
export interface AstExportDeclaration extends AstBase {
  readonly kind: 'ExportDeclaration';
  readonly isTypeOnly: boolean;
  readonly exportClause?: readonly AstExportSpecifierNode[];
  readonly namespaceExport?: AstIdentifier;
  readonly moduleSpecifier?: AstStringLiteral;
}
export interface AstExportAssignment extends AstBase { readonly kind: 'ExportAssignment'; readonly isExportEquals: boolean; readonly expression: AstExpression; }

export interface AstBlock extends AstBase { readonly kind: 'Block'; readonly statements: readonly AstStatement[]; }
export interface AstEmptyStatement extends AstBase { readonly kind: 'EmptyStatement'; }
export interface AstExpressionStatement extends AstBase { readonly kind: 'ExpressionStatement'; readonly expression: AstExpression; }
export interface AstReturnStatement extends AstBase { readonly kind: 'ReturnStatement'; readonly expression?: AstExpression; }
export interface AstThrowStatement extends AstBase { readonly kind: 'ThrowStatement'; readonly expression?: AstExpression; }
export interface AstBreakStatement extends AstBase { readonly kind: 'BreakStatement'; readonly label?: AstIdentifier; }
export interface AstContinueStatement extends AstBase { readonly kind: 'ContinueStatement'; readonly label?: AstIdentifier; }
export interface AstLabeledStatement extends AstBase { readonly kind: 'LabeledStatement'; readonly label: AstIdentifier; readonly statement: AstStatement; }
export interface AstIfStatement extends AstBase { readonly kind: 'IfStatement'; readonly expression: AstExpression; readonly thenStatement: AstStatement; readonly elseStatement?: AstStatement; }
export interface AstCaseClause extends AstBase { readonly kind: 'CaseClause'; readonly expression: AstExpression; readonly statements: readonly AstStatement[]; }
export interface AstDefaultClause extends AstBase { readonly kind: 'DefaultClause'; readonly statements: readonly AstStatement[]; }
export interface AstSwitchStatement extends AstBase { readonly kind: 'SwitchStatement'; readonly expression: AstExpression; readonly clauses: readonly (AstCaseClause | AstDefaultClause)[]; }
export interface AstWhileStatement extends AstBase { readonly kind: 'WhileStatement'; readonly expression: AstExpression; readonly statement: AstStatement; }
export interface AstDoStatement extends AstBase { readonly kind: 'DoStatement'; readonly statement: AstStatement; readonly expression: AstExpression; }
export interface AstForStatement extends AstBase {
  readonly kind: 'ForStatement';
  readonly initializer?: AstVariableDeclarationList | AstExpression;
  readonly condition?: AstExpression;
  readonly incrementor?: AstExpression;
  readonly statement: AstStatement;
}
export interface AstForInStatement extends AstBase {
  readonly kind: 'ForInStatement';
  readonly initializer: AstVariableDeclarationList | AstExpression;
  readonly expression: AstExpression;
  readonly statement: AstStatement;
}
export interface AstForOfStatement extends AstBase {
  readonly kind: 'ForOfStatement';
  readonly await: boolean;
  readonly initializer: AstVariableDeclarationList | AstExpression;
  readonly expression: AstExpression;
  readonly statement: AstStatement;
}
export interface AstCatchClause extends AstBase { readonly kind: 'CatchClause'; readonly variableDeclaration?: AstVariableDeclaration; readonly block: AstBlock; }
export interface AstTryStatement extends AstBase { readonly kind: 'TryStatement'; readonly tryBlock: AstBlock; readonly catchClause?: AstCatchClause; readonly finallyBlock?: AstBlock; }
export interface AstWithStatement extends AstBase { readonly kind: 'WithStatement'; readonly expression: AstExpression; readonly statement: AstStatement; }
export interface AstVariableStatement extends AstBase {
  readonly kind: 'VariableStatement';
  readonly isExport: boolean;
  readonly isDeclare: boolean;
  readonly declarationList: AstVariableDeclarationList;
}
export interface AstFunctionDeclaration extends AstBase {
  readonly kind: 'FunctionDeclaration';
  readonly isExport: boolean;
  readonly isDeclare: boolean;
  readonly name?: AstIdentifier;
  readonly parameters: readonly AstParameterDeclaration[];
  readonly returnType?: AstTypeNode;
  readonly body?: AstBlock;
}
export interface AstMethodDeclaration extends AstBase {
  readonly kind: 'MethodDeclaration';
  readonly name: AstPropertyName;
  readonly parameters: readonly AstParameterDeclaration[];
  readonly returnType?: AstTypeNode;
  readonly body?: AstBlock;
}
export interface AstConstructorDeclaration extends AstBase {
  readonly kind: 'ConstructorDeclaration';
  readonly parameters: readonly AstParameterDeclaration[];
  readonly body?: AstBlock;
}
export interface AstPropertyDeclaration extends AstBase {
  readonly kind: 'PropertyDeclaration';
  readonly name: AstPropertyName;
  readonly type?: AstTypeNode;
  readonly initializer?: AstExpression;
}
export interface AstClassDeclaration extends AstBase {
  readonly kind: 'ClassDeclaration';
  readonly isExport: boolean;
  readonly isDeclare: boolean;
  readonly name?: AstIdentifier;
  readonly members: readonly (AstMethodDeclaration | AstConstructorDeclaration | AstPropertyDeclaration | AstBlock)[];
}
export interface AstPropertySignature extends AstBase {
  readonly kind: 'PropertySignature';
  readonly name: AstPropertyName;
  readonly type?: AstTypeNode;
}
export interface AstInterfaceDeclaration extends AstBase {
  readonly kind: 'InterfaceDeclaration';
  readonly isExport: boolean;
  readonly isDeclare: boolean;
  readonly name: AstIdentifier;
  readonly heritageTypes: readonly AstExpression[];
  readonly members: readonly AstPropertySignature[];
}
export interface AstTypeAliasDeclaration extends AstBase {
  readonly kind: 'TypeAliasDeclaration';
  readonly isExport: boolean;
  readonly isDeclare: boolean;
  readonly name: AstIdentifier;
  readonly type: AstTypeNode;
}
export interface AstEnumDeclaration extends AstBase {
  readonly kind: 'EnumDeclaration';
  readonly isExport: boolean;
  readonly isDeclare: boolean;
  readonly name: AstIdentifier;
}
export interface AstModuleDeclaration extends AstBase {
  readonly kind: 'ModuleDeclaration';
  readonly isExport: boolean;
  readonly isDeclare: boolean;
  readonly name: AstIdentifier | AstStringLiteral;
  readonly body?: AstBlock | AstModuleDeclaration;
}

export type AstStatement =
  | AstBlock | AstEmptyStatement | AstExpressionStatement | AstReturnStatement | AstThrowStatement
  | AstBreakStatement | AstContinueStatement | AstLabeledStatement | AstIfStatement | AstSwitchStatement
  | AstWhileStatement | AstDoStatement | AstForStatement | AstForInStatement | AstForOfStatement
  | AstTryStatement | AstWithStatement | AstVariableStatement | AstFunctionDeclaration | AstClassDeclaration
  | AstInterfaceDeclaration | AstTypeAliasDeclaration | AstEnumDeclaration | AstModuleDeclaration
  | AstImportDeclaration | AstImportEqualsDeclaration | AstExportDeclaration | AstExportAssignment;

export interface AstPropertyAssignment extends AstBase { readonly kind: 'PropertyAssignment'; readonly name: AstPropertyName; readonly initializer: AstExpression; }
export interface AstShorthandPropertyAssignment extends AstBase { readonly kind: 'ShorthandPropertyAssignment'; readonly name: AstIdentifier; readonly objectAssignmentInitializer?: AstExpression; }
export interface AstSpreadAssignment extends AstBase { readonly kind: 'SpreadAssignment'; readonly expression: AstExpression; }
export type AstObjectProperty = AstPropertyAssignment | AstShorthandPropertyAssignment | AstSpreadAssignment | AstMethodDeclaration;
export interface AstObjectLiteralExpression extends AstBase { readonly kind: 'ObjectLiteralExpression'; readonly properties: readonly AstObjectProperty[]; }
export interface AstArrayLiteralExpression extends AstBase { readonly kind: 'ArrayLiteralExpression'; readonly elements: readonly (AstExpression | AstOmittedExpression)[]; }
export interface AstParenthesizedExpression extends AstBase { readonly kind: 'ParenthesizedExpression'; readonly expression: AstExpression; }
export interface AstAsExpression extends AstBase { readonly kind: 'AsExpression'; readonly expression: AstExpression; readonly type: AstTypeNode; }
export interface AstSatisfiesExpression extends AstBase { readonly kind: 'SatisfiesExpression'; readonly expression: AstExpression; readonly type: AstTypeNode; }
export interface AstNonNullExpression extends AstBase { readonly kind: 'NonNullExpression'; readonly expression: AstExpression; }
export interface AstTypeAssertion extends AstBase { readonly kind: 'TypeAssertion'; readonly type: AstTypeNode; readonly expression: AstExpression; }
export interface AstAwaitExpression extends AstBase { readonly kind: 'AwaitExpression'; readonly expression: AstExpression; }
export interface AstYieldExpression extends AstBase { readonly kind: 'YieldExpression'; readonly expression?: AstExpression; }
export interface AstPrefixUnaryExpression extends AstBase { readonly kind: 'PrefixUnaryExpression'; readonly operator: string; readonly operand: AstExpression; }
export interface AstPostfixUnaryExpression extends AstBase { readonly kind: 'PostfixUnaryExpression'; readonly operator: string; readonly operand: AstExpression; }
export interface AstBinaryExpression extends AstBase { readonly kind: 'BinaryExpression'; readonly operator: string; readonly left: AstExpression; readonly right: AstExpression; }
export interface AstConditionalExpression extends AstBase { readonly kind: 'ConditionalExpression'; readonly condition: AstExpression; readonly whenTrue: AstExpression; readonly whenFalse: AstExpression; }
export interface AstCallExpression extends AstBase { readonly kind: 'CallExpression'; readonly expression: AstExpression; readonly arguments: readonly AstExpression[]; }
export interface AstNewExpression extends AstBase { readonly kind: 'NewExpression'; readonly expression: AstExpression; readonly arguments: readonly AstExpression[]; }
export interface AstTaggedTemplateExpression extends AstBase { readonly kind: 'TaggedTemplateExpression'; readonly tag: AstExpression; readonly template: AstStringLiteral | AstTemplateExpression; }
export interface AstPropertyAccessExpression extends AstBase { readonly kind: 'PropertyAccessExpression'; readonly expression: AstExpression; readonly name: AstIdentifier; }
export interface AstElementAccessExpression extends AstBase { readonly kind: 'ElementAccessExpression'; readonly expression: AstExpression; readonly argumentExpression?: AstExpression; }
export interface AstSpreadElement extends AstBase { readonly kind: 'SpreadElement'; readonly expression: AstExpression; }
export interface AstFunctionExpression extends AstBase { readonly kind: 'FunctionExpression'; readonly name?: AstIdentifier; readonly parameters: readonly AstParameterDeclaration[]; readonly returnType?: AstTypeNode; readonly body: AstBlock; }
export interface AstArrowFunction extends AstBase { readonly kind: 'ArrowFunction'; readonly parameters: readonly AstParameterDeclaration[]; readonly returnType?: AstTypeNode; readonly body: AstBlock | AstExpression; }
export interface AstClassExpression extends AstBase { readonly kind: 'ClassExpression'; readonly name?: AstIdentifier; readonly members: readonly (AstMethodDeclaration | AstConstructorDeclaration | AstPropertyDeclaration | AstBlock)[]; }
export interface AstJsxElement extends AstBase { readonly kind: 'JsxElement'; readonly children: readonly AstExpression[]; }

export type AstExpression =
  | AstIdentifier | AstStringLiteral | AstTemplateExpression | AstRegexLiteral | AstKeywordLiteral
  | AstObjectLiteralExpression | AstArrayLiteralExpression | AstParenthesizedExpression
  | AstAsExpression | AstSatisfiesExpression | AstNonNullExpression | AstTypeAssertion
  | AstAwaitExpression | AstYieldExpression | AstPrefixUnaryExpression | AstPostfixUnaryExpression
  | AstBinaryExpression | AstConditionalExpression | AstCallExpression | AstNewExpression
  | AstTaggedTemplateExpression | AstPropertyAccessExpression | AstElementAccessExpression
  | AstSpreadElement | AstOmittedExpression | AstFunctionExpression | AstArrowFunction
  | AstClassExpression | AstJsxElement;

export interface AstQualifiedName extends AstBase { readonly kind: 'QualifiedName'; readonly left: AstEntityName; readonly right: AstIdentifier; }
export type AstEntityName = AstIdentifier | AstQualifiedName;
export interface AstTypeReferenceNode extends AstBase { readonly kind: 'TypeReferenceNode'; readonly typeName: AstEntityName; readonly typeArguments?: readonly AstTypeNode[]; }
export interface AstTypeQueryNode extends AstBase { readonly kind: 'TypeQueryNode'; readonly exprName: AstEntityName; }
export interface AstLiteralTypeNode extends AstBase { readonly kind: 'LiteralTypeNode'; readonly literal: AstStringLiteral | AstKeywordLiteral; }
export interface AstParenthesizedTypeNode extends AstBase { readonly kind: 'ParenthesizedTypeNode'; readonly type: AstTypeNode; }
export interface AstUnionOrIntersectionTypeNode extends AstBase { readonly kind: 'UnionOrIntersectionTypeNode'; readonly types: readonly AstTypeNode[]; }
export interface AstIndexedAccessTypeNode extends AstBase { readonly kind: 'IndexedAccessTypeNode'; readonly objectType: AstTypeNode; readonly indexType: AstTypeNode; }
export interface AstTypeLiteralNode extends AstBase { readonly kind: 'TypeLiteralNode'; readonly members: readonly AstPropertySignature[]; }
export interface AstImportTypeNode extends AstBase { readonly kind: 'ImportTypeNode'; readonly argument: AstTypeNode; readonly qualifier?: AstEntityName; readonly isTypeOf: boolean; }
export interface AstOtherTypeNode extends AstBase { readonly kind: 'OtherTypeNode'; readonly children: readonly AstTypeNode[]; }

export type AstTypeNode =
  | AstTypeReferenceNode | AstTypeQueryNode | AstLiteralTypeNode | AstParenthesizedTypeNode
  | AstUnionOrIntersectionTypeNode | AstIndexedAccessTypeNode | AstTypeLiteralNode
  | AstImportTypeNode | AstOtherTypeNode;

export interface AstSourceFile extends AstBase {
  readonly kind: 'SourceFile';
  readonly fileName: string;
  readonly text: string;
  readonly statements: readonly AstStatement[];
}

export type AstNode =
  | AstSourceFile | AstStatement | AstExpression | AstTypeNode | AstBindingElement | AstObjectBindingPattern
  | AstArrayBindingPattern | AstParameterDeclaration | AstVariableDeclaration | AstVariableDeclarationList
  | AstCaseClause | AstDefaultClause | AstCatchClause | AstMethodDeclaration | AstConstructorDeclaration | AstPropertyDeclaration
  | AstPropertySignature | AstPropertyAssignment | AstShorthandPropertyAssignment | AstSpreadAssignment
  | AstComputedPropertyName | AstImportSpecifierNode | AstExportSpecifierNode | AstQualifiedName;

export function forEachChild(node: AstNode, callback: (child: AstNode) => void): void {
  switch (node.kind) {
    case 'SourceFile':
    case 'Block':
      for (const s of node.statements) callback(s);
      break;
    case 'ExpressionStatement':
    case 'ThrowStatement':
    case 'ReturnStatement':
    case 'ExportAssignment':
    case 'ParenthesizedExpression':
    case 'NonNullExpression':
    case 'AwaitExpression':
    case 'YieldExpression':
    case 'SpreadElement':
    case 'SpreadAssignment':
    case 'ComputedPropertyName':
      if (node.expression) callback(node.expression);
      break;
    case 'LabeledStatement':
      callback(node.label);
      callback(node.statement);
      break;
    case 'IfStatement':
      callback(node.expression);
      callback(node.thenStatement);
      if (node.elseStatement) callback(node.elseStatement);
      break;
    case 'SwitchStatement':
      callback(node.expression);
      for (const c of node.clauses) callback(c);
      break;
    case 'CaseClause':
      callback(node.expression);
      for (const s of node.statements) callback(s);
      break;
    case 'DefaultClause':
      for (const s of node.statements) callback(s);
      break;
    case 'WhileStatement':
    case 'WithStatement':
      callback(node.expression);
      callback(node.statement);
      break;
    case 'DoStatement':
      callback(node.statement);
      callback(node.expression);
      break;
    case 'ForStatement':
      if (node.initializer) callback(node.initializer);
      if (node.condition) callback(node.condition);
      if (node.incrementor) callback(node.incrementor);
      callback(node.statement);
      break;
    case 'ForInStatement':
    case 'ForOfStatement':
      callback(node.initializer);
      callback(node.expression);
      callback(node.statement);
      break;
    case 'TryStatement':
      callback(node.tryBlock);
      if (node.catchClause) callback(node.catchClause);
      if (node.finallyBlock) callback(node.finallyBlock);
      break;
    case 'CatchClause':
      if (node.variableDeclaration) callback(node.variableDeclaration);
      callback(node.block);
      break;
    case 'VariableStatement':
      callback(node.declarationList);
      break;
    case 'VariableDeclarationList':
      for (const d of node.declarations) callback(d);
      break;
    case 'VariableDeclaration':
    case 'ParameterDeclaration':
      callback(node.name);
      if (node.type) callback(node.type);
      if (node.initializer) callback(node.initializer);
      break;
    case 'BindingElement':
      if (node.propertyName) callback(node.propertyName);
      callback(node.name);
      if (node.initializer) callback(node.initializer);
      break;
    case 'ObjectBindingPattern':
    case 'ArrayBindingPattern':
      for (const el of node.elements) callback(el);
      break;
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'MethodDeclaration':
      if (node.name) callback(node.name);
      for (const p of node.parameters) callback(p);
      if (node.returnType) callback(node.returnType);
      if (node.body) callback(node.body);
      break;
    case 'ConstructorDeclaration':
      for (const p of node.parameters) callback(p);
      if (node.body) callback(node.body);
      break;
    case 'ArrowFunction':
      for (const p of node.parameters) callback(p);
      if (node.returnType) callback(node.returnType);
      callback(node.body);
      break;
    case 'ClassDeclaration':
    case 'ClassExpression':
      if (node.name) callback(node.name);
      for (const m of node.members) callback(m);
      break;
    case 'PropertyDeclaration':
      callback(node.name);
      if (node.type) callback(node.type);
      if (node.initializer) callback(node.initializer);
      break;
    case 'InterfaceDeclaration':
      callback(node.name);
      for (const h of node.heritageTypes) callback(h);
      for (const m of node.members) callback(m);
      break;
    case 'PropertySignature':
      callback(node.name);
      if (node.type) callback(node.type);
      break;
    case 'TypeAliasDeclaration':
      callback(node.name);
      callback(node.type);
      break;
    case 'EnumDeclaration':
      callback(node.name);
      break;
    case 'ModuleDeclaration':
      callback(node.name);
      if (node.body) callback(node.body);
      break;
    case 'ImportDeclaration':
      if (node.defaultName) callback(node.defaultName);
      if (node.namespaceName) callback(node.namespaceName);
      if (node.namedImports) for (const spec of node.namedImports) callback(spec);
      if (node.moduleSpecifier) callback(node.moduleSpecifier);
      break;
    case 'ImportSpecifier':
    case 'ExportSpecifier':
      if (node.propertyName) callback(node.propertyName);
      callback(node.name);
      break;
    case 'ImportEqualsDeclaration':
      callback(node.name);
      if (node.moduleSpecifier) callback(node.moduleSpecifier);
      break;
    case 'ExportDeclaration':
      if (node.exportClause) for (const spec of node.exportClause) callback(spec);
      if (node.namespaceExport) callback(node.namespaceExport);
      if (node.moduleSpecifier) callback(node.moduleSpecifier);
      break;
    case 'ObjectLiteralExpression':
      for (const p of node.properties) callback(p);
      break;
    case 'PropertyAssignment':
      callback(node.name);
      callback(node.initializer);
      break;
    case 'ShorthandPropertyAssignment':
      callback(node.name);
      if (node.objectAssignmentInitializer) callback(node.objectAssignmentInitializer);
      break;
    case 'ArrayLiteralExpression':
      for (const el of node.elements) callback(el);
      break;
    case 'TemplateExpression':
      callback(node.head);
      for (const sp of node.templateSpans) {
        callback(sp.expression);
        callback(sp.literal);
      }
      break;
    case 'AsExpression':
    case 'SatisfiesExpression':
    case 'TypeAssertion':
      callback(node.expression);
      callback(node.type);
      break;
    case 'PrefixUnaryExpression':
    case 'PostfixUnaryExpression':
      callback(node.operand);
      break;
    case 'BinaryExpression':
      callback(node.left);
      callback(node.right);
      break;
    case 'ConditionalExpression':
      callback(node.condition);
      callback(node.whenTrue);
      callback(node.whenFalse);
      break;
    case 'CallExpression':
    case 'NewExpression':
      callback(node.expression);
      for (const arg of node.arguments) callback(arg);
      break;
    case 'TaggedTemplateExpression':
      callback(node.tag);
      callback(node.template);
      break;
    case 'PropertyAccessExpression':
      callback(node.expression);
      callback(node.name);
      break;
    case 'ElementAccessExpression':
      callback(node.expression);
      if (node.argumentExpression) callback(node.argumentExpression);
      break;
    case 'JsxElement':
      for (const c of node.children) callback(c);
      break;
    case 'QualifiedName':
      callback(node.left);
      callback(node.right);
      break;
    case 'TypeReferenceNode':
      callback(node.typeName);
      if (node.typeArguments) for (const a of node.typeArguments) callback(a);
      break;
    case 'TypeQueryNode':
      callback(node.exprName);
      break;
    case 'LiteralTypeNode':
      callback(node.literal);
      break;
    case 'ParenthesizedTypeNode':
      callback(node.type);
      break;
    case 'UnionOrIntersectionTypeNode':
      for (const t of node.types) callback(t);
      break;
    case 'IndexedAccessTypeNode':
      callback(node.objectType);
      callback(node.indexType);
      break;
    case 'TypeLiteralNode':
      for (const m of node.members) callback(m);
      break;
    case 'ImportTypeNode':
      callback(node.argument);
      if (node.qualifier) callback(node.qualifier);
      break;
    case 'OtherTypeNode':
      for (const c of node.children) callback(c);
      break;
    default:
      break;
  }
}

export function visitAst(node: AstNode, callback: (node: AstNode) => void): void {
  callback(node);
  forEachChild(node, (child) => visitAst(child, callback));
}

function linkParents(node: AstNode, parent: AstNode | undefined): void {
  node.parent = parent;
  forEachChild(node, (child) => linkParents(child, node));
}

// ---------- Parser Implementation ----------

const BINARY_PRECEDENCE: Readonly<Record<string, number>> = {
  '||': 4, '??': 4, '&&': 5,
  '|': 6, '^': 7, '&': 8,
  '==': 9, '!=': 9, '===': 9, '!==': 9,
  '<': 10, '>': 10, '<=': 10, '>=': 10, in: 10, instanceof: 10,
  '<<': 11, '>>': 11, '>>>': 11,
  '+': 12, '-': 12,
  '*': 13, '/': 13, '%': 13,
  '**': 14,
};

const ASSIGNMENT_OPS = new Set([
  '=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '^=', '|=', '&&=', '||=', '??=',
]);

const MODIFIER_KEYWORDS = new Set([
  'export', 'default', 'declare', 'abstract', 'async', 'static', 'public', 'private', 'protected',
  'readonly', 'override', 'accessor',
]);

export function parseSourceAst(fileName: string, text: string, allowJsx: boolean, withParentLinks = true): AstSourceFile {
  return parseSourceAstFromTokens(fileName, text, tokenizeJs(text, allowJsx, true), allowJsx, withParentLinks);
}

export function parseSourceAstFromTokens(
  fileName: string,
  text: string,
  tokens: readonly Token[],
  allowJsx: boolean,
  withParentLinks = true,
): AstSourceFile {
  let pos = 0;
  const len = tokens.length;
  const closeParenOf = new Int32Array(len).fill(-1);
  const parenStack: number[] = [];
  for (let i = 0; i < len; i += 1) {
    const t = tokens[i]!;
    if (t.kind === 'punct') {
      if (t.value === '(') parenStack.push(i);
      else if (t.value === ')' && parenStack.length > 0) closeParenOf[parenStack.pop()!] = i;
    }
  }

  let pendingGt = 0;
  const peek = (offset = 0): Token | undefined => tokens[pos + offset];
  const atEof = (): boolean => pos >= len && pendingGt === 0;
  const loc = (tok: Token | undefined): { start: number; end: number; line: number; column: number } =>
    tok ? { start: tok.start, end: tok.end, line: tok.line, column: tok.column } : { start: text.length, end: text.length, line: 1, column: 1 };
  const spanFrom = (startTok: Token | undefined, endTok: Token | undefined = tokens[pos - 1]): { start: number; end: number; line: number; column: number } => {
    const s = loc(startTok);
    const e = endTok ? endTok.end : s.end;
    return { start: s.start, end: Math.max(s.start, e), line: s.line, column: s.column };
  };
  const isIdent = (val?: string, offset = 0): boolean => {
    if (pendingGt > 0 && offset === 0) return false;
    const t = peek(offset);
    return t?.kind === 'ident' && (val === undefined || t.value === val);
  };
  const isPunct = (val: string, offset = 0): boolean => {
    if (pendingGt > 0 && offset === 0) return val === '>';
    const t = peek(offset);
    return t?.kind === 'punct' && t.value === val;
  };
  const consumeSemi = (): void => {
    if (isPunct(';')) pos += 1;
  };
  const makeIdent = (t: Token): AstIdentifier => ({ kind: 'Identifier', text: t.value, start: t.start, end: t.end, line: t.line, column: t.column });
  const makeStr = (t: Token): AstStringLiteral => ({ kind: 'StringLiteral', text: t.value, start: t.start, end: t.end, line: t.line, column: t.column });

  const canTerminateStmt = (prevTok: Token | undefined): boolean => {
    const cur = peek();
    if (!cur || isPunct('}') || isPunct(';')) return true;
    return prevTok !== undefined && cur.line > prevTok.line;
  };

  // Skip `< ... >` type parameter declarations like `<T extends Foo = Bar>`
  const skipTypeParams = (): void => {
    if (!isPunct('<')) return;
    let depth = 0;
    while (pos < len) {
      const t = tokens[pos]!;
      if (t.kind === 'punct' && t.value === '<') depth += 1;
      else if (t.kind === 'punct' && t.value === '>') {
        depth -= 1;
        pos += 1;
        if (depth <= 0) return;
        continue;
      } else if (t.kind === 'punct' && t.value === '>>') {
        depth -= 2;
        pos += 1;
        if (depth <= 0) return;
        continue;
      } else if (t.kind === 'punct' && (t.value === '{' || t.value === '(' || t.value === '[')) {
        const close = t.value === '{' ? '}' : t.value === '(' ? ')' : ']';
        skipBalancedDelims(t.value, close);
        continue;
      } else if (t.kind === 'punct' && t.value === ';') {
        return;
      }
      pos += 1;
    }
  };

  const skipBalancedDelims = (open: string, close: string): void => {
    if (!isPunct(open)) return;
    let depth = 0;
    while (pos < len) {
      const t = tokens[pos]!;
      if (t.kind === 'punct' && t.value === open) depth += 1;
      else if (t.kind === 'punct' && t.value === close) {
        depth -= 1;
        pos += 1;
        if (depth <= 0) return;
        continue;
      }
      pos += 1;
    }
  };

  const parsePropertyName = (): AstPropertyName | null => {
    const t = peek();
    if (!t) return null;
    if (t.kind === 'ident') { pos += 1; return makeIdent(t); }
    if (t.kind === 'string' || t.kind === 'number' || t.kind === 'template') { pos += 1; return makeStr(t); }
    if (isPunct('[')) {
      const startTok = t;
      pos += 1;
      const expr = parseExpression(true);
      if (isPunct(']')) pos += 1;
      return { kind: 'ComputedPropertyName', expression: expr, ...spanFrom(startTok) };
    }
    return null;
  };

  const parseBindingName = (): AstBindingName => {
    const startTok = peek();
    if (isPunct('{')) {
      pos += 1;
      const elements: AstBindingElement[] = [];
      while (pos < len && !isPunct('}')) {
        const elStart = peek();
        if (!elStart) break;
        const dotDotDot = isPunct('...');
        if (dotDotDot) pos += 1;
        let propertyName: AstPropertyName | undefined;
        let name: AstBindingName;
        if (isPunct('[') || peek()?.kind === 'string' || peek()?.kind === 'number') {
          propertyName = parsePropertyName() ?? { kind: 'Identifier', text: '_', ...loc(elStart) };
          if (isPunct(':')) { pos += 1; name = parseBindingName(); }
          else name = propertyName.kind === 'Identifier' ? propertyName : { kind: 'Identifier', text: '_', ...loc(elStart) };
        } else if (peek()?.kind === 'ident') {
          const id = makeIdent(tokens[pos++]!);
          if (isPunct(':')) {
            pos += 1;
            propertyName = id;
            name = parseBindingName();
          } else {
            name = id;
          }
        } else {
          pos += 1;
          if (isPunct(',')) pos += 1;
          continue;
        }
        let initializer: AstExpression | undefined;
        if (isPunct('=')) { pos += 1; initializer = parseAssignExpr(false); }
        elements.push({ kind: 'BindingElement', dotDotDot, ...(propertyName ? { propertyName } : {}), name, ...(initializer ? { initializer } : {}), ...spanFrom(elStart) });
        if (isPunct(',')) pos += 1;
        else break;
      }
      if (isPunct('}')) pos += 1;
      return { kind: 'ObjectBindingPattern', elements, ...spanFrom(startTok) };
    }
    if (isPunct('[')) {
      pos += 1;
      const elements: (AstBindingElement | AstOmittedExpression)[] = [];
      while (pos < len && !isPunct(']')) {
        const elStart = peek();
        if (!elStart) break;
        if (isPunct(',')) {
          pos += 1;
          elements.push({ kind: 'OmittedExpression', start: elStart.start, end: elStart.end, line: elStart.line, column: elStart.column });
          continue;
        }
        const dotDotDot = isPunct('...');
        if (dotDotDot) pos += 1;
        const name = parseBindingName();
        let initializer: AstExpression | undefined;
        if (isPunct('=')) { pos += 1; initializer = parseAssignExpr(false); }
        elements.push({ kind: 'BindingElement', dotDotDot, name, ...(initializer ? { initializer } : {}), ...spanFrom(elStart) });
        if (isPunct(',')) pos += 1;
        else break;
      }
      if (isPunct(']')) pos += 1;
      return { kind: 'ArrayBindingPattern', elements, ...spanFrom(startTok) };
    }
    if (peek()?.kind === 'ident') return makeIdent(tokens[pos++]!);
    return { kind: 'Identifier', text: '', ...loc(startTok) };
  };

  // ---------- Type Node Parser ----------
  const parseEntityName = (): AstEntityName | null => {
    if (peek()?.kind !== 'ident') return null;
    let cur: AstEntityName = makeIdent(tokens[pos++]!);
    while (isPunct('.') && peek(1)?.kind === 'ident') {
      pos += 1;
      const right = makeIdent(tokens[pos++]!);
      cur = { kind: 'QualifiedName', left: cur, right, start: cur.start, end: right.end, line: cur.line, column: cur.column };
    }
    return cur;
  };

  const failedTypeArgAt = new Set<number>();
  const failedTypeCastAt = new Set<number>();
  const failedGenericArrowAt = new Set<number>();
  const failedArrowParamsAt = new Set<number>();

  const hasMatchingTypeArgClose = (openIdx: number): boolean => {
    let b = 0, p = 0, k = 0, a = 1;
    for (let i = openIdx + 1; i < len && a > 0; i += 1) {
      const t = tokens[i]!;
      if (t.kind === 'punct') {
        switch (t.value) {
          case '{': b += 1; break;
          case '}': if (b === 0) return false; b -= 1; break;
          case '(': p += 1; break;
          case ')': if (p === 0) return false; p -= 1; break;
          case '[': k += 1; break;
          case ']': if (k === 0) return false; k -= 1; break;
          case '<': a += 1; break;
          case '>': a -= 1; if (a === 0 && b === 0 && p === 0 && k === 0) return true; break;
          case '>>': a -= 2; if (a <= 0 && b === 0 && p === 0 && k === 0) return true; break;
          case '>>>': a -= 3; if (a <= 0 && b === 0 && p === 0 && k === 0) return true; break;
          case ';': if (b === 0 && p === 0 && k === 0) return false; break;
          case '&&': case '||': case '??': case '=': case '==': case '===': case '!=': case '!==': case '+=': case '-=':
            if (b === 0 && p === 0 && k === 0) return false;
            break;
        }
      } else if (t.kind === 'ident' && b === 0 && p === 0 && k === 0) {
        if (t.value === 'return' || t.value === 'if' || t.value === 'for' || t.value === 'while' || t.value === 'const' || t.value === 'let' || t.value === 'var') return false;
      }
    }
    return false;
  };

  const isTypeArgClose = (): boolean =>
    pendingGt > 0 || (tokens[pos]?.kind === 'punct' && (tokens[pos]!.value === '>' || tokens[pos]!.value === '>>' || tokens[pos]!.value === '>>>'));

  const tryParseTypeArguments = (): AstTypeNode[] | null => {
    if (pendingGt > 0 || !isPunct('<') || failedTypeArgAt.has(pos)) return null;
    const saved = pos;
    const savedGt = pendingGt;
    if (!hasMatchingTypeArgClose(saved)) { failedTypeArgAt.add(saved); return null; }
    pos += 1;
    const args: AstTypeNode[] = [];
    while (pos < len && !isTypeArgClose()) {
      const before = pos;
      args.push(parseTypeNode());
      if (pos === before) { failedTypeArgAt.add(saved); pos = saved; pendingGt = savedGt; return null; }
      if (isPunct(',')) pos += 1;
      else break;
    }
    if (pendingGt > 0) { pendingGt -= 1; return args; }
    const tok = tokens[pos];
    if (tok?.kind === 'punct' && (tok.value === '>' || tok.value === '>>' || tok.value === '>>>')) {
      pos += 1;
      pendingGt = tok.value === '>>>' ? 2 : tok.value === '>>' ? 1 : 0;
      return args;
    }
    failedTypeArgAt.add(saved);
    pos = saved;
    pendingGt = savedGt;
    return null;
  };

  const parseTypeNode = (): AstTypeNode => parseConditionalType();

  const parseConditionalType = (): AstTypeNode => {
    const startTok = peek();
    let t = parseUnionType();
    if (isIdent('extends')) {
      pos += 1;
      const ext = parseUnionType();
      if (isPunct('?')) {
        pos += 1;
        const whenTrue = parseTypeNode();
        const whenFalse = isPunct(':') ? (pos += 1, parseTypeNode()) : t;
        return { kind: 'OtherTypeNode', children: [t, ext, whenTrue, whenFalse], ...spanFrom(startTok) };
      }
      return { kind: 'OtherTypeNode', children: [t, ext], ...spanFrom(startTok) };
    }
    return t;
  };

  const parseUnionType = (): AstTypeNode => {
    const startTok = peek();
    if (isPunct('|') || isPunct('&')) pos += 1;
    const types: AstTypeNode[] = [parseIntersectionType()];
    while (isPunct('|')) {
      pos += 1;
      types.push(parseIntersectionType());
    }
    return types.length === 1 ? types[0]! : { kind: 'UnionOrIntersectionTypeNode', types, ...spanFrom(startTok) };
  };

  const parseIntersectionType = (): AstTypeNode => {
    const startTok = peek();
    const types: AstTypeNode[] = [parsePostfixType()];
    while (isPunct('&')) {
      pos += 1;
      types.push(parsePostfixType());
    }
    return types.length === 1 ? types[0]! : { kind: 'UnionOrIntersectionTypeNode', types, ...spanFrom(startTok) };
  };

  const parsePostfixType = (): AstTypeNode => {
    const startTok = peek();
    let node = parsePrimaryType();
    while (pos < len) {
      if (isPunct('[')) {
        pos += 1;
        if (isPunct(']')) {
          pos += 1;
          node = { kind: 'OtherTypeNode', children: [node], ...spanFrom(startTok) };
        } else {
          const indexType = parseTypeNode();
          if (isPunct(']')) pos += 1;
          node = { kind: 'IndexedAccessTypeNode', objectType: node, indexType, ...spanFrom(startTok) };
        }
      } else break;
    }
    return node;
  };

  const parseTypeLiteralMembers = (): AstPropertySignature[] => {
    const members: AstPropertySignature[] = [];
    if (!isPunct('{')) return members;
    pos += 1;
    while (pos < len && !isPunct('}')) {
      const mStart = peek();
      if (!mStart) break;
      if (isPunct(';') || isPunct(',')) { pos += 1; continue; }
      while (isIdent('readonly') || isIdent('static') || isIdent('public') || isIdent('private') || isIdent('protected')) {
        if (isPunct(':', 1) || isPunct('?', 1) || isPunct('(', 1)) break;
        pos += 1;
      }
      // Call signature or index signature or constructor signature
      if (isPunct('(') || isPunct('<') || (isIdent('new') && (isPunct('(', 1) || isPunct('<', 1)))) {
        if (isIdent('new')) pos += 1;
        if (isPunct('<')) skipTypeParams();
        if (isPunct('(')) skipBalancedDelims('(', ')');
        if (isPunct(':') || isPunct('=>')) { pos += 1; parseTypeNode(); }
        if (isPunct(';') || isPunct(',')) pos += 1;
        continue;
      }
      if (isPunct('[') && peek(1)?.kind === 'ident' && isPunct(':', 2)) {
        // Index signature `[k: string]: V`
        skipBalancedDelims('[', ']');
        if (isPunct(':')) { pos += 1; parseTypeNode(); }
        if (isPunct(';') || isPunct(',')) pos += 1;
        continue;
      }
      if ((isIdent('get') || isIdent('set')) && peek(1)?.kind === 'ident' && isPunct('(', 2)) pos += 1;
      const name = parsePropertyName();
      if (!name) { pos += 1; continue; }
      if (isPunct('?')) pos += 1;
      if (isPunct('<')) skipTypeParams();
      if (isPunct('(')) {
        skipBalancedDelims('(', ')');
        if (isPunct(':')) { pos += 1; parseTypeNode(); }
        if (isPunct(';') || isPunct(',')) pos += 1;
        continue;
      }
      let type: AstTypeNode | undefined;
      if (isPunct(':')) { pos += 1; type = parseTypeNode(); }
      members.push({ kind: 'PropertySignature', name, ...(type ? { type } : {}), ...spanFrom(mStart) });
      if (isPunct(';') || isPunct(',')) pos += 1;
    }
    if (isPunct('}')) pos += 1;
    return members;
  };

  const parsePrimaryType = (): AstTypeNode => {
    const t = peek();
    if (!t) return { kind: 'OtherTypeNode', children: [], ...loc(t) };
    if (isIdent('typeof')) {
      pos += 1;
      if (isIdent('import') && isPunct('(', 1)) {
        pos += 2;
        const arg = parseTypeNode();
        if (isPunct(')')) pos += 1;
        const qualifier = isPunct('.') ? (pos += 1, parseEntityName() ?? undefined) : undefined;
        if (isPunct('<')) tryParseTypeArguments();
        return { kind: 'ImportTypeNode', argument: arg, ...(qualifier ? { qualifier } : {}), isTypeOf: true, ...spanFrom(t) };
      }
      const exprName = parseEntityName() ?? makeIdent(t);
      if (isPunct('<')) tryParseTypeArguments();
      return { kind: 'TypeQueryNode', exprName, ...spanFrom(t) };
    }
    if (isIdent('import') && isPunct('(', 1)) {
      pos += 2;
      const arg = parseTypeNode();
      if (isPunct(')')) pos += 1;
      const qualifier = isPunct('.') ? (pos += 1, parseEntityName() ?? undefined) : undefined;
      if (isPunct('<')) tryParseTypeArguments();
      return { kind: 'ImportTypeNode', argument: arg, ...(qualifier ? { qualifier } : {}), isTypeOf: false, ...spanFrom(t) };
    }
    if (isIdent('keyof') || isIdent('readonly') || isIdent('unique') || isIdent('infer')) {
      pos += 1;
      if (isIdent('extends') && peek(-1)?.value === 'infer') { /* rare */ }
      const inner = parsePostfixType();
      return { kind: 'OtherTypeNode', children: [inner], ...spanFrom(t) };
    }
    if (t.kind === 'string' || t.kind === 'template') {
      pos += 1;
      return { kind: 'LiteralTypeNode', literal: makeStr(t), ...spanFrom(t) };
    }
    if (t.kind === 'number' || (t.kind === 'punct' && t.value === '-' && peek(1)?.kind === 'number')) {
      if (t.kind === 'punct') pos += 1;
      pos += 1;
      return { kind: 'LiteralTypeNode', literal: { kind: 'KeywordLiteral', keyword: 'number', ...spanFrom(t) }, ...spanFrom(t) };
    }
    if (t.kind === 'ident' && (t.value === 'true' || t.value === 'false' || t.value === 'null' || t.value === 'undefined' || t.value === 'this')) {
      pos += 1;
      return { kind: 'LiteralTypeNode', literal: { kind: 'KeywordLiteral', keyword: t.value, ...loc(t) }, ...spanFrom(t) };
    }
    if (isPunct('{')) {
      const members = parseTypeLiteralMembers();
      return { kind: 'TypeLiteralNode', members, ...spanFrom(t) };
    }
    if (isPunct('[')) {
      pos += 1;
      const children: AstTypeNode[] = [];
      while (pos < len && !isPunct(']')) {
        if (isPunct('...')) pos += 1;
        if (peek()?.kind === 'ident' && (isPunct(':', 1) || (isPunct('?', 1) && isPunct(':', 2)))) {
          pos += isPunct('?', 1) ? 3 : 2;
        }
        const before = pos;
        children.push(parseTypeNode());
        if (isPunct('?')) pos += 1;
        if (pos === before) pos += 1;
        if (isPunct(',')) pos += 1; else break;
      }
      if (isPunct(']')) pos += 1;
      return { kind: 'OtherTypeNode', children, ...spanFrom(t) };
    }
    if (isPunct('(') || (isPunct('<') && !isPunct('>', 1))) {
      // Could be `(Type)` OR `(a: T) => R` / `<T>(a: T) => R`
      const saved = pos;
      if (isPunct('<')) skipTypeParams();
      if (isPunct('(')) {
        skipBalancedDelims('(', ')');
        if (isPunct('=>')) {
          pos += 1;
          const ret = parseTypeNode();
          return { kind: 'OtherTypeNode', children: [ret], ...spanFrom(t) };
        }
      }
      pos = saved;
      if (isPunct('(')) {
        pos += 1;
        const inner = parseTypeNode();
        if (isPunct(')')) pos += 1;
        return { kind: 'ParenthesizedTypeNode', type: inner, ...spanFrom(t) };
      }
    }
    if (isIdent('new') && (isPunct('(', 1) || isPunct('<', 1))) {
      pos += 1;
      if (isPunct('<')) skipTypeParams();
      if (isPunct('(')) skipBalancedDelims('(', ')');
      if (isPunct('=>')) { pos += 1; return { kind: 'OtherTypeNode', children: [parseTypeNode()], ...spanFrom(t) }; }
    }
    if (t.kind === 'ident') {
      const typeName = parseEntityName()!;
      const typeArguments = isPunct('<') ? tryParseTypeArguments() ?? undefined : undefined;
      return { kind: 'TypeReferenceNode', typeName, ...(typeArguments ? { typeArguments } : {}), ...spanFrom(t) };
    }
    if (t.kind === 'template_head') {
      pos += 1;
      const children: AstTypeNode[] = [];
      while (pos < len) {
        children.push(parseTypeNode());
        if (peek()?.kind === 'template_middle') pos += 1;
        else if (peek()?.kind === 'template_tail') { pos += 1; break; }
        else break;
      }
      return { kind: 'OtherTypeNode', children, ...spanFrom(t) };
    }
    pos += 1;
    return { kind: 'OtherTypeNode', children: [], ...spanFrom(t) };
  };

  // ---------- Expression Parser ----------
  const parseParameters = (): AstParameterDeclaration[] => {
    const params: AstParameterDeclaration[] = [];
    if (!isPunct('(')) return params;
    pos += 1;
    while (pos < len && !isPunct(')')) {
      const pStart = peek();
      if (!pStart) break;
      // Parameter decorators/modifiers
      while (isIdent('public') || isIdent('private') || isIdent('protected') || isIdent('readonly') || isIdent('override')) {
        if (isPunct(',', 1) || isPunct(')', 1) || isPunct(':', 1) || isPunct('=', 1) || isPunct('?', 1)) break;
        pos += 1;
      }
      const dotDotDot = isPunct('...');
      if (dotDotDot) pos += 1;
      const name = parseBindingName();
      if (isPunct('?')) pos += 1;
      let type: AstTypeNode | undefined;
      if (isPunct(':')) { pos += 1; type = parseTypeNode(); }
      let initializer: AstExpression | undefined;
      if (isPunct('=')) { pos += 1; initializer = parseAssignExpr(false); }
      params.push({ kind: 'ParameterDeclaration', dotDotDot, name, ...(type ? { type } : {}), ...(initializer ? { initializer } : {}), ...spanFrom(pStart) });
      if (isPunct(',')) pos += 1;
      else break;
    }
    if (isPunct(')')) pos += 1;
    return params;
  };

  const looksLikeArrowParams = (): boolean => {
    const closeIdx = closeParenOf[pos]!;
    if (closeIdx < 0 || failedArrowParamsAt.has(pos)) return false;
    const next = tokens[closeIdx + 1];
    if (!next || next.kind !== 'punct') return false;
    if (next.value === '=>') return true;
    if (next.value !== ':') return false;
    const saved = pos;
    pos = closeIdx + 2;
    parseTypeNode();
    const ok = isPunct('=>');
    if (!ok) failedArrowParamsAt.add(saved);
    pos = saved;
    return ok;
  };

  const parseArrowBodyAndNode = (startTok: Token, parameters: AstParameterDeclaration[], returnType?: AstTypeNode): AstArrowFunction => {
    if (isPunct('=>')) pos += 1;
    const body = isPunct('{') ? parseBlock() : parseAssignExpr(false);
    return { kind: 'ArrowFunction', parameters, ...(returnType ? { returnType } : {}), body, ...spanFrom(startTok) };
  };

  const parseExpression = (allowComma = true): AstExpression => {
    const startTok = peek();
    let expr = parseAssignExpr(false);
    if (!allowComma) return expr;
    while (isPunct(',')) {
      pos += 1;
      const right = parseAssignExpr(false);
      expr = { kind: 'BinaryExpression', operator: ',', left: expr, right, ...spanFrom(startTok) };
    }
    return expr;
  };

  const parseAssignExpr = (noIn: boolean): AstExpression => {
    const startTok = peek();
    if (!startTok) return { kind: 'KeywordLiteral', keyword: 'other', ...loc(startTok) };
    if (isIdent('async') && !failedGenericArrowAt.has(pos) && (peek(1)?.kind === 'ident' || isPunct('(', 1) || isPunct('<', 1))) {
      const saved = pos;
      pos += 1;
      if (peek()?.kind === 'ident' && isPunct('=>', 1)) {
        const paramTok = tokens[pos++]!;
        const param: AstParameterDeclaration = { kind: 'ParameterDeclaration', dotDotDot: false, name: makeIdent(paramTok), ...loc(paramTok) };
        return parseArrowBodyAndNode(startTok, [param]);
      }
      if (isPunct('<')) skipTypeParams();
      if (looksLikeArrowParams()) {
        const parameters = parseParameters();
        const returnType = isPunct(':') ? (pos += 1, parseTypeNode()) : undefined;
        return parseArrowBodyAndNode(startTok, parameters, returnType);
      }
      failedGenericArrowAt.add(saved);
      pos = saved;
    }
    if (isPunct('<') && !allowJsx && !failedGenericArrowAt.has(pos)) {
      const saved = pos;
      skipTypeParams();
      if (looksLikeArrowParams()) {
        const parameters = parseParameters();
        const returnType = isPunct(':') ? (pos += 1, parseTypeNode()) : undefined;
        return parseArrowBodyAndNode(startTok, parameters, returnType);
      }
      failedGenericArrowAt.add(saved);
      pos = saved;
    }
    if (peek()?.kind === 'ident' && isPunct('=>', 1)) {
      const paramTok = tokens[pos++]!;
      const param: AstParameterDeclaration = { kind: 'ParameterDeclaration', dotDotDot: false, name: makeIdent(paramTok), ...loc(paramTok) };
      return parseArrowBodyAndNode(startTok, [param]);
    }
    if (looksLikeArrowParams()) {
      const parameters = parseParameters();
      const returnType = isPunct(':') ? (pos += 1, parseTypeNode()) : undefined;
      return parseArrowBodyAndNode(startTok, parameters, returnType);
    }
    if (isIdent('yield')) {
      pos += 1;
      if (isPunct('*')) pos += 1;
      const cur = peek();
      const hasArg = cur !== undefined && cur.line === startTok.line && !isPunct(';') && !isPunct('}') && !isPunct(')') && !isPunct(']') && !isPunct(',') && !isPunct(':');
      const expression = hasArg ? parseAssignExpr(noIn) : undefined;
      return { kind: 'YieldExpression', ...(expression ? { expression } : {}), ...spanFrom(startTok) };
    }
    const left = parseConditionalExpr(noIn);
    const opTok = peek();
    if (opTok?.kind === 'punct' && ASSIGNMENT_OPS.has(opTok.value)) {
      pos += 1;
      const right = parseAssignExpr(noIn);
      return { kind: 'BinaryExpression', operator: opTok.value, left, right, ...spanFrom(startTok) };
    }
    return left;
  };

  const parseConditionalExpr = (noIn: boolean): AstExpression => {
    const startTok = peek();
    const cond = parseBinaryExpr(1, noIn);
    if (!isPunct('?')) return cond;
    pos += 1;
    const whenTrue = parseAssignExpr(false);
    if (isPunct(':')) pos += 1;
    const whenFalse = parseAssignExpr(noIn);
    return { kind: 'ConditionalExpression', condition: cond, whenTrue, whenFalse, ...spanFrom(startTok) };
  };

  const parseBinaryExpr = (minPrec: number, noIn: boolean): AstExpression => {
    const startTok = peek();
    let left = parseUnaryExpr();
    while (pos < len) {
      const opTok = peek();
      if (!opTok) break;
      if ((opTok.kind === 'ident' && (opTok.value === 'as' || opTok.value === 'satisfies')) && minPrec <= 10) {
        pos += 1;
        const type = parseTypeNode();
        left = { kind: opTok.value === 'as' ? 'AsExpression' : 'SatisfiesExpression', expression: left, type, ...spanFrom(startTok) };
        continue;
      }
      const op = opTok.kind === 'punct' || (opTok.kind === 'ident' && (opTok.value === 'in' || opTok.value === 'instanceof')) ? opTok.value : null;
      if (!op || (noIn && op === 'in')) break;
      const prec = BINARY_PRECEDENCE[op];
      if (prec === undefined || prec < minPrec) break;
      pos += 1;
      const nextMin = op === '**' ? prec : prec + 1;
      const right = parseBinaryExpr(nextMin, noIn);
      left = { kind: 'BinaryExpression', operator: op, left, right, ...spanFrom(startTok) };
    }
    return left;
  };

  const parseUnaryExpr = (): AstExpression => {
    const t = peek();
    if (!t) return { kind: 'KeywordLiteral', keyword: 'other', ...loc(t) };
    if (isIdent('await')) {
      pos += 1;
      return { kind: 'AwaitExpression', expression: parseUnaryExpr(), ...spanFrom(t) };
    }
    if ((t.kind === 'punct' && (t.value === '!' || t.value === '~' || t.value === '+' || t.value === '-' || t.value === '++' || t.value === '--'))
      || (t.kind === 'ident' && (t.value === 'typeof' || t.value === 'void' || t.value === 'delete'))) {
      pos += 1;
      return { kind: 'PrefixUnaryExpression', operator: t.value, operand: parseUnaryExpr(), ...spanFrom(t) };
    }
    if (!allowJsx && isPunct('<') && !failedTypeCastAt.has(pos)) {
      const saved = pos;
      if (hasMatchingTypeArgClose(saved)) {
        pos += 1;
        const type = parseTypeNode();
        if (isPunct('>')) {
          pos += 1;
          return { kind: 'TypeAssertion', type, expression: parseUnaryExpr(), ...spanFrom(t) };
        }
      }
      failedTypeCastAt.add(saved);
      pos = saved;
    }
    return parsePostfixExpr();
  };

  const parseArgList = (): AstExpression[] => {
    const args: AstExpression[] = [];
    if (!isPunct('(')) return args;
    pos += 1;
    while (pos < len && !isPunct(')')) {
      const aStart = peek();
      if (!aStart) break;
      if (isPunct('...')) {
        pos += 1;
        args.push({ kind: 'SpreadElement', expression: parseAssignExpr(false), ...spanFrom(aStart) });
      } else {
        const before = pos;
        args.push(parseAssignExpr(false));
        if (pos === before) pos += 1;
      }
      if (isPunct(',')) pos += 1;
      else break;
    }
    if (isPunct(')')) pos += 1;
    return args;
  };

  const parsePostfixExpr = (): AstExpression => {
    const startTok = peek();
    let expr = parseLeftHandSideExpr(true);
    while (pos < len) {
      const t = peek();
      if (t && (isPunct('++') || isPunct('--')) && t.line === tokens[pos - 1]?.line) {
        pos += 1;
        expr = { kind: 'PostfixUnaryExpression', operator: t.value, operand: expr, ...spanFrom(startTok) };
      } else if (isPunct('!')) {
        pos += 1;
        expr = { kind: 'NonNullExpression', expression: expr, ...spanFrom(startTok) };
      } else break;
    }
    return expr;
  };

  const parseLeftHandSideExpr = (allowCalls: boolean): AstExpression => {
    const startTok = peek();
    if (!startTok) return { kind: 'KeywordLiteral', keyword: 'other', ...loc(startTok) };
    let expr: AstExpression;
    if (isIdent('new')) {
      pos += 1;
      if (isPunct('.') && isIdent('target', 1)) {
        pos += 2;
        expr = { kind: 'KeywordLiteral', keyword: 'other', ...spanFrom(startTok) };
      } else {
        const callee = parseLeftHandSideExpr(false);
        if (isPunct('<')) tryParseTypeArguments();
        const args = isPunct('(') ? parseArgList() : [];
        expr = { kind: 'NewExpression', expression: callee, arguments: args, ...spanFrom(startTok) };
      }
    } else {
      expr = parsePrimaryExpr();
    }

    while (pos < len) {
      if (isPunct('.') || isPunct('?.')) {
        const isOpt = isPunct('?.');
        if (isOpt && isPunct('[', 1)) {
          pos += 2;
          const argExpr = !isPunct(']') ? parseExpression(true) : undefined;
          if (isPunct(']')) pos += 1;
          expr = { kind: 'ElementAccessExpression', expression: expr, ...(argExpr ? { argumentExpression: argExpr } : {}), ...spanFrom(startTok) };
          continue;
        }
        if (isOpt && (isPunct('(', 1) || isPunct('<', 1))) {
          if (!allowCalls) break;
          pos += 1;
          if (isPunct('<')) tryParseTypeArguments();
          const args = parseArgList();
          expr = { kind: 'CallExpression', expression: expr, arguments: args, ...spanFrom(startTok) };
          continue;
        }
        pos += 1;
        if (isPunct('#')) pos += 1;
        const propTok = peek();
        if (propTok?.kind === 'ident') {
          pos += 1;
          expr = { kind: 'PropertyAccessExpression', expression: expr, name: makeIdent(propTok), ...spanFrom(startTok) };
        }
        continue;
      }
      if (isPunct('[')) {
        pos += 1;
        const argExpr = !isPunct(']') ? parseExpression(true) : undefined;
        if (isPunct(']')) pos += 1;
        expr = { kind: 'ElementAccessExpression', expression: expr, ...(argExpr ? { argumentExpression: argExpr } : {}), ...spanFrom(startTok) };
        continue;
      }
      if (allowCalls && isPunct('<')) {
        const saved = pos;
        if (tryParseTypeArguments() !== null && (isPunct('(') || peek()?.kind === 'template' || peek()?.kind === 'template_head')) {
          if (isPunct('(')) {
            const args = parseArgList();
            expr = { kind: 'CallExpression', expression: expr, arguments: args, ...spanFrom(startTok) };
            continue;
          }
        } else {
          pos = saved;
        }
      }
      if (allowCalls && isPunct('(')) {
        const args = parseArgList();
        expr = { kind: 'CallExpression', expression: expr, arguments: args, ...spanFrom(startTok) };
        continue;
      }
      if (allowCalls && (peek()?.kind === 'template' || peek()?.kind === 'template_head')) {
        const tpl = parseTemplateLiteralOrExpr();
        expr = { kind: 'TaggedTemplateExpression', tag: expr, template: tpl, ...spanFrom(startTok) };
        continue;
      }
      if (isPunct('!') && peek()?.line === tokens[pos - 1]?.line) {
        pos += 1;
        expr = { kind: 'NonNullExpression', expression: expr, ...spanFrom(startTok) };
        continue;
      }
      break;
    }
    return expr;
  };

  const parseTemplateLiteralOrExpr = (): AstStringLiteral | AstTemplateExpression => {
    const t = tokens[pos++]!;
    if (t.kind === 'template') return makeStr(t);
    const head = makeStr(t);
    const spans: AstTemplateSpan[] = [];
    while (pos < len) {
      const expression = parseExpression(true);
      const next = peek();
      if (next?.kind === 'template_middle') {
        pos += 1;
        spans.push({ expression, literal: makeStr(next) });
      } else if (next?.kind === 'template_tail') {
        pos += 1;
        spans.push({ expression, literal: makeStr(next) });
        break;
      } else {
        spans.push({ expression, literal: { kind: 'StringLiteral', text: '', ...loc(next) } });
        break;
      }
    }
    return { kind: 'TemplateExpression', head, templateSpans: spans, ...spanFrom(t) };
  };

  const parseClassMembers = (): (AstMethodDeclaration | AstConstructorDeclaration | AstPropertyDeclaration | AstBlock)[] => {
    const members: (AstMethodDeclaration | AstConstructorDeclaration | AstPropertyDeclaration | AstBlock)[] = [];
    if (!isPunct('{')) return members;
    pos += 1;
    while (pos < len && !isPunct('}')) {
      const mStart = peek();
      if (!mStart) break;
      if (isPunct(';')) { pos += 1; continue; }
      if (isIdent('static') && isPunct('{', 1)) {
        pos += 1;
        members.push(parseBlock());
        continue;
      }
      while (peek()?.kind === 'ident' && MODIFIER_KEYWORDS.has(peek()!.value)) {
        if (isPunct('(', 1) || isPunct(':', 1) || isPunct('=', 1) || isPunct('?', 1) || isPunct('!', 1) || isPunct(';', 1)) break;
        pos += 1;
      }
      if (isPunct('*')) pos += 1;
      if ((isIdent('get') || isIdent('set')) && peek(1) && !isPunct('(', 1) && !isPunct(':', 1) && !isPunct('=', 1) && !isPunct(';', 1)) pos += 1;
      if (isPunct('#')) pos += 1;
      if (isPunct('[')) {
        // Index signature or computed member
        const saved = pos;
        skipBalancedDelims('[', ']');
        if (isPunct(':') && peek(1)?.kind === 'ident') { /* might be index sig */ }
        pos = saved;
      }
      const name = parsePropertyName();
      if (!name) { pos += 1; continue; }
      if (isPunct('?') || isPunct('!')) pos += 1;
      if (isPunct('<')) skipTypeParams();
      if (isPunct('(')) {
        const parameters = parseParameters();
        const returnType = isPunct(':') ? (pos += 1, parseTypeNode()) : undefined;
        const body = isPunct('{') ? parseBlock() : undefined;
        if (!body) consumeSemi();
        if (name.kind === 'Identifier' && name.text === 'constructor') {
          members.push({ kind: 'ConstructorDeclaration', parameters, ...(body ? { body } : {}), ...spanFrom(mStart) });
        } else {
          members.push({ kind: 'MethodDeclaration', name, parameters, ...(returnType ? { returnType } : {}), ...(body ? { body } : {}), ...spanFrom(mStart) });
        }
        continue;
      }
      const type = isPunct(':') ? (pos += 1, parseTypeNode()) : undefined;
      const initializer = isPunct('=') ? (pos += 1, parseAssignExpr(false)) : undefined;
      consumeSemi();
      members.push({ kind: 'PropertyDeclaration', name, ...(type ? { type } : {}), ...(initializer ? { initializer } : {}), ...spanFrom(mStart) });
    }
    if (isPunct('}')) pos += 1;
    return members;
  };

  const parsePrimaryExpr = (): AstExpression => {
    const t = peek();
    if (!t) return { kind: 'KeywordLiteral', keyword: 'other', ...loc(t) };
    if (t.kind === 'string') { pos += 1; return makeStr(t); }
    if (t.kind === 'template' || t.kind === 'template_head') return parseTemplateLiteralOrExpr();
    if (t.kind === 'regex') { pos += 1; return { kind: 'RegularExpressionLiteral', text: t.value, start: t.start, end: t.end, line: t.line, column: t.column }; }
    if (t.kind === 'number') { pos += 1; return { kind: 'KeywordLiteral', keyword: 'number', start: t.start, end: t.end, line: t.line, column: t.column }; }
    if (t.kind === 'jsx_start') {
      pos += 1;
      const children: AstExpression[] = [];
      while (pos < len) {
        const cur = peek();
        if (!cur) break;
        if (cur.kind === 'jsx_end') { pos += 1; break; }
        if (cur.kind === 'jsx_expr_start') {
          pos += 1;
          if (peek()?.kind !== 'jsx_expr_end') {
            const before = pos;
            children.push(parseExpression(true));
            if (pos === before) pos += 1;
          }
          if (peek()?.kind === 'jsx_expr_end') pos += 1;
          continue;
        }
        pos += 1;
      }
      return { kind: 'JsxElement', children, ...spanFrom(t) };
    }
    if (t.kind === 'jsx') { pos += 1; return { kind: 'JsxElement', children: [], ...loc(t) }; }
    if (isPunct('(')) {
      pos += 1;
      const expression = parseExpression(true);
      if (isPunct(')')) pos += 1;
      return { kind: 'ParenthesizedExpression', expression, ...spanFrom(t) };
    }
    if (isPunct('[')) {
      pos += 1;
      const elements: (AstExpression | AstOmittedExpression)[] = [];
      while (pos < len && !isPunct(']')) {
        const elTok = peek();
        if (!elTok) break;
        if (isPunct(',')) {
          pos += 1;
          elements.push({ kind: 'OmittedExpression', start: elTok.start, end: elTok.end, line: elTok.line, column: elTok.column });
          continue;
        }
        if (isPunct('...')) {
          pos += 1;
          elements.push({ kind: 'SpreadElement', expression: parseAssignExpr(false), ...spanFrom(elTok) });
        } else {
          const before = pos;
          elements.push(parseAssignExpr(false));
          if (pos === before) pos += 1;
        }
        if (isPunct(',')) pos += 1;
        else break;
      }
      if (isPunct(']')) pos += 1;
      return { kind: 'ArrayLiteralExpression', elements, ...spanFrom(t) };
    }
    if (isPunct('{')) {
      pos += 1;
      const properties: AstObjectProperty[] = [];
      while (pos < len && !isPunct('}')) {
        const pTok = peek();
        if (!pTok) break;
        if (isPunct('...')) {
          pos += 1;
          properties.push({ kind: 'SpreadAssignment', expression: parseAssignExpr(false), ...spanFrom(pTok) });
        } else {
          if (isIdent('async') && !isPunct(',', 1) && !isPunct('}', 1) && !isPunct(':', 1) && !isPunct('(', 1) && !isPunct('=', 1)) pos += 1;
          if (isPunct('*')) pos += 1;
          if ((isIdent('get') || isIdent('set')) && !isPunct(',', 1) && !isPunct('}', 1) && !isPunct(':', 1) && !isPunct('(', 1) && !isPunct('=', 1)) pos += 1;
          const propName = parsePropertyName();
          if (!propName) { pos += 1; continue; }
          if (isPunct('<')) skipTypeParams();
          if (isPunct('(')) {
            const parameters = parseParameters();
            const returnType = isPunct(':') ? (pos += 1, parseTypeNode()) : undefined;
            const body = parseBlock();
            properties.push({ kind: 'MethodDeclaration', name: propName, parameters, ...(returnType ? { returnType } : {}), body, ...spanFrom(pTok) });
          } else if (isPunct(':')) {
            pos += 1;
            const initializer = parseAssignExpr(false);
            properties.push({ kind: 'PropertyAssignment', name: propName, initializer, ...spanFrom(pTok) });
          } else if (propName.kind === 'Identifier') {
            const objectAssignmentInitializer = isPunct('=') ? (pos += 1, parseAssignExpr(false)) : undefined;
            properties.push({ kind: 'ShorthandPropertyAssignment', name: propName, ...(objectAssignmentInitializer ? { objectAssignmentInitializer } : {}), ...spanFrom(pTok) });
          }
        }
        if (isPunct(',')) pos += 1;
        else break;
      }
      if (isPunct('}')) pos += 1;
      return { kind: 'ObjectLiteralExpression', properties, ...spanFrom(t) };
    }
    if ((isIdent('async') && isIdent('function', 1)) || isIdent('function')) {
      if (isIdent('async')) pos += 1;
      pos += 1;
      if (isPunct('*')) pos += 1;
      const name = peek()?.kind === 'ident' ? makeIdent(tokens[pos++]!) : undefined;
      if (isPunct('<')) skipTypeParams();
      const parameters = parseParameters();
      const returnType = isPunct(':') ? (pos += 1, parseTypeNode()) : undefined;
      const body = parseBlock();
      return { kind: 'FunctionExpression', ...(name ? { name } : {}), parameters, ...(returnType ? { returnType } : {}), body, ...spanFrom(t) };
    }
    if (isIdent('class')) {
      pos += 1;
      const name = peek()?.kind === 'ident' && !isIdent('extends') && !isIdent('implements') ? makeIdent(tokens[pos++]!) : undefined;
      if (isPunct('<')) skipTypeParams();
      while (pos < len && !isPunct('{')) pos += 1;
      const members = parseClassMembers();
      return { kind: 'ClassExpression', ...(name ? { name } : {}), members, ...spanFrom(t) };
    }
    if (t.kind === 'ident') {
      pos += 1;
      if (t.value === 'true' || t.value === 'false' || t.value === 'null' || t.value === 'this' || t.value === 'super' || t.value === 'import') {
        if (t.value === 'import') return { kind: 'KeywordLiteral', keyword: 'import', ...loc(t) };
        return { kind: 'KeywordLiteral', keyword: t.value, ...loc(t) };
      }
      return makeIdent(t);
    }
    pos += 1;
    return { kind: 'KeywordLiteral', keyword: 'other', ...loc(t) };
  };

  // ---------- Statement & Declaration Parser ----------
  const parseBlock = (): AstBlock => {
    const startTok = peek();
    if (!isPunct('{')) return { kind: 'Block', statements: [], ...loc(startTok) };
    pos += 1;
    const statements: AstStatement[] = [];
    while (pos < len && !isPunct('}')) {
      const before = pos;
      statements.push(parseStatement());
      if (pos === before) pos += 1;
    }
    if (isPunct('}')) pos += 1;
    return { kind: 'Block', statements, ...spanFrom(startTok) };
  };

  const parseVariableDeclarationList = (flag: 'var' | 'let' | 'const'): AstVariableDeclarationList => {
    const startTok = peek();
    const declarations: AstVariableDeclaration[] = [];
    while (pos < len) {
      const dStart = peek();
      if (!dStart) break;
      const name = parseBindingName();
      if (isPunct('!')) pos += 1;
      const type = isPunct(':') ? (pos += 1, parseTypeNode()) : undefined;
      const initializer = isPunct('=') ? (pos += 1, parseAssignExpr(false)) : undefined;
      declarations.push({ kind: 'VariableDeclaration', name, ...(type ? { type } : {}), ...(initializer ? { initializer } : {}), ...spanFrom(dStart) });
      if (isPunct(',')) pos += 1;
      else break;
    }
    return { kind: 'VariableDeclarationList', flag, declarations, ...spanFrom(startTok) };
  };

  const parseImportDeclaration = (startTok: Token): AstImportDeclaration => {
    pos += 1; // 'import'
    if (peek()?.kind === 'string') {
      const moduleSpecifier = makeStr(tokens[pos++]!);
      if ((isIdent('with') || isIdent('assert')) && isPunct('{', 1)) { pos += 1; skipBalancedDelims('{', '}'); }
      consumeSemi();
      return { kind: 'ImportDeclaration', isTypeOnly: false, moduleSpecifier, ...spanFrom(startTok) };
    }
    let isTypeOnly = false;
    if (isIdent('type') && !isIdent('from', 1) && !isPunct(',', 1) && !isPunct('=', 1)) {
      isTypeOnly = true;
      pos += 1;
    }
    let defaultName: AstIdentifier | undefined;
    let namespaceName: AstIdentifier | undefined;
    let namedImports: AstImportSpecifierNode[] | undefined;
    if (peek()?.kind === 'ident' && !isIdent('from')) {
      defaultName = makeIdent(tokens[pos++]!);
      if (isPunct(',')) pos += 1;
    }
    if (isPunct('*') && isIdent('as', 1) && peek(2)?.kind === 'ident') {
      pos += 2;
      namespaceName = makeIdent(tokens[pos++]!);
    } else if (isPunct('{')) {
      pos += 1;
      namedImports = [];
      while (pos < len && !isPunct('}')) {
        const sStart = peek();
        if (!sStart) break;
        if (isIdent('type') && (peek(1)?.kind === 'ident' || peek(1)?.kind === 'string') && !isIdent('as', 1)) pos += 1;
        const firstTok = peek();
        if (firstTok?.kind === 'ident' || firstTok?.kind === 'string') {
          pos += 1;
          const firstId: AstIdentifier = { kind: 'Identifier', text: firstTok.value, start: firstTok.start, end: firstTok.end, line: firstTok.line, column: firstTok.column };
          if (isIdent('as') && peek(1)?.kind === 'ident') {
            pos += 1;
            const localId = makeIdent(tokens[pos++]!);
            namedImports.push({ kind: 'ImportSpecifier', propertyName: firstId, name: localId, ...spanFrom(sStart) });
          } else {
            namedImports.push({ kind: 'ImportSpecifier', name: firstId, ...spanFrom(sStart) });
          }
        } else {
          pos += 1;
        }
        if (isPunct(',')) pos += 1;
        else break;
      }
      if (isPunct('}')) pos += 1;
    }
    let moduleSpecifier: AstStringLiteral | undefined;
    if (isIdent('from') && peek(1)?.kind === 'string') {
      pos += 1;
      moduleSpecifier = makeStr(tokens[pos++]!);
    }
    if ((isIdent('with') || isIdent('assert')) && isPunct('{', 1)) { pos += 1; skipBalancedDelims('{', '}'); }
    consumeSemi();
    return {
      kind: 'ImportDeclaration', isTypeOnly,
      ...(defaultName ? { defaultName } : {}), ...(namespaceName ? { namespaceName } : {}),
      ...(namedImports ? { namedImports } : {}), ...(moduleSpecifier ? { moduleSpecifier } : {}),
      ...spanFrom(startTok),
    };
  };

  const parseExportDeclaration = (startTok: Token): AstStatement => {
    pos += 1; // 'export'
    if (isPunct('=')) {
      pos += 1;
      const expression = parseExpression(true);
      consumeSemi();
      return { kind: 'ExportAssignment', isExportEquals: true, expression, ...spanFrom(startTok) };
    }
    if (isIdent('default')) {
      pos += 1;
      if ((isIdent('async') && isIdent('function', 1)) || isIdent('function')) return parseFunctionDecl(startTok, true, false);
      if (isIdent('abstract') && isIdent('class', 1)) { pos += 1; return parseClassDecl(startTok, true, false); }
      if (isIdent('class')) return parseClassDecl(startTok, true, false);
      if (isIdent('interface')) return parseInterfaceDecl(startTok, true, false);
      const expression = parseExpression(true);
      consumeSemi();
      return { kind: 'ExportAssignment', isExportEquals: false, expression, ...spanFrom(startTok) };
    }
    if (isPunct('*')) {
      pos += 1;
      let namespaceExport: AstIdentifier | undefined;
      if (isIdent('as') && peek(1)?.kind === 'ident') { pos += 1; namespaceExport = makeIdent(tokens[pos++]!); }
      let moduleSpecifier: AstStringLiteral | undefined;
      if (isIdent('from') && peek(1)?.kind === 'string') { pos += 1; moduleSpecifier = makeStr(tokens[pos++]!); }
      if ((isIdent('with') || isIdent('assert')) && isPunct('{', 1)) { pos += 1; skipBalancedDelims('{', '}'); }
      consumeSemi();
      return { kind: 'ExportDeclaration', isTypeOnly: false, ...(namespaceExport ? { namespaceExport } : {}), ...(moduleSpecifier ? { moduleSpecifier } : {}), ...spanFrom(startTok) };
    }
    if (isPunct('{') || (isIdent('type') && (isPunct('{', 1) || isPunct('*', 1)))) {
      const isTypeOnly = isIdent('type');
      if (isTypeOnly) pos += 1;
      if (isPunct('*')) {
        pos += 1;
        let namespaceExport: AstIdentifier | undefined;
        if (isIdent('as') && peek(1)?.kind === 'ident') { pos += 1; namespaceExport = makeIdent(tokens[pos++]!); }
        let moduleSpecifier: AstStringLiteral | undefined;
        if (isIdent('from') && peek(1)?.kind === 'string') { pos += 1; moduleSpecifier = makeStr(tokens[pos++]!); }
        consumeSemi();
        return { kind: 'ExportDeclaration', isTypeOnly, ...(namespaceExport ? { namespaceExport } : {}), ...(moduleSpecifier ? { moduleSpecifier } : {}), ...spanFrom(startTok) };
      }
      pos += 1;
      const exportClause: AstExportSpecifierNode[] = [];
      while (pos < len && !isPunct('}')) {
        const sStart = peek();
        if (!sStart) break;
        if (isIdent('type') && (peek(1)?.kind === 'ident' || peek(1)?.kind === 'string') && !isIdent('as', 1)) pos += 1;
        const firstTok = peek();
        if (firstTok?.kind === 'ident' || firstTok?.kind === 'string') {
          pos += 1;
          const firstId: AstIdentifier = { kind: 'Identifier', text: firstTok.value, start: firstTok.start, end: firstTok.end, line: firstTok.line, column: firstTok.column };
          if (isIdent('as') && (peek(1)?.kind === 'ident' || peek(1)?.kind === 'string')) {
            pos += 1;
            const eTok = tokens[pos++]!;
            exportClause.push({ kind: 'ExportSpecifier', propertyName: firstId, name: { kind: 'Identifier', text: eTok.value, start: eTok.start, end: eTok.end, line: eTok.line, column: eTok.column }, ...spanFrom(sStart) });
          } else {
            exportClause.push({ kind: 'ExportSpecifier', name: firstId, ...spanFrom(sStart) });
          }
        } else pos += 1;
        if (isPunct(',')) pos += 1; else break;
      }
      if (isPunct('}')) pos += 1;
      let moduleSpecifier: AstStringLiteral | undefined;
      if (isIdent('from') && peek(1)?.kind === 'string') { pos += 1; moduleSpecifier = makeStr(tokens[pos++]!); }
      if ((isIdent('with') || isIdent('assert')) && isPunct('{', 1)) { pos += 1; skipBalancedDelims('{', '}'); }
      consumeSemi();
      return { kind: 'ExportDeclaration', isTypeOnly, exportClause, ...(moduleSpecifier ? { moduleSpecifier } : {}), ...spanFrom(startTok) };
    }
    return parseDeclarationOrStatement(startTok, true, false);
  };

  const parseFunctionDecl = (startTok: Token, isExport: boolean, isDeclare: boolean): AstFunctionDeclaration => {
    if (isIdent('async')) pos += 1;
    if (isIdent('function')) pos += 1;
    if (isPunct('*')) pos += 1;
    const name = peek()?.kind === 'ident' ? makeIdent(tokens[pos++]!) : undefined;
    if (isPunct('<')) skipTypeParams();
    const parameters = parseParameters();
    const returnType = isPunct(':') ? (pos += 1, parseTypeNode()) : undefined;
    const body = isPunct('{') ? parseBlock() : undefined;
    if (!body) consumeSemi();
    return { kind: 'FunctionDeclaration', isExport, isDeclare, ...(name ? { name } : {}), parameters, ...(returnType ? { returnType } : {}), ...(body ? { body } : {}), ...spanFrom(startTok) };
  };

  const parseClassDecl = (startTok: Token, isExport: boolean, isDeclare: boolean): AstClassDeclaration => {
    if (isIdent('abstract')) pos += 1;
    if (isIdent('class')) pos += 1;
    const name = peek()?.kind === 'ident' && !isIdent('extends') && !isIdent('implements') ? makeIdent(tokens[pos++]!) : undefined;
    if (isPunct('<')) skipTypeParams();
    while (pos < len && !isPunct('{') && !isPunct(';')) pos += 1;
    const members = isPunct('{') ? parseClassMembers() : [];
    if (!isPunct('{')) consumeSemi();
    return { kind: 'ClassDeclaration', isExport, isDeclare, ...(name ? { name } : {}), members, ...spanFrom(startTok) };
  };

  const parseInterfaceDecl = (startTok: Token, isExport: boolean, isDeclare: boolean): AstInterfaceDeclaration => {
    pos += 1; // 'interface'
    const name = peek()?.kind === 'ident' ? makeIdent(tokens[pos++]!) : { kind: 'Identifier' as const, text: '', ...loc(startTok) };
    if (isPunct('<')) skipTypeParams();
    const heritageTypes: AstExpression[] = [];
    if (isIdent('extends')) {
      pos += 1;
      while (pos < len && !isPunct('{')) {
        if (peek()?.kind === 'ident') {
          let h: AstExpression = makeIdent(tokens[pos++]!);
          while (isPunct('.') && peek(1)?.kind === 'ident') {
            pos += 1;
            const r = makeIdent(tokens[pos++]!);
            h = { kind: 'PropertyAccessExpression', expression: h, name: r, start: h.start, end: r.end, line: h.line, column: h.column };
          }
          if (isPunct('<')) skipTypeParams();
          heritageTypes.push(h);
        } else pos += 1;
        if (isPunct(',')) pos += 1; else break;
      }
    }
    const members = isPunct('{') ? parseTypeLiteralMembers() : [];
    return { kind: 'InterfaceDeclaration', isExport, isDeclare, name, heritageTypes, members, ...spanFrom(startTok) };
  };

  const parseTypeAliasDecl = (startTok: Token, isExport: boolean, isDeclare: boolean): AstTypeAliasDeclaration => {
    pos += 1; // 'type'
    const name = peek()?.kind === 'ident' ? makeIdent(tokens[pos++]!) : { kind: 'Identifier' as const, text: '', ...loc(startTok) };
    if (isPunct('<')) skipTypeParams();
    if (isPunct('=')) pos += 1;
    const type = parseTypeNode();
    consumeSemi();
    return { kind: 'TypeAliasDeclaration', isExport, isDeclare, name, type, ...spanFrom(startTok) };
  };

  const parseDeclarationOrStatement = (startTok: Token, isExport: boolean, isDeclare: boolean): AstStatement => {
    if (isIdent('declare')) {
      pos += 1;
      isDeclare = true;
    }
    if (isIdent('import') && peek(1)?.kind === 'ident' && isPunct('=', 2)) {
      const isTypeOnly = isIdent('type', 1) && peek(2)?.kind === 'ident' && isPunct('=', 3);
      pos += isTypeOnly ? 2 : 1;
      const name = makeIdent(tokens[pos++]!);
      pos += 1; // '='
      let moduleSpecifier: AstStringLiteral | undefined;
      if (isIdent('require') && isPunct('(', 1) && peek(2)?.kind === 'string') {
        moduleSpecifier = makeStr(tokens[pos + 2]!);
        pos += 3;
        if (isPunct(')')) pos += 1;
      } else {
        parseEntityName();
      }
      consumeSemi();
      return { kind: 'ImportEqualsDeclaration', isExport, isTypeOnly, name, ...(moduleSpecifier ? { moduleSpecifier } : {}), ...spanFrom(startTok) };
    }
    if (isIdent('import') && isIdent('type', 1) && peek(2)?.kind === 'ident' && isPunct('=', 3)) {
      pos += 2;
      const name = makeIdent(tokens[pos++]!);
      pos += 1;
      let moduleSpecifier: AstStringLiteral | undefined;
      if (isIdent('require') && isPunct('(', 1) && peek(2)?.kind === 'string') {
        moduleSpecifier = makeStr(tokens[pos + 2]!);
        pos += 3;
        if (isPunct(')')) pos += 1;
      } else parseEntityName();
      consumeSemi();
      return { kind: 'ImportEqualsDeclaration', isExport, isTypeOnly: true, name, ...(moduleSpecifier ? { moduleSpecifier } : {}), ...spanFrom(startTok) };
    }
    if (isIdent('const') || isIdent('let') || isIdent('var') || isIdent('using') || (isIdent('await') && isIdent('using', 1))) {
      if (isIdent('const') && isIdent('enum', 1) && peek(2)?.kind === 'ident') {
        pos += 2;
        const name = makeIdent(tokens[pos++]!);
        if (isPunct('{')) skipBalancedDelims('{', '}');
        return { kind: 'EnumDeclaration', isExport, isDeclare, name, ...spanFrom(startTok) };
      }
      if (isIdent('await')) pos += 1;
      const kw = tokens[pos++]!.value;
      const flag = kw === 'var' ? 'var' : kw === 'let' ? 'let' : 'const';
      const declarationList = parseVariableDeclarationList(flag);
      consumeSemi();
      return { kind: 'VariableStatement', isExport, isDeclare, declarationList, ...spanFrom(startTok) };
    }
    if ((isIdent('async') && isIdent('function', 1)) || isIdent('function')) {
      return parseFunctionDecl(startTok, isExport, isDeclare);
    }
    if ((isIdent('abstract') && isIdent('class', 1)) || isIdent('class')) {
      return parseClassDecl(startTok, isExport, isDeclare);
    }
    if (isIdent('interface') && peek(1)?.kind === 'ident' && (isPunct('{', 2) || isPunct('<', 2) || isIdent('extends', 2))) {
      return parseInterfaceDecl(startTok, isExport, isDeclare);
    }
    if (isIdent('type') && peek(1)?.kind === 'ident' && (isPunct('=', 2) || isPunct('<', 2))) {
      return parseTypeAliasDecl(startTok, isExport, isDeclare);
    }
    if (isIdent('enum') && peek(1)?.kind === 'ident' && isPunct('{', 2)) {
      pos += 1;
      const name = makeIdent(tokens[pos++]!);
      if (isPunct('{')) skipBalancedDelims('{', '}');
      return { kind: 'EnumDeclaration', isExport, isDeclare, name, ...spanFrom(startTok) };
    }
    if ((isIdent('namespace') || isIdent('module')) && (peek(1)?.kind === 'ident' || peek(1)?.kind === 'string')) {
      if (peek(1)?.kind === 'ident' && (isPunct('{', 2) || isPunct('.', 2))) {
        pos += 1;
        const name = makeIdent(tokens[pos++]!);
        while (isPunct('.') && peek(1)?.kind === 'ident') pos += 2;
        const body = isPunct('{') ? parseBlock() : undefined;
        return { kind: 'ModuleDeclaration', isExport, isDeclare, name, ...(body ? { body } : {}), ...spanFrom(startTok) };
      }
      if (peek(1)?.kind === 'string') {
        pos += 1;
        const name = makeStr(tokens[pos++]!);
        const body = isPunct('{') ? parseBlock() : (consumeSemi(), undefined);
        return { kind: 'ModuleDeclaration', isExport, isDeclare, name, ...(body ? { body } : {}), ...spanFrom(startTok) };
      }
    }
    if (isDeclare && isIdent('global') && isPunct('{', 1)) {
      const name = makeIdent(tokens[pos++]!);
      const body = parseBlock();
      return { kind: 'ModuleDeclaration', isExport, isDeclare, name, body, ...spanFrom(startTok) };
    }
    const expression = parseExpression(true);
    consumeSemi();
    return { kind: 'ExpressionStatement', expression, ...spanFrom(startTok) };
  };

  const parseStatement = (): AstStatement => {
    const t = peek();
    if (!t) return { kind: 'EmptyStatement', ...loc(t) };
    if (isPunct(';')) { pos += 1; return { kind: 'EmptyStatement', ...loc(t) }; }
    if (isPunct('{')) return parseBlock();
    if (isIdent('import') && !isPunct('(', 1) && !isPunct('.', 1)) {
      if (peek(1)?.kind === 'ident' && (isPunct('=', 2) || (isIdent('type', 1) && peek(2)?.kind === 'ident' && isPunct('=', 3)))) {
        return parseDeclarationOrStatement(t, false, false);
      }
      return parseImportDeclaration(t);
    }
    if (isIdent('export')) return parseExportDeclaration(t);
    if (isIdent('if')) {
      pos += 1;
      if (isPunct('(')) pos += 1;
      const expression = parseExpression(true);
      if (isPunct(')')) pos += 1;
      const thenStatement = parseStatement();
      const elseStatement = isIdent('else') ? (pos += 1, parseStatement()) : undefined;
      return { kind: 'IfStatement', expression, thenStatement, ...(elseStatement ? { elseStatement } : {}), ...spanFrom(t) };
    }
    if (isIdent('switch')) {
      pos += 1;
      if (isPunct('(')) pos += 1;
      const expression = parseExpression(true);
      if (isPunct(')')) pos += 1;
      const clauses: (AstCaseClause | AstDefaultClause)[] = [];
      if (isPunct('{')) {
        pos += 1;
        while (pos < len && !isPunct('}')) {
          const cTok = peek();
          if (isIdent('case')) {
            pos += 1;
            const cExpr = parseExpression(true);
            if (isPunct(':')) pos += 1;
            const stmts: AstStatement[] = [];
            while (pos < len && !isPunct('}') && !isIdent('case') && !isIdent('default')) {
              const b = pos;
              stmts.push(parseStatement());
              if (pos === b) pos += 1;
            }
            clauses.push({ kind: 'CaseClause', expression: cExpr, statements: stmts, ...spanFrom(cTok) });
          } else if (isIdent('default')) {
            pos += 1;
            if (isPunct(':')) pos += 1;
            const stmts: AstStatement[] = [];
            while (pos < len && !isPunct('}') && !isIdent('case') && !isIdent('default')) {
              const b = pos;
              stmts.push(parseStatement());
              if (pos === b) pos += 1;
            }
            clauses.push({ kind: 'DefaultClause', statements: stmts, ...spanFrom(cTok) });
          } else {
            pos += 1;
          }
        }
        if (isPunct('}')) pos += 1;
      }
      return { kind: 'SwitchStatement', expression, clauses, ...spanFrom(t) };
    }
    if (isIdent('for')) {
      pos += 1;
      const isAwait = isIdent('await');
      if (isAwait) pos += 1;
      if (isPunct('(')) pos += 1;
      let initializer: AstVariableDeclarationList | AstExpression | undefined;
      if (!isPunct(';')) {
        if (isIdent('var') || isIdent('let') || isIdent('const')) {
          const kw = tokens[pos++]!.value as 'var' | 'let' | 'const';
          const listStart = peek();
          const name = parseBindingName();
          if (isPunct('!')) pos += 1;
          const type = isPunct(':') ? (pos += 1, parseTypeNode()) : undefined;
          if (isIdent('of') || isIdent('in')) {
            const isOf = isIdent('of');
            pos += 1;
            const rhs = parseExpression(true);
            if (isPunct(')')) pos += 1;
            const statement = parseStatement();
            const list: AstVariableDeclarationList = {
              kind: 'VariableDeclarationList', flag: kw,
              declarations: [{ kind: 'VariableDeclaration', name, ...(type ? { type } : {}), ...spanFrom(listStart, tokens[pos - 1]) }],
              ...spanFrom(listStart),
            };
            return isOf
              ? { kind: 'ForOfStatement', await: isAwait, initializer: list, expression: rhs, statement, ...spanFrom(t) }
              : { kind: 'ForInStatement', initializer: list, expression: rhs, statement, ...spanFrom(t) };
          }
          const declarations: AstVariableDeclaration[] = [];
          const init0 = isPunct('=') ? (pos += 1, parseAssignExpr(false)) : undefined;
          declarations.push({ kind: 'VariableDeclaration', name, ...(type ? { type } : {}), ...(init0 ? { initializer: init0 } : {}), ...spanFrom(listStart) });
          while (isPunct(',')) {
            pos += 1;
            const dStart = peek();
            const dn = parseBindingName();
            const dt = isPunct(':') ? (pos += 1, parseTypeNode()) : undefined;
            const di = isPunct('=') ? (pos += 1, parseAssignExpr(false)) : undefined;
            declarations.push({ kind: 'VariableDeclaration', name: dn, ...(dt ? { type: dt } : {}), ...(di ? { initializer: di } : {}), ...spanFrom(dStart) });
          }
          initializer = { kind: 'VariableDeclarationList', flag: kw, declarations, ...spanFrom(listStart) };
        } else {
          const expr = parseAssignExpr(true);
          if (isIdent('of') || isIdent('in')) {
            const isOf = isIdent('of');
            pos += 1;
            const rhs = parseExpression(true);
            if (isPunct(')')) pos += 1;
            const statement = parseStatement();
            return isOf
              ? { kind: 'ForOfStatement', await: isAwait, initializer: expr, expression: rhs, statement, ...spanFrom(t) }
              : { kind: 'ForInStatement', initializer: expr, expression: rhs, statement, ...spanFrom(t) };
          }
          if (isPunct(',')) {
            let acc: AstExpression = expr;
            while (isPunct(',')) { pos += 1; acc = { kind: 'BinaryExpression', operator: ',', left: acc, right: parseAssignExpr(true), ...spanFrom(t) }; }
            initializer = acc;
          } else {
            initializer = expr;
          }
        }
      }
      if (isPunct(';')) pos += 1;
      const condition = !isPunct(';') ? parseExpression(true) : undefined;
      if (isPunct(';')) pos += 1;
      const incrementor = !isPunct(')') ? parseExpression(true) : undefined;
      if (isPunct(')')) pos += 1;
      const statement = parseStatement();
      return { kind: 'ForStatement', ...(initializer ? { initializer } : {}), ...(condition ? { condition } : {}), ...(incrementor ? { incrementor } : {}), statement, ...spanFrom(t) };
    }
    if (isIdent('while')) {
      pos += 1;
      if (isPunct('(')) pos += 1;
      const expression = parseExpression(true);
      if (isPunct(')')) pos += 1;
      const statement = parseStatement();
      return { kind: 'WhileStatement', expression, statement, ...spanFrom(t) };
    }
    if (isIdent('do')) {
      pos += 1;
      const statement = parseStatement();
      if (isIdent('while')) pos += 1;
      if (isPunct('(')) pos += 1;
      const expression = parseExpression(true);
      if (isPunct(')')) pos += 1;
      consumeSemi();
      return { kind: 'DoStatement', statement, expression, ...spanFrom(t) };
    }
    if (isIdent('try')) {
      pos += 1;
      const tryBlock = parseBlock();
      let catchClause: AstCatchClause | undefined;
      if (isIdent('catch')) {
        const cTok = tokens[pos++]!;
        let variableDeclaration: AstVariableDeclaration | undefined;
        if (isPunct('(')) {
          pos += 1;
          const vTok = peek();
          if (vTok && !isPunct(')')) {
            const name = parseBindingName();
            const type = isPunct(':') ? (pos += 1, parseTypeNode()) : undefined;
            variableDeclaration = { kind: 'VariableDeclaration', name, ...(type ? { type } : {}), ...spanFrom(vTok) };
          }
          if (isPunct(')')) pos += 1;
        }
        const block = parseBlock();
        catchClause = { kind: 'CatchClause', ...(variableDeclaration ? { variableDeclaration } : {}), block, ...spanFrom(cTok) };
      }
      const finallyBlock = isIdent('finally') ? (pos += 1, parseBlock()) : undefined;
      return { kind: 'TryStatement', tryBlock, ...(catchClause ? { catchClause } : {}), ...(finallyBlock ? { finallyBlock } : {}), ...spanFrom(t) };
    }
    if (isIdent('with')) {
      pos += 1;
      if (isPunct('(')) pos += 1;
      const expression = parseExpression(true);
      if (isPunct(')')) pos += 1;
      return { kind: 'WithStatement', expression, statement: parseStatement(), ...spanFrom(t) };
    }
    if (isIdent('return')) {
      pos += 1;
      const expression = canTerminateStmt(t) ? undefined : parseExpression(true);
      consumeSemi();
      return { kind: 'ReturnStatement', ...(expression ? { expression } : {}), ...spanFrom(t) };
    }
    if (isIdent('throw')) {
      pos += 1;
      const expression = canTerminateStmt(t) ? undefined : parseExpression(true);
      consumeSemi();
      return { kind: 'ThrowStatement', ...(expression ? { expression } : {}), ...spanFrom(t) };
    }
    if (isIdent('break') || isIdent('continue')) {
      const isBreak = isIdent('break');
      pos += 1;
      const next = peek();
      const label = next?.kind === 'ident' && next.line === t.line ? makeIdent(tokens[pos++]!) : undefined;
      consumeSemi();
      return isBreak
        ? { kind: 'BreakStatement', ...(label ? { label } : {}), ...spanFrom(t) }
        : { kind: 'ContinueStatement', ...(label ? { label } : {}), ...spanFrom(t) };
    }
    if (isIdent('debugger')) { pos += 1; consumeSemi(); return { kind: 'EmptyStatement', ...spanFrom(t) }; }
    if (t.kind === 'ident' && isPunct(':', 1)) {
      pos += 2;
      return { kind: 'LabeledStatement', label: makeIdent(t), statement: parseStatement(), ...spanFrom(t) };
    }
    return parseDeclarationOrStatement(t, false, false);
  };

  const statements: AstStatement[] = [];
  while (!atEof()) {
    const before = pos;
    statements.push(parseStatement());
    if (pos === before) pos += 1;
  }
  const sourceFile: AstSourceFile = {
    kind: 'SourceFile',
    fileName,
    text,
    statements,
    start: 0,
    end: text.length,
    line: 1,
    column: 1,
  };
  if (withParentLinks) linkParents(sourceFile, undefined);
  return sourceFile;
}

// ---------- Shared AST Helpers for Boundary Checks ----------

export function bindingNamesFromAst(name: AstBindingName): string[] {
  if (name.kind === 'Identifier') return name.text ? [name.text] : [];
  if (name.kind === 'ObjectBindingPattern') return name.elements.flatMap((el) => bindingNamesFromAst(el.name));
  if (name.kind === 'ArrayBindingPattern') return name.elements.flatMap((el) => el.kind === 'OmittedExpression' ? [] : bindingNamesFromAst(el.name));
  return [];
}

export function declarationNamesFromAst(node: AstNode): string[] {
  if (node.kind === 'VariableDeclaration') return bindingNamesFromAst(node.name);
  if (
    node.kind === 'FunctionDeclaration' ||
    node.kind === 'ClassDeclaration' ||
    node.kind === 'InterfaceDeclaration' ||
    node.kind === 'TypeAliasDeclaration' ||
    node.kind === 'EnumDeclaration'
  ) {
    return node.name?.text ? [node.name.text] : [];
  }
  if (node.kind === 'MethodDeclaration') {
    if (node.name.kind === 'Identifier' || node.name.kind === 'StringLiteral') return [node.name.text];
    return [node.parent ? '' : ''].filter(Boolean);
  }
  return [];
}

export function callNameFromAst(node: AstExpression): string | null {
  if (node.kind === 'Identifier') return node.text;
  if (node.kind === 'KeywordLiteral' && node.keyword === 'import') return 'import';
  if (node.kind !== 'PropertyAccessExpression') return null;
  const receiver = callNameFromAst(node.expression);
  return receiver ? `${receiver}.${node.name.text}` : node.name.text;
}

export function astImportSpecifier(node: AstNode): string | null {
  if ((node.kind === 'ImportDeclaration' || node.kind === 'ExportDeclaration') && node.moduleSpecifier) {
    return node.moduleSpecifier.text;
  }
  if (node.kind === 'ImportEqualsDeclaration' && node.moduleSpecifier) {
    return node.moduleSpecifier.text;
  }
  return null;
}

function isAssignedAstIdentifier(identifier: AstIdentifier): boolean {
  let target: AstNode = identifier;
  while (target.parent) {
    const parent: AstNode = target.parent;
    if (parent.kind === 'PropertyAssignment') {
      if (parent.initializer !== target) return false;
      target = parent;
      continue;
    }
    if (parent.kind === 'BinaryExpression') {
      return parent.left === target && ASSIGNMENT_OPS.has(parent.operator);
    }
    if (parent.kind === 'PrefixUnaryExpression' || parent.kind === 'PostfixUnaryExpression') {
      return parent.operator === '++' || parent.operator === '--';
    }
    if (parent.kind === 'ForInStatement' || parent.kind === 'ForOfStatement') {
      return parent.initializer === target;
    }
    if (
      parent.kind === 'ParenthesizedExpression' ||
      parent.kind === 'ArrayLiteralExpression' ||
      parent.kind === 'ObjectLiteralExpression' ||
      parent.kind === 'SpreadElement' ||
      parent.kind === 'SpreadAssignment' ||
      parent.kind === 'ShorthandPropertyAssignment' ||
      parent.kind === 'NonNullExpression'
    ) {
      target = parent;
      continue;
    }
    return false;
  }
  return false;
}

function resolveTopLevelConstBinding(scopeNode: AstNode, name: string): AstVariableDeclaration | null {
  let crossedFn = false;
  for (let cur: AstNode | undefined = scopeNode; cur; cur = cur.parent) {
    if (cur.kind === 'FunctionDeclaration' || cur.kind === 'FunctionExpression' || cur.kind === 'ArrowFunction' || cur.kind === 'MethodDeclaration') {
      for (const p of cur.parameters) {
        if (bindingNamesFromAst(p.name).includes(name)) return null;
      }
      if (cur.kind === 'FunctionExpression' && cur.name?.text === name) return null;
      crossedFn = true;
    }
    if (cur.kind === 'CatchClause' && cur.variableDeclaration && bindingNamesFromAst(cur.variableDeclaration.name).includes(name)) return null;
    if ((cur.kind === 'ForStatement' || cur.kind === 'ForInStatement' || cur.kind === 'ForOfStatement')
      && cur.initializer && cur.initializer.kind === 'VariableDeclarationList' && cur.initializer.flag !== 'var') {
      for (const d of cur.initializer.declarations) if (bindingNamesFromAst(d.name).includes(name)) return null;
    }
    if (cur.kind === 'Block' || cur.kind === 'CaseClause' || cur.kind === 'DefaultClause' || cur.kind === 'SourceFile') {
      const stmts = cur.statements;
      for (const s of stmts) {
        if (s.kind === 'VariableStatement' && s.declarationList.flag !== 'var') {
          for (const d of s.declarationList.declarations) {
            if (bindingNamesFromAst(d.name).includes(name)) {
              return cur.kind === 'SourceFile' && s.declarationList.flag === 'const' ? d : null;
            }
          }
        } else if ((s.kind === 'FunctionDeclaration' || s.kind === 'ClassDeclaration' || s.kind === 'EnumDeclaration') && s.name?.text === name) {
          return null;
        } else if (s.kind === 'ImportDeclaration') {
          if (s.defaultName?.text === name || s.namespaceName?.text === name || s.namedImports?.some((el) => el.name.text === name)) return null;
        } else if (s.kind === 'ImportEqualsDeclaration' && s.name.text === name) {
          return null;
        }
      }
    }
    // Check hoisted `var` in enclosing function/source
    if (cur.kind === 'FunctionDeclaration' || cur.kind === 'FunctionExpression' || cur.kind === 'ArrowFunction' || cur.kind === 'MethodDeclaration' || cur.kind === 'SourceFile') {
      let hasHoistedVar = false;
      const walkVar = (n: AstNode): void => {
        if (hasHoistedVar) return;
        if (n !== cur && (n.kind === 'FunctionDeclaration' || n.kind === 'FunctionExpression' || n.kind === 'ArrowFunction' || n.kind === 'MethodDeclaration')) return;
        if (n.kind === 'VariableDeclaration' && n.parent?.kind === 'VariableDeclarationList' && n.parent.flag === 'var') {
          if (bindingNamesFromAst(n.name).includes(name)) { hasHoistedVar = true; return; }
        }
        forEachChild(n, walkVar);
      };
      walkVar(cur);
      if (hasHoistedVar) return null;
    }
    void crossedFn;
  }
  return null;
}

export interface AstModuleReference {
  readonly node: AstNode;
  readonly specifier: string;
  readonly kind: ImportReferenceKind;
}

export interface AstModuleReferences {
  readonly resolved: readonly AstModuleReference[];
  readonly unresolvedLoads: readonly AstCallExpression[];
}

export function collectAstModuleReferences(source: AstSourceFile): AstModuleReferences {
  const resolved: AstModuleReference[] = [];
  const unresolvedLoads: AstCallExpression[] = [];

  const topConstCandidates = new Map<AstVariableDeclaration, string>();
  const topConstCountByName = new Map<string, number>();
  for (const stmt of source.statements) {
    if (stmt.kind !== 'VariableStatement' || stmt.declarationList.flag !== 'const') continue;
    for (const decl of stmt.declarationList.declarations) {
      if (decl.name.kind === 'Identifier') {
        topConstCountByName.set(decl.name.text, (topConstCountByName.get(decl.name.text) ?? 0) + 1);
        if (decl.initializer?.kind === 'StringLiteral') {
          topConstCandidates.set(decl, decl.initializer.text);
        }
      }
    }
  }

  visitAst(source, (node) => {
    const staticSpec = astImportSpecifier(node);
    if (staticSpec !== null) {
      const isTypeOnly = (node.kind === 'ImportDeclaration' || node.kind === 'ExportDeclaration' || node.kind === 'ImportEqualsDeclaration') && node.isTypeOnly;
      resolved.push({ node, specifier: staticSpec, kind: isTypeOnly ? 'type-import' : 'import-statement' });
      return;
    }
    if (node.kind === 'ImportTypeNode') {
      if (node.argument.kind === 'LiteralTypeNode' && node.argument.literal.kind === 'StringLiteral') {
        resolved.push({ node, specifier: node.argument.literal.text, kind: 'type-import' });
      }
      return;
    }
    if (node.kind !== 'CallExpression') return;
    const isDynamicImport = node.expression.kind === 'KeywordLiteral' && node.expression.keyword === 'import';
    const isRequire = node.expression.kind === 'Identifier' && node.expression.text === 'require';
    if (!isDynamicImport && !isRequire) return;
    const arg = node.arguments[0];
    if (arg && arg.kind === 'StringLiteral' && node.arguments.length === 1) {
      resolved.push({ node, specifier: arg.text, kind: isDynamicImport ? 'dynamic-import' : 'require-call' });
    } else if (arg && arg.kind === 'StringLiteral' && isRequire) {
      resolved.push({ node, specifier: arg.text, kind: 'require-call' });
    } else {
      unresolvedLoads.push(node);
    }
  });

  if (unresolvedLoads.length === 0 || topConstCandidates.size === 0) {
    return { resolved, unresolvedLoads };
  }

  // Check if any top-level const candidate is written anywhere via its own lexical binding.
  const candidateNames = new Set([...topConstCandidates.keys()].map((d) => (d.name as AstIdentifier).text));
  const writtenDecls = new Set<AstVariableDeclaration>();
  visitAst(source, (node) => {
    if (node.kind === 'Identifier' && candidateNames.has(node.text) && isAssignedAstIdentifier(node)) {
      const bound = resolveTopLevelConstBinding(node, node.text);
      if (bound) writtenDecls.add(bound);
    }
  });

  const stillUnresolved: AstCallExpression[] = [];
  for (const call of unresolvedLoads) {
    const isDynamicImport = call.expression.kind === 'KeywordLiteral' && call.expression.keyword === 'import';
    const arg = call.arguments[0];
    if (isDynamicImport && call.arguments.length === 1 && arg?.kind === 'Identifier') {
      const bound = resolveTopLevelConstBinding(call, arg.text);
      if (bound && !writtenDecls.has(bound) && topConstCountByName.get(arg.text) === 1) {
        const spec = topConstCandidates.get(bound);
        if (spec !== undefined) {
          resolved.push({ node: call, specifier: spec, kind: 'dynamic-import' });
          continue;
        }
      }
    }
    stillUnresolved.push(call);
  }

  return { resolved, unresolvedLoads: stillUnresolved };
}
