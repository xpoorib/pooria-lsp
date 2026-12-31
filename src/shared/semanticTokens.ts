/**
 * Semantic token classification from an Analysis (+ workspace resolution).
 * Returned as flat [deltaLine, deltaStartChar, length, tokenType, ...].
 */

import { Analysis, Occurrence, BUILTIN_TYPES } from './analyzer';
import { WorkspaceIndex, lookupDecl } from './workspaceIndex';

/** Legend order — must match the server's SemanticTokensLegend. */
export const SEMANTIC_TOKEN_TYPES = [
  'namespace', // module
  'type',      // builtin + record types
  'function',  // functions, natives, prelude
  'parameter',
  'variable',
  'property',  // record fields
  'keyword',
  'string',
  'number',
  'comment',
] as const;

type TokType = (typeof SEMANTIC_TOKEN_TYPES)[number];

function typeIndex(t: TokType): number {
  return SEMANTIC_TOKEN_TYPES.indexOf(t);
}

/** Map of absolute offset → semantic token type (from resolutions). */
function occurrenceTypes(a: Analysis, index: WorkspaceIndex): Map<number, TokType> {
  const map = new Map<number, TokType>();
  for (const occ of a.occurrences) {
    const t = classifyOccurrence(a, index, occ);
    if (t) map.set(occ.start, t);
  }
  return map;
}

function classifyOccurrence(
  a: Analysis, index: WorkspaceIndex, occ: Occurrence,
): TokType | null {
  const r = occ.resolved;
  switch (r.kind) {
    case 'prelude':
      return 'function';
    case 'module':
      return 'namespace';
    case 'typeRef':
      return 'type';
    case 'member': {
      const target = index.resolveMember(a, occ);
      if (target?.type === 'symbol') return symKindToken(target.sym.kind);
      if (target?.type === 'stdlib') return symKindToken(target.sym.kind);
      return 'namespace'; // unresolved member after a known module
    }
    case 'symbol': {
      const decl = lookupDecl(a, r.declId) ?? lookupDecl(a, `${a.uri}#${r.declId.split('#')[1]}`);
      if (!decl) return 'variable';
      return decl.kind === 'field' ? 'property' : symKindToken(decl.sym.kind);
    }
    case 'fieldLabel':
    case 'fieldAccess':
      return 'property';
    default:
      return null;
  }
}

function symKindToken(kind: string): TokType {
  switch (kind) {
    case 'function':
    case 'native':
      return 'function';
    case 'record':
      return 'type';
    case 'parameter':
      return 'parameter';
    case 'module':
      return 'namespace';
    case 'field':
      return 'property';
    default:
      return 'variable';
  }
}

/** Full semantic tokens for a document (LSP deltaLine/deltaStart encoding). */
export function semanticTokensFull(a: Analysis, index: WorkspaceIndex): number[] {
  const occMap = occurrenceTypes(a, index);
  const lineLengths = a.text.split('\n').map((l) => l.replace(/\r$/, '').length);
  const data: number[] = [];
  let prevLine = 0;
  let prevChar = 0;

  /**
   * LSP requires deltaStartChar to be relative to the previous token ONLY
   * when both tokens share a line; otherwise it is the absolute column.
   * Tokens spanning multiple lines (multi-line strings) are split per line
   * so `length` never crosses a line boundary.
   */
  const push = (line: number, col: number, length: number, type: TokType): void => {
    const tIdx = typeIndex(type);
    let rem = length;
    let l = line;
    let c = col;
    while (rem > 0 && l < lineLengths.length) {
      const n = Math.min(rem, Math.max(0, lineLengths[l] - c));
      if (n > 0) {
        data.push(l - prevLine, l === prevLine ? c - prevChar : c, n, tIdx, 0);
        prevLine = l;
        prevChar = c + n;
        c += n;
        rem -= n;
      }
      if (rem > 0) {
        l++;
        c = 0;
      }
    }
  };

  for (const t of a.tokens) {
    let type: TokType | null = occMap.get(t.start) ?? null;
    if (!type) {
      switch (t.kind) {
        case 'keyword':
          type = 'keyword';
          break;
        case 'comment':
          type = 'comment';
          break;
        case 'string':
          type = 'string';
          break;
        case 'int':
        case 'float':
          type = 'number';
          break;
        case 'ident':
          if (BUILTIN_TYPES.has(t.text)) type = 'type';
          break;
        default:
          break;
      }
    }
    if (type) push(t.line, t.col, t.end - t.start, type);
  }
  return data;
}
