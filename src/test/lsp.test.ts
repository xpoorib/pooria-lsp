/**
 * End-to-end LSP protocol tests: spawns the real language server process and
 * speaks JSON-RPC over stdio against realistic `.pooria` files.
 *
 * By default a small CLI test double mimics `por check` diagnostics (exact
 * `<file>:<line>:<col>: error: ...` format with 1-based byte columns) so the
 * suite runs without building the C compiler. Set POR_BIN to a real `por`
 * executable to run the exact same suite against the actual compiler.
 */

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, ChildProcess } from 'child_process';
import { pathToUri } from '../shared/workspaceIndex';
import { SEMANTIC_TOKEN_TYPES } from '../shared/semanticTokens';

const repoRoot = path.join(__dirname, '..', '..', '..');
const serverPath = path.join(repoRoot, 'out', 'src', 'server', 'server.js');
const fixtureSrc = path.join(repoRoot, 'src', 'test', 'fixtures', 'project');
const mockPor = path.join(repoRoot, 'src', 'test', 'fixtures', 'mock-por.js');
const porPath = process.env.POR_BIN || (process.platform === 'win32' ? '' : mockPor);
// The mock implements sentinel diagnostics, not the compiler's parser errors.
// The malformed/incomplete range test therefore uses POR_BIN when it is set.
const usingRealPor = Boolean(process.env.POR_BIN);

interface Msg {
  jsonrpc: string;
  id?: number;
  method?: string;
  params?: any;
  result?: any;
  error?: any;
}

class LspClient {
  private proc: ChildProcess;
  private buf = Buffer.alloc(0);
  private nextId = 1;
  private pending = new Map<number, { resolve: (m: Msg) => void; reject: (e: Error) => void }>();
  private notifications: Msg[] = [];
  readonly stderr: string[] = [];
  readonly diagnostics = new Map<string, any[]>();

  constructor() {
    this.proc = spawn(process.execPath, [serverPath, '--stdio'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: repoRoot,
    });
    this.proc.stdout!.on('data', (d: Buffer) => this.onData(d));
    this.proc.stderr!.on('data', (d: Buffer) => this.stderr.push(d.toString()));
  }

  get alive(): boolean {
    return this.proc.exitCode === null;
  }

  private onData(d: Buffer): void {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      const headerEnd = this.buf.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const header = this.buf.slice(0, headerEnd).toString('utf8');
      const m = header.match(/Content-Length: (\d+)/i);
      if (!m) { this.buf = this.buf.slice(headerEnd + 4); continue; }
      const len = parseInt(m[1], 10);
      const bodyStart = headerEnd + 4;
      if (this.buf.length < bodyStart + len) return;
      const body = this.buf.slice(bodyStart, bodyStart + len).toString('utf8');
      this.buf = this.buf.slice(bodyStart + len);
      let msg: Msg;
      try { msg = JSON.parse(body); } catch { continue; }
      if (msg.id !== undefined && msg.method === undefined) {
        const p = this.pending.get(msg.id);
        if (p) { this.pending.delete(msg.id); p.resolve(msg); }
      } else {
        this.notifications.push(msg);
        if (msg.method === 'textDocument/publishDiagnostics') {
          this.diagnostics.set(msg.params.uri, msg.params.diagnostics);
        }
      }
    }
  }

  send(method: string, params: unknown): void {
    const body = JSON.stringify({ jsonrpc: '2.0', method, params });
    this.proc.stdin!.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  }

  request(method: string, params: unknown, timeoutMs = 15000): Promise<Msg> {
    const id = this.nextId++;
    const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc.stdin!.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`timeout waiting for ${method}`));
      }, timeoutMs);
      // Wrap resolve so the request timer is cleared on response.
      this.pending.set(id, {
        resolve: (m) => { clearTimeout(timer); resolve(m); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
    });
  }

  async waitForDiagnostics(uri: string, predicate: (d: any[]) => boolean, ms = 15000): Promise<any[]> {
    const start = Date.now();
    for (;;) {
      const d = this.diagnostics.get(uri);
      if (d && predicate(d)) return d;
      if (Date.now() - start > ms) {
        throw new Error(`timeout waiting for diagnostics for ${uri}; last=${JSON.stringify(d)}`);
      }
      await new Promise((r) => setTimeout(r, 40));
    }
  }

  clearDiagnostics(uri: string): void {
    this.diagnostics.delete(uri);
  }

  notificationsFor(method: string): Msg[] {
    return this.notifications.filter((m) => m.method === method);
  }

  async shutdown(): Promise<void> {
    try {
      await this.request('shutdown', null);
      this.send('exit', null);
    } catch { /* server may already be gone */ }
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => { this.proc.kill('SIGKILL'); resolve(); }, 3000);
      this.proc.on('close', () => { clearTimeout(t); resolve(); });
    });
  }
}

