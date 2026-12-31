#!/usr/bin/env node
/**
 * Test double for the `por` CLI used by LSP integration tests.
 *
 * It emits diagnostics in the exact compiler format
 * (`<file>:<line>:<col>: error: <message>`) with 1-based line and 1-based
 * UTF-8 *byte* column, so that UTF-16 conversion and source-range mapping
 * are exercised deterministically even when the C compiler is not built.
 *
 * Set POR_BIN to the real `por` executable to run the same LSP suite
 * against the actual compiler.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
if (args[0] === 'version') {
  process.stdout.write('pooria 0.1.0\n');
  process.exit(0);
}
if (args[0] !== 'check' || !args[1]) {
  process.stderr.write('pooria: usage: por check <file>\n');
  process.exit(2);
}

const main = args[1];
const seen = new Set();
const diags = [];

function byteColOfOffset(text, offset) {
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
  const lineEnd = text.indexOf('\n', offset);
  const line = text.slice(lineStart, lineEnd < 0 ? undefined : lineEnd);
  const col = offset - lineStart;
  const lineNumber = text.slice(0, lineStart).split('\n').length;
  const byteCol = Buffer.byteLength(line.slice(0, col), 'utf8') + 1;
  return { line: lineNumber, col: byteCol };
}

function check(file) {
  if (seen.has(file)) return;
  seen.add(file);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch { diags.push({ file, line: 1, col: 1, message: `cannot read '${file}'` }); return; }

  // Follow quoted relative imports, like the compiler does.
  const importRe = /\buse\s+"([^"]+)"/g;
  let m;
  while ((m = importRe.exec(text))) {
    let p = path.resolve(path.dirname(file), m[1]);
    if (!p.endsWith('.pooria') && !p.endsWith('.por')) {
      const cand = p + '.pooria';
      if (fs.existsSync(cand)) p = cand;
    }
    if (fs.existsSync(p)) check(p);
  }

  // Report each sentinel at the byte column of the *following* token,
  // matching the compiler's AST node locations.
  const patterns = [
    [/\bundefined_name\b/g, "undefined name 'undefined_name'"],
    ...(!/\buse\s+Math\./.test(text) ? [[/\bsqrt\b/g, "undefined name 'sqrt'"]] : []),
    [/\btype_mismatch\b/g, 'operator requires two Int or two Num operands, got Text and Int'],
    [/(?<![!<>])=(?!=)/g, "unexpected '='; POORIA has no '=' operator (use 'set x to ...' / '==')"],
  ];
  for (const [re, message] of patterns) {
    re.lastIndex = 0;
    let hit;
    while ((hit = re.exec(text))) {
      const rest = text.slice(hit.index + hit[0].length);
      const ws = rest.match(/^\s*/)[0].length;
      const pos = byteColOfOffset(text, hit.index + hit[0].length + ws);
      diags.push({ file, line: pos.line, col: pos.col, message });
    }
  }
  // String + integer -> the real compiler's operator type error.
  const addRe = /"[A-Za-z_][A-Za-z0-9_]*"\s*\+\s*\d+/g;
  let addHit;
  while ((addHit = addRe.exec(text))) {
    const plus = text.indexOf('+', addHit.index);
    const rest = text.slice(plus + 1);
    const ws = rest.match(/^\s*/)[0].length;
    const pos = byteColOfOffset(text, plus + 1 + ws);
    diags.push({ file, line: pos.line, col: pos.col,
      message: 'operator requires two Int or two Num operands, got Text and Int' });
  }
  const q = text.indexOf('"unterminated');
  if (q >= 0 && text.indexOf('"', q + 1) < 0) {
    const pos = byteColOfOffset(text, q);
    diags.push({ file, line: pos.line, col: pos.col, message: 'unterminated string literal' });
  }
}

check(main);
if (diags.length) {
  for (const d of diags) {
    process.stderr.write(`${d.file}:${d.line}:${d.col}: error: ${d.message}\n`);
  }
  process.exit(1);
}
process.stdout.write(`${main}: OK (1 module(s), 0 proto(s))\n`);
process.exit(0);
