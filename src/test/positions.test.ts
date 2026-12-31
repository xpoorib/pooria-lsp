import * as assert from 'assert';
import { compilerPosition, compilerDiagnosticRange } from '../shared/positions';
import { tokenize } from '../shared/lexer';
import { semanticTokensFull, SEMANTIC_TOKEN_TYPES } from '../shared/semanticTokens';
import { analyze } from '../shared/analyzer';
import { WorkspaceIndex } from '../shared/workspaceIndex';

describe('compiler diagnostic position conversion', () => {
  it('converts 1-based byte columns to 0-based UTF-16 positions', () => {
    // `é` is 2 UTF-8 bytes / 1 UTF-16 unit; `🙂` is 4 bytes / 2 units.
    const line = 'let s be "héllo 🙂" + undefined_name.';
    assert.strictEqual(compilerPosition(line, 1, 1).character, 0);
    assert.strictEqual(compilerPosition(line, 1, 40).character, 36); // `.` at end
    assert.strictEqual(compilerPosition(line, 1, 18).character, 16); // 🙂 start
    assert.strictEqual(compilerPosition(line, 1, 19).character, 16); // inside 🙂 → no split
    assert.strictEqual(compilerPosition(line, 1, 22).character, 18); // after 🙂
    assert.strictEqual(compilerPosition(line, 1, 41).character, 37); // past EOL → clamped
  });

  it('clamps out-of-range and zero columns safely', () => {
    assert.deepStrictEqual(compilerPosition('abc', 0, 0), { line: 0, character: 0 });
    assert.deepStrictEqual(compilerPosition('abc', 5, 999), { line: 4, character: 3 });
    assert.deepStrictEqual(compilerPosition('abc\r', 1, 4), { line: 0, character: 3 });
  });

  it('clamps compiler EOF locations to the actual document bounds', () => {
    const withoutNewline = 'function f(';
    assert.deepStrictEqual(compilerDiagnosticRange(withoutNewline, 2, 1), {
      start: { line: 0, character: withoutNewline.length },
      end: { line: 0, character: withoutNewline.length },
    });
    const withNewline = 'function f(\n';
    assert.deepStrictEqual(compilerDiagnosticRange(withNewline, 2, 1), {
      start: { line: 1, character: 0 },
      end: { line: 1, character: 0 },
    });
  });

  it('snaps compiler columns to shared-lexer token ranges', () => {
    const text = 'let x be "héllo 🙂".\nprint(s + undefined_name).\n';
    const r = compilerDiagnosticRange(text, 2, 25);
    assert.deepStrictEqual(r.start, { line: 1, character: 24 });
    assert.deepStrictEqual(r.end, { line: 1, character: 25 }); // `)` token

    const eq = 'let y be 1 = 2.\n';
    const r2 = compilerDiagnosticRange(eq, 1, 12, tokenize(eq));
    assert.deepStrictEqual(r2.start, { line: 0, character: 11 });
    assert.deepStrictEqual(r2.end, { line: 0, character: 12 }); // `=` token

    const uni = 'let x be "héllo 🙂" + undefined_name.\n';
    const r3 = compilerDiagnosticRange(uni, 1, 40, tokenize(uni));
    assert.deepStrictEqual(r3.start, { line: 0, character: 36 });
    assert.deepStrictEqual(r3.end, { line: 0, character: 37 });
    assert.ok(r3.end.character <= uni.trimEnd().length);
  });
});

describe('semantic tokens encoding', () => {
  it('emits 5-integer tuples with valid relative deltas and no cross-line lengths', () => {
    const uri = 'file:///tmp/sem.pooria';
    const text = 'let s be "line one\nline two".\nprint(to_text(s)).\n';
    const a = analyze(uri, text);
    const data = semanticTokensFull(a, new WorkspaceIndex());
    assert.strictEqual(data.length % 5, 0);
    let line = 0, char = 0;
    const lines = text.split('\n');
    for (let i = 0; i < data.length; i += 5) {
      const [dLine, dStart, len, type, mods] = data.slice(i, i + 5);
      assert.ok(dLine >= 0);
      assert.ok(type >= 0 && type < SEMANTIC_TOKEN_TYPES.length);
      assert.strictEqual(mods, 0);
      line += dLine;
      char = dLine > 0 ? dStart : char + dStart;
      assert.ok(char + len <= lines[line].length, `token within line ${line}`);
    }
    assert.ok(data.length > 0);
  });
});