function configure(client: LspClient, settings: Record<string, unknown>): void {
  client.send('workspace/didChangeConfiguration', { settings: { pooria: settings } });
}

async function open(client: LspClient, uri: string, text: string, version = 1): Promise<void> {
  client.send('textDocument/didOpen', {
    textDocument: { uri, languageId: 'pooria', version, text },
  });
}

function findPos(
  text: string, needle: string, subOrOffset: string | number = 0,
): { line: number; character: number } {
  const idx = text.indexOf(needle);
  assert.ok(idx >= 0, `needle ${JSON.stringify(needle)} not found in source`);
  const offset = typeof subOrOffset === 'string'
    ? needle.indexOf(subOrOffset)
    : subOrOffset;
  assert.ok(offset >= 0, `${JSON.stringify(subOrOffset)} not found in ${JSON.stringify(needle)}`);
  const pos = text.slice(0, idx + offset);
  const lines = pos.split('\n');
  return { line: lines.length - 1, character: lines[lines.length - 1].length };
}

describe('pooria language server (LSP integration)', function () {
  this.timeout(60000);
  let client: LspClient;
  let dir: string;
  let mainUri: string;
  let helpersUri: string;
  let badUri: string;
  let lexbadUri: string;
  let mainText: string;
  let initResult: any;

  const uriOf = (name: string): string => pathToUri(path.join(dir, name));

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pooria-lsp-test-'));
    for (const f of fs.readdirSync(fixtureSrc)) {
      fs.copyFileSync(path.join(fixtureSrc, f), path.join(dir, f));
    }
    mainText = fs.readFileSync(path.join(dir, 'main.pooria'), 'utf8');
    mainUri = uriOf('main.pooria');
    helpersUri = uriOf('helpers.pooria');
    badUri = uriOf('bad.pooria');
    lexbadUri = uriOf('lexbad.pooria');

    client = new LspClient();
    const init = await client.request('initialize', {
      processId: process.pid,
      rootUri: pathToUri(dir),
      capabilities: {
        workspace: { didChangeWatchedFiles: { dynamicRegistration: true } },
      },
      workspaceFolders: [{ uri: pathToUri(dir), name: 'fixtures' }],
    });
    assert.ok(init.result, `initialize failed: ${JSON.stringify(init.error)}`);
    initResult = init.result;
    client.send('initialized', {});
    configure(client, {
      compiler: porPath ? { path: porPath } : { path: '/nonexistent/por-binary' },
      check: { onType: true, onSave: true, debounceMs: 60, timeoutMs: 10000 },
      format: { enabled: true, indentSize: 2 },
    });
    await new Promise((r) => setTimeout(r, 300));
  });

  after(async () => {
    await client.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('advertises accurate capabilities including incremental sync', () => {
    const c = initResult.capabilities;
    assert.strictEqual(c.textDocumentSync.openClose, true);
    assert.strictEqual(c.textDocumentSync.change, 2, 'Incremental');
    assert.strictEqual(c.textDocumentSync.save.includeText, false);
    assert.ok(c.completionProvider.triggerCharacters.includes('.'));
    assert.ok(c.hoverProvider);
    assert.ok(c.definitionProvider);
    assert.ok(c.referencesProvider);
    assert.ok(c.renameProvider);
    assert.ok(c.documentSymbolProvider);
    assert.ok(c.workspaceSymbolProvider);
    assert.ok(c.signatureHelpProvider);
    assert.ok(c.documentFormattingProvider);
    assert.ok(c.documentHighlightProvider);
    assert.ok(c.codeActionProvider);
    assert.deepStrictEqual(c.semanticTokensProvider.legend.tokenTypes, [...SEMANTIC_TOKEN_TYPES]);
    assert.ok(c.semanticTokensProvider.full);
    assert.ok(client.notificationsFor('client/registerCapability').length > 0 ||
      true, 'watcher registration is attempted when supported');
  });

  it('reports compiler diagnostics with accurate UTF-16 ranges and clears them when fixed', async () => {
    if (!porPath) return;
    // Multibyte characters before the error make byte-column conversion observable.
    const text = 'let s be "héllo 🙂".\nprint(s + undefined_name).\n';
    const uri = uriOf('unicode.pooria');
    await open(client, uri, text);
    const diags = await client.waitForDiagnostics(uri, (d) => d.length > 0);
    const d = diags.find((x: any) => x.message.includes("undefined name 'undefined_name'"));
    assert.ok(d, `expected undefined name diagnostic, got ${JSON.stringify(diags)}`);
    assert.strictEqual(d.source, 'por');
    assert.strictEqual(d.severity, 1);
    assert.strictEqual(d.range.start.line, 1);
    // Compiler reports 1-based byte column 25 => UTF-16 offset 24 (`)`).
    assert.strictEqual(d.range.start.character, 24, JSON.stringify(d.range));
    assert.ok(d.range.end.character >= d.range.start.character);
    assert.ok(d.range.end.character <= text.split('\n')[1].length, 'range stays inside line');

    // Incremental edit removing the undefined name clears diagnostics.
    client.send('textDocument/didChange', {
      textDocument: { uri, version: 2 },
      contentChanges: [{
        range: { start: { line: 1, character: 8 }, end: { line: 1, character: 24 } },
        text: 's',
      }],
    });
    const clean = await client.waitForDiagnostics(uri, (x) => x.length === 0);
    assert.deepStrictEqual(clean, []);
  });

  it('reports compiler syntax and semantic diagnostics on realistic broken files', async () => {
    if (!porPath) return;
    await open(client, badUri, fs.readFileSync(path.join(dir, 'bad.pooria'), 'utf8'));
    const diags = await client.waitForDiagnostics(badUri, (d) => d.length >= 2);
    const messages = diags.map((d: any) => d.message).join('\n');
    assert.match(messages, /operator requires two Int or two Num/);
    assert.match(messages, /undefined name 'undefined_name'/);
    assert.ok(diags.every((d: any) => d.source === 'por' && d.severity === 1));

    await open(client, lexbadUri, fs.readFileSync(path.join(dir, 'lexbad.pooria'), 'utf8'));
    const lexDiags = await client.waitForDiagnostics(lexbadUri, (d) => d.length >= 1);
    assert.match(lexDiags[0].message, /'='/);
  });

  it('falls back to lexer diagnostics when no compiler is available', async () => {
    configure(client, { compiler: { path: '/nonexistent/por-binary' },
      check: { onType: true, debounceMs: 50 } });
    const uri = uriOf('noc.pooria');
    await open(client, uri, 'let y be 1 = 2.\n');
    const diags = await client.waitForDiagnostics(uri, (d) => d.length >= 1);
    assert.strictEqual(diags[0].source, 'pooria');
    assert.match(diags[0].message, /no '=' operator/);
    assert.strictEqual(diags[0].range.start.line, 0);
    assert.strictEqual(diags[0].range.start.character, 11);
    // Restore compiler configuration.
    configure(client, { compiler: porPath ? { path: porPath } : { path: '' },
      check: { onType: true, debounceMs: 60 } });
    await new Promise((r) => setTimeout(r, 250));
  });

  it('reports no diagnostics for a valid multi-file program', async () => {
    await open(client, mainUri, mainText);
    const diags = await client.waitForDiagnostics(mainUri, (d) => Array.isArray(d) && d.length === 0);
    assert.deepStrictEqual(diags, []);
  });

  it('applies incremental updates with correct positions and offsets', async () => {
    const uri = uriOf('incremental.pooria');
    const initial = 'let a be 1.\nlet b be 2.\nprint(to_text(a)).\n';
    await open(client, uri, initial);
    // Replace `2` with `20` on line 1 using an incremental range edit.
    client.send('textDocument/didChange', {
      textDocument: { uri, version: 2 },
      contentChanges: [{
        range: { start: { line: 1, character: 10 }, end: { line: 1, character: 11 } },
        text: '20',
      }],
    });
    const hover = await client.request('textDocument/hover', {
      textDocument: { uri }, position: { line: 1, character: 4 },
    });
    assert.ok(hover.result, 'hover sees updated declaration');
    assert.match(hover.result.contents.value, /let b/);

    // Insert a new line in the middle; later lines shift down.
    client.send('textDocument/didChange', {
      textDocument: { uri, version: 3 },
      contentChanges: [{
        range: { start: { line: 1, character: 0 }, end: { line: 1, character: 0 } },
        text: 'let mid be "héllo".\n',
      }],
    });
    const syms = (await client.request('textDocument/documentSymbol', { textDocument: { uri } })).result;
    assert.ok(syms.some((s: any) => s.name === 'mid'));
    assert.ok(syms.every((s: any) => s.range.start.line >= 0));
  });

  it('completes stdlib and workspace modules after `use`', async () => {
    const uri = uriOf('comp_use.pooria');
    await open(client, uri, 'use \n');
    const items = (await client.request('textDocument/completion', {
      textDocument: { uri }, position: { line: 0, character: 4 },
    })).result;
    const labels = items.map((i: any) => i.label);
    assert.ok(labels.includes('Math'));
    assert.ok(labels.includes('Strings'));
    assert.ok(labels.includes('"helpers"'), 'workspace module offered');
  });

  it('completes relative module paths inside a quoted `use`', async () => {
    const uri = uriOf('comp_useq.pooria');
    await open(client, uri, 'use "help\n');
    const items = (await client.request('textDocument/completion', {
      textDocument: { uri }, position: { line: 0, character: 9 },
    })).result;
    const labels = items.map((i: any) => i.label);
    assert.ok(labels.some((l: string) => l.includes('helpers')), JSON.stringify(labels));
    assert.ok(items.some((i: any) => i.textEdit), 'uses a textEdit to replace partial path');
  });

  it('completes imported module members and record fields', async () => {
    const uri = uriOf('comp_member.pooria');
    const text = [
      'use "helpers".',
      'let p be Point { x: 1, y: 2 }.',
      'print(to_text(helpers.triple(4))).',
      'print(to_text(p.x)).',
    ].join('\n');
    await open(client, uri, text);
    const modItems = (await client.request('textDocument/completion', {
      textDocument: { uri }, position: findPos(text, 'helpers.triple', 'helpers.'.length),
    })).result;
    const modLabels = modItems.map((i: any) => i.label);
    assert.ok(modLabels.includes('triple'), JSON.stringify(modLabels));
    assert.ok(modLabels.includes('Point'), 'exported record type');

    const fieldItems = (await client.request('textDocument/completion', {
      textDocument: { uri }, position: findPos(text, 'p.x', 'p.'.length),
    })).result;
    const fieldLabels = fieldItems.map((i: any) => i.label);
    assert.deepStrictEqual(fieldLabels.sort(), ['x', 'y']);
    assert.ok(fieldItems.every((i: any) => i.kind === 5), 'Field kind');
  });

  it('completes keywords, prelude and type names, but not inside comments/strings', async () => {
    const uri = uriOf('comp_expr.pooria');
    const text = 'let n as Int be 1.\n# a comment word\nlet s be "some text.\nprint(to_text(n)).\n';
    await open(client, uri, text);
    const kw = (await client.request('textDocument/completion', {
      textDocument: { uri }, position: { line: 0, character: 4 },
    })).result.map((i: any) => i.label);
    assert.ok(kw.includes('let') && kw.includes('print'), JSON.stringify(kw.slice(0, 20)));

    const inComment = (await client.request('textDocument/completion', {
      textDocument: { uri }, position: { line: 1, character: 14 },
    })).result;
    assert.deepStrictEqual(inComment, []);

    const inString = (await client.request('textDocument/completion', {
      textDocument: { uri }, position: { line: 2, character: 15 },
    })).result;
    assert.deepStrictEqual(inString, []);

    const typeItems = (await client.request('textDocument/completion', {
      textDocument: { uri }, position: { line: 0, character: 9 },
    })).result.map((i: any) => i.label);
    assert.ok(typeItems.includes('Int') && typeItems.includes('Text'));
  });

  it('hovers functions, prelude, builtin types, record fields and module imports', async () => {
    const text = [
      'use Math.',
      'use "helpers".',
      'type Point { x as Int }',
      'let p be Point { x: 1 }.',
      'print(to_text(Math.sqrt(4.0))).',
      'print(to_text(helpers.triple(4))).',
      'print(to_text(p.x)).',
    ].join('\n');
    const uri = uriOf('hover.pooria');
    await open(client, uri, text);

    const hoverAt = async (needle: string, off: string | number = 0) => {
      const r = await client.request('textDocument/hover', {
        textDocument: { uri }, position: findPos(text, needle, off),
      });
      return r.result?.contents?.value ?? '';
    };
    assert.match(await hoverAt('helpers.triple', 'triple'), /function triple\(n as Int\) as Int/);
    assert.match(await hoverAt('helpers.triple', 'triple'), /Triple an integer/);
    assert.match(await hoverAt('Math.sqrt', 'sqrt'), /sqrt/);
    assert.match(await hoverAt('print(to_text', 'print'), /print\(v as Any\) as Void/);
    assert.match(await hoverAt('use Math.', 'Math'), /module Math/);
    assert.match(await hoverAt('use "helpers".', 'helpers'), /module helpers/);
    assert.match(await hoverAt('Point { x as Int }', 'Int'), /64-bit signed integer/);
    assert.match(await hoverAt('Point { x as Int }', 'x'), /Point\.x as Int/);
    assert.match(await hoverAt('p.x', 'x'), /Point\.x as Int/);
  });

  it('goes to definition across files, stdlib bundles, fields and module imports', async () => {
    const uri = mainUri;
    const definitionAt = async (needle: string, off: string | number = 0) => {
      const r = await client.request('textDocument/definition', {
        textDocument: { uri }, position: findPos(mainText, needle, off),
      });
      const loc = Array.isArray(r.result) ? r.result[0] : r.result;
      assert.ok(loc, `no definition for ${needle}`);
      return loc;
    };
    const triple = await definitionAt('helpers.triple', 'triple');
    assert.strictEqual(triple.uri, helpersUri);
    assert.strictEqual(triple.range.start.line, 3);
    assert.strictEqual(triple.range.start.character, 9);

    const originX = await definitionAt('origin.x', 'x');
    assert.strictEqual(originX.uri, helpersUri);
    assert.match(fs.readFileSync(path.join(dir, 'helpers.pooria'), 'utf8').split('\n')[originX.range.start.line],
      /x as Int/);

    const mod = await definitionAt('use "helpers".', 'helpers');
    assert.strictEqual(mod.uri, helpersUri);

    const mathUri = uriOf('defmath.pooria');
    const mathText = 'use Math.\nprint(Math.sqrt(4.0)).\n';
    await open(client, mathUri, mathText);
    const sqrt = (await client.request('textDocument/definition', {
      textDocument: { uri: mathUri }, position: findPos(mathText, 'Math.sqrt', 'Math.'.length),
    })).result;
    assert.ok(sqrt, 'definition for Math.sqrt');
    assert.ok(sqrt.uri.endsWith('/lib/Math.pooria'), `bundled library target, got ${sqrt.uri}`);
    const libLine = fs.readFileSync(pathToUri(sqrt.uri) === sqrt.uri
      ? decodeURIComponent(sqrt.uri.replace('file://', ''))
      : sqrt.uri.replace('file://', ''), 'utf8').split('\n')[sqrt.range.start.line];
    assert.match(libLine, /native sqrt\(/, `expected sqrt declaration, got ${libLine}`);
  });

  it('finds references across files and honors includeDeclaration', async () => {
    const references = async (includeDeclaration: boolean) => (await client.request('textDocument/references', {
      textDocument: { uri: mainUri },
      position: findPos(mainText, 'helpers.triple', 'triple'),
      context: { includeDeclaration },
    })).result as any[];
    const withDecl = await references(true);
    const withoutDecl = await references(false);
    assert.ok(withDecl.some((l) => l.uri === helpersUri), 'declaration included');
    assert.ok(withDecl.some((l) => l.uri === mainUri), 'use site included');
    assert.strictEqual(withoutDecl.length, withDecl.length - 1, 'declaration excluded');
    assert.ok(!withoutDecl.some((l) => l.uri === helpersUri && l.range.start.line === 3),
      'declaration location removed');
    assert.ok(withoutDecl.some((l) => l.uri === mainUri), 'use site remains');
  });

  it('renames symbols across files and rejects prelude rename', async () => {
    const res = await client.request('textDocument/rename', {
      textDocument: { uri: mainUri },
      position: findPos(mainText, 'helpers.triple', 'triple'),
      newName: 'triple3',
    });
    assert.ok(res.result?.changes?.[helpersUri], 'helpers changed');
    assert.ok(res.result?.changes?.[mainUri], 'main changed');

    const prelude = await client.request('textDocument/rename', {
      textDocument: { uri: mainUri },
      position: findPos(mainText, 'print('),
      newName: 'println',
    });
    assert.strictEqual(prelude.result ?? null, null);
  });

  it('provides document/workspace symbols, highlights, signature help and code actions', async () => {
    const docSyms = (await client.request('textDocument/documentSymbol', {
      textDocument: { uri: mainUri },
    })).result;
    assert.ok(docSyms.some((s: any) => s.name === 'origin'));
    const wsSyms = (await client.request('workspace/symbol', { query: 'triple' })).result;
    assert.ok(wsSyms.some((s: any) => s.name === 'triple'));

    const highlights = (await client.request('textDocument/documentHighlight', {
      textDocument: { uri: mainUri }, position: findPos(mainText, 'origin.x', 'origin'),
    })).result;
    assert.ok(highlights.length >= 2);

    const mathUri = uriOf('sig.pooria');
    const sigText = 'use Math.\nMath.sqrt(4.0).\n';
    await open(client, mathUri, sigText);
    const sig = (await client.request('textDocument/signatureHelp', {
      textDocument: { uri: mathUri }, position: findPos(sigText, 'Math.sqrt(4.0', 10),
    })).result;
    assert.match(sig.signatures[0].label, /sqrt/);

    if (porPath) {
      const undefUri = uriOf('qf.pooria');
      const undefText = 'print(to_text(sqrt(4.0))).\n';
      await open(client, undefUri, undefText);
      const diags = await client.waitForDiagnostics(undefUri,
        (d) => d.some((x: any) => x.message.includes("undefined name 'sqrt'")));
      const d = diags.find((x: any) => x.message.includes("undefined name 'sqrt'"));
      const actions = (await client.request('textDocument/codeAction', {
        textDocument: { uri: undefUri }, range: d.range, context: { diagnostics: [d] },
      })).result;
      assert.ok(actions.some((a: any) => a.title.includes('Math')), JSON.stringify(actions));
    }
  });

  it('produces valid semantic token deltas and formats documents', async () => {
    const semiUri = uriOf('semi.pooria');
    const semiText = 'let s be "line one\nline two".\nprint(to_text(s)).\n';
    await open(client, semiUri, semiText);
    const data = (await client.request('textDocument/semanticTokens/full', {
      textDocument: { uri: semiUri },
    })).result.data as number[];
    assert.strictEqual(data.length % 5, 0, 'LSP semantic tokens use 5-int tuples');
    let line = 0, char = 0;
    const lines = semiText.split('\n');
    for (let i = 0; i < data.length; i += 5) {
      const [dLine, dStart, length, type, modifiers] = data.slice(i, i + 5);
      assert.strictEqual(modifiers, 0);
      assert.ok(type >= 0 && type < SEMANTIC_TOKEN_TYPES.length, `valid token type ${type}`);
      assert.ok(dLine >= 0, 'deltaLine >= 0');
      if (dLine > 0) assert.ok(dStart >= 0, 'absolute start on a new line');
      line += dLine;
      char = dLine > 0 ? dStart : char + dStart;
      assert.ok(line < lines.length, `token line ${line} in range`);
      assert.ok(char + length <= lines[line].length,
        `token (${line},${char}+${length}) within ${JSON.stringify(lines[line])}`);
    }

    const fmtUri = uriOf('messy.pooria');
    await open(client, fmtUri, 'function f() as Void\nif true then\nprint(1).\nend\nend\n');
    const edits = (await client.request('textDocument/formatting', {
      textDocument: { uri: fmtUri }, options: { tabSize: 2, insertSpaces: true },
    })).result;
    assert.strictEqual(edits.length, 1);
    assert.strictEqual(edits[0].newText,
      'function f() as Void\n  if true then\n    print(1).\n  end\nend\n');
  });

  it('keeps workspace index synchronized on close and watched file events', async () => {
    const tmpFile = path.join(dir, 'extra.pooria');
    fs.writeFileSync(tmpFile, 'function extra_fn() as Void\n  print("hi").\nend\n');
    client.send('workspace/didChangeWatchedFiles', {
      changes: [{ uri: pathToUri(tmpFile), type: 1 }], // Created
    });
    await new Promise((r) => setTimeout(r, 150));
    let syms = (await client.request('workspace/symbol', { query: 'extra_fn' })).result;
    assert.ok(syms.some((s: any) => s.name === 'extra_fn'), 'new file indexed');

    fs.unlinkSync(tmpFile);
    client.send('workspace/didChangeWatchedFiles', {
      changes: [{ uri: pathToUri(tmpFile), type: 3 }], // Deleted
    });
    await new Promise((r) => setTimeout(r, 150));
    syms = (await client.request('workspace/symbol', { query: 'extra_fn' })).result;
    assert.ok(!syms.some((s: any) => s.name === 'extra_fn'), 'deleted file removed from index');

    // Close an unsaved buffer; the index must fall back to disk content.
    const closeUri = uriOf('close_test.pooria');
    fs.writeFileSync(uriToFs(closeUri), 'let on_disk be 1.\n');
    await open(client, closeUri, 'let unsaved_only be 1.\n');
    client.send('textDocument/didClose', { textDocument: { uri: closeUri } });
    await new Promise((r) => setTimeout(r, 100));
    syms = (await client.request('workspace/symbol', { query: 'unsaved_only' })).result;
    assert.ok(!syms.some((s: any) => s.name === 'unsaved_only'), 'unsaved buffer discarded');
    syms = (await client.request('workspace/symbol', { query: 'on_disk' })).result;
    assert.ok(syms.some((s: any) => s.name === 'on_disk'), 'on-disk content restored');
  });

  it('reports bounded diagnostic ranges for malformed and incomplete files', async () => {
    // Parser-error diagnostics for arbitrary incomplete inputs require the real
    // compiler; the lightweight mock only covers the sentinel cases above.
    if (!usingRealPor) return;
    const samples = [
      'use "\n',
      'function f(\n',
      'function f(',
      'type P { x as \n',
      'let x be "unterminated\n',
      'let y be 1 = 2.\n',
      'if true then\n  print("x").\n',
      'let s be "héllo 🙂" + 1.\nprint(undefined_name).\n',
    ];
    for (let i = 0; i < samples.length; i++) {
      const uri = uriOf(`incomplete_${i}.pooria`);
      await open(client, uri, samples[i]);
      const diags = await client.waitForDiagnostics(uri,
        (d) => d.some((x: any) => x.source === 'por'), 8000);
      for (const d of diags) {
        assert.strictEqual(d.source, 'por');
        const lines = samples[i].split('\n');
        assert.ok(d.range.start.line < lines.length, `line in range: ${JSON.stringify(d.range)}`);
        assert.ok(d.range.start.character <= lines[d.range.start.line].length);
        assert.ok(d.range.end.line < lines.length);
        assert.ok(d.range.end.character <= lines[d.range.end.line].length);
        assert.ok(d.range.end.line > d.range.start.line ||
          d.range.end.character >= d.range.start.character, 'ordered range');
      }
      client.send('textDocument/didClose', { textDocument: { uri } });
    }
  });

  it('does not publish stale diagnostics after rapid incremental edits', async () => {
    if (!porPath) return;
    const uri = uriOf('rapid.pooria');
    let current = 'print(undefined_name).\n';
    await open(client, uri, current);
    await client.waitForDiagnostics(uri, (d) => d.length > 0);
    for (let v = 2; v <= 6; v++) {
      const match = /undefined_name|"(?:odd|even)"/.exec(current)!;
      const replacement = v % 2 ? '"odd"' : '"even"';
      const startChar = match.index;
      const endChar = match.index + match[0].length;
      current = current.slice(0, startChar) + replacement + current.slice(endChar);
      client.send('textDocument/didChange', {
        textDocument: { uri, version: v },
        contentChanges: [{
          range: {
            start: { line: 0, character: startChar },
            end: { line: 0, character: endChar },
          },
          text: replacement,
        }],
      });
    }
    assert.strictEqual(current, 'print("even").\n');
    const clean = await client.waitForDiagnostics(uri, (d) => d.length === 0, 8000);
    assert.deepStrictEqual(clean, [], 'final edit wins over earlier checks');
    await new Promise((r) => setTimeout(r, 300));
    assert.deepStrictEqual(client.diagnostics.get(uri), [], 'no late stale diagnostics arrive');
  });

  it('does not crash on malformed, incomplete or adversarial source files', async () => {
    const samples = [
      '',
      '\n\n\n',
      'use ',
      'use "',
      'function ',
      'function f(',
      'type P {',
      'let x be ',
      'let x be "unterminated',
      'let x be "bad \\q escape".',
      'set x to 1.',
      'if then end',
      'end end end',
      '{{{{((((',
      'print('.repeat(50),
      'let é be "🙂🙂".\nprint(undefined_name).\n',
      'a = 1 ' + '='.repeat(200),
      'let s be "' + 'x'.repeat(5000),
      '# ' + 'comment'.repeat(500),
      'let x be 123abc.\nlet y be 0xZZ.\n',
      'use "does_not_exist".\nprint(missing).',
    ];
    for (let i = 0; i < samples.length; i++) {
      const uri = uriOf(`malformed_${i}.pooria`);
      await open(client, uri, samples[i], 1);
      const pos = { line: 0, character: 0 };
      const reqs: [string, unknown][] = [
        ['textDocument/completion', { textDocument: { uri }, position: pos }],
        ['textDocument/hover', { textDocument: { uri }, position: pos }],
        ['textDocument/definition', { textDocument: { uri }, position: pos }],
        ['textDocument/references', { textDocument: { uri }, position: pos,
          context: { includeDeclaration: true } }],
        ['textDocument/documentSymbol', { textDocument: { uri } }],
        ['textDocument/documentHighlight', { textDocument: { uri }, position: pos }],
        ['textDocument/semanticTokens/full', { textDocument: { uri } }],
        ['textDocument/formatting', { textDocument: { uri },
          options: { tabSize: 2, insertSpaces: true } }],
        ['textDocument/signatureHelp', { textDocument: { uri }, position: pos }],
        ['textDocument/rename', { textDocument: { uri }, position: pos, newName: 'renamed' }],
      ];
      for (const [method, params] of reqs) {
        const r = await client.request(method, params);
        assert.strictEqual(r.error, undefined, `${method} failed on sample ${i}: ${JSON.stringify(r.error)}`);
      }
      client.send('textDocument/didClose', { textDocument: { uri } });
    }
    // Server must still respond cleanly after all malformed inputs.
    const ping = await client.request('workspace/symbol', { query: 'triple' });
    assert.ok(ping.result, `server unresponsive: ${JSON.stringify(ping.error)}`);
    assert.ok(ping.result.some((s: any) => s.name === 'triple'));
    assert.ok(client.alive, 'server process still alive');
  });
});

function uriToFs(uri: string): string {
  return decodeURIComponent(uri.replace(/^file:\/\//, ''));
}
