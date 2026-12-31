/**
 * Position conversion between the `por` compiler's diagnostics and LSP.
 *
 * src/lexer.c loc_at() counts 1-based lines and 1-based *byte* columns;
 * LSP uses 0-based lines and 0-based UTF-16 code-unit columns. The shared
 * lexer already produces 0-based UTF-16 positions for the same token rules,
 * so no compiler parser logic is duplicated here.
 */

import { Range, Position } from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { Token, tokenize } from './lexer';
import { utf16Column } from '../server/apiBridge';

/** 1-based compiler line/byte-column → 0-based UTF-16 LSP position. */
export function compilerPosition(lineText: string, line1: number, col1: number): Position {
  const line = Number.isFinite(line1) ? Math.max(0, Math.floor(line1) - 1) : 0;
  const byteCol = Number.isFinite(col1) ? Math.max(0, Math.floor(col1) - 1) : 0;
  const maxChar = lineText.replace(/\r$/, '').length;
  return Position.create(line, Math.min(utf16Column(lineText, byteCol), maxChar));
}

/**
 * Build a diagnostic range for a compiler diagnostic. When the converted
 * position matches the start of a token from the shared lexer, the range
 * spans that token; otherwise it spans one code point clamped to the line.
 */
export function compilerDiagnosticRange(
  text: string,
  line1: number,
  col1: number,
  tokens?: Token[],
): Range {
  const lines = text.split('\n');
  const requestedLine = Number.isFinite(line1) ? Math.max(0, Math.floor(line1) - 1) : 0;
  // The compiler can report EOF on the line after a file without a final
  // newline. LSP positions must still be within the actual document, so map
  // that position to the end of the last line instead of returning a new line.
  const line = Math.min(requestedLine, lines.length - 1);
  const lineText = lines[line] ?? '';
  const maxChar = lineText.replace(/\r$/, '').length;
  const start = requestedLine >= lines.length
    ? Position.create(line, maxChar)
    : compilerPosition(lineText, line + 1, col1);
  const toks = tokens ?? tokenize(text);
  const tok = toks.find((t) => t.kind !== 'eof' && t.line === start.line && t.col === start.character);
  if (tok && tok.start < text.length) {
    const doc = TextDocument.create('', 'pooria', 0, text);
    return Range.create(doc.positionAt(tok.start), doc.positionAt(Math.min(tok.end, text.length)));
  }
  return Range.create(
    start,
    Position.create(start.line, Math.min(start.character + 1, lineText.replace(/\r$/, '').length)),
  );
}
