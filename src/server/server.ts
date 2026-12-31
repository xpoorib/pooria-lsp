/**
 * POORIA Language Server (LSP).
 *
 * Diagnostics come from the real `por` compiler (check-on-type via a
 * same-directory temporary file, plus check-on-save). Navigation/completion/hover
 * features use the shared structural analyzer —
 * they are extension-local analysis, not compiler verification (documented
 * in the README).
 */

import {
  createConnection,
  TextDocuments,
  ProposedFeatures,
  InitializeParams,
  TextDocumentSyncKind,
  Diagnostic,
  DiagnosticSeverity,
  Range,
  Position,
  CompletionItem,
  CompletionItemKind,
  CompletionParams,
  Hover,
  MarkupContent,
  DefinitionParams,
  Location,
  ReferenceParams,
  DocumentSymbol,
  SymbolKind,
  WorkspaceSymbolParams,
  SymbolInformation,
  RenameParams,
  WorkspaceEdit,
  SignatureHelpParams,
  SignatureHelp,
  SignatureInformation,
  DocumentHighlight,
  DocumentHighlightKind,
  DocumentHighlightParams,
  CodeAction,
  CodeActionParams,
  TextEdit,
  DocumentFormattingParams,
  SemanticTokens,
  DidChangeConfigurationParams,
  DidChangeWatchedFilesParams,
  FileChangeType,
  DidChangeWatchedFilesNotification,
} from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import * as fs from 'fs';
import * as path from 'path';

import { analyze, Analysis, Occurrence, visibleSymbols } from '../shared/analyzer';
import {
  WorkspaceIndex, STDLIB, stdlibModule, findStdlibMembers, editDistance,
  uriToPath, pathToUri, ResolvedTarget, lookupDecl,
} from '../shared/workspaceIndex';
import {
  locateCompiler, runProcess, CompilerInfo, CompilerConfig,
} from '../shared/compiler';
import {
  parseDiagnostics, parseCliError,
} from '../shared/diagnostics';
import { formatPoria } from '../shared/formatter';
import { semanticTokensFull, SEMANTIC_TOKEN_TYPES } from '../shared/semanticTokens';
import { PRELUDE_ENTRIES, preludeEntry, BUILTIN_TYPE_DOCS } from '../shared/prelude';
import { KEYWORDS, BUILTIN_TYPES } from '../shared/lexer';
import { compilerDiagnosticRange } from '../shared/positions';
import { PooriaApiBridge, isRecord, apiString, apiNumber, utf8Column } from './apiBridge';

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);

const index = new WorkspaceIndex();

interface ServerConfig {
  apiBaseUrl: string;
  compilerPath: string;
  checkOnSave: boolean;
  checkOnType: boolean;
  debounceMs: number;
  timeoutMs: number;
  formatEnabled: boolean;
  indentSize: number;
}
let cfg: ServerConfig = {
  apiBaseUrl: '',
  compilerPath: '',
  checkOnSave: true,
  checkOnType: true,
  debounceMs: 1000,
  timeoutMs: 10000,
  formatEnabled: true,
  indentSize: 2,
};

let compiler: CompilerInfo | null = null;
let compilerNoticeShown = false;
let clientCaps: InitializeParams['capabilities'] = {};

// per-document validation state
const debounceTimers = new Map<string, NodeJS.Timeout>();
const runningProcs = new Map<string, AbortController>();
const lastPublished = new Map<string, Set<string>>(); // uri → diagnostic keys
/** Owner URI (checked document) → diagnostics it published for each affected URI. */
const diagnosticsByOwner = new Map<string, Map<string, Diagnostic[]>>();
const tempFiles = new Set<string>();

function compilerConfig(): CompilerConfig {
  return {
    customPath: cfg.compilerPath,
    timeoutMs: cfg.timeoutMs,
    workspaceRoots: index.getRoots(),
  };
}

let lastLookup: { path: string; at: number } | null = null;
let compilerLookupGeneration = 0;

async function refreshCompiler(): Promise<void> {
  const want = compilerConfig().customPath;
  const now = Date.now();
  // a failed lookup for the same path within 5s is not worth repeating on
  // every keystroke (config changes bypass this because the path differs)
  if (!compiler && lastLookup && lastLookup.path === want && now - lastLookup.at < 5000) {
    return;
  }
  // Initialization and configuration changes can overlap. Only the latest
  // lookup may update the shared compiler, or an older PATH lookup could
  // overwrite a newly configured executable (or vice versa).
  const generation = ++compilerLookupGeneration;
  lastLookup = { path: want, at: now };
  const found = await locateCompiler(compilerConfig());
  if (generation !== compilerLookupGeneration) return;
  compiler = found;
  if (compiler) {
    connection.console.log(`pooria: compiler found at ${compiler.path} (${compiler.version}, ${compiler.source})`);
  } else {
    connection.console.warn('pooria: compiler `por` not found — diagnostics disabled');
    if (!compilerNoticeShown) {
      compilerNoticeShown = true;
      void connection.window.showWarningMessage(
        'POORIA: compiler `por` not found. Set "pooria.compiler.path" or add `por` to PATH. ' +
        'Syntax (lexer) diagnostics are still shown.',
      );
    }
  }
}

// ---- initialization -------------------------------------------------------

connection.onInitialize((params: InitializeParams) => {
  clientCaps = params.capabilities ?? {};
  const roots: string[] = [];
  if (params.workspaceFolders?.length) {
    for (const f of params.workspaceFolders) roots.push(uriToPath(f.uri));
  } else if (params.rootUri) {
    roots.push(uriToPath(params.rootUri));
  }
  index.setRoots(roots);
  return {
    capabilities: {
      textDocumentSync: {
        openClose: true,
        change: TextDocumentSyncKind.Incremental,
        save: { includeText: false },
      },
      completionProvider: {
        triggerCharacters: ['.', ' '],
        resolveProvider: false,
      },
      hoverProvider: true,
      definitionProvider: true,
      referencesProvider: true,
      documentSymbolProvider: true,
      workspaceSymbolProvider: true,
      renameProvider: { prepareProvider: false },
      signatureHelpProvider: { triggerCharacters: ['(', ','] },
      documentHighlightProvider: true,
      codeActionProvider: {
        codeActionKinds: ['quickfix'],
      },
      documentFormattingProvider: true,
      semanticTokensProvider: {
        legend: { tokenTypes: [...SEMANTIC_TOKEN_TYPES], tokenModifiers: [] },
        full: true,
      },
      workspace: {
        workspaceFolders: { supported: true },
      },
    },
  };
});

connection.onInitialized(() => {
  index.scan();
  void refreshCompiler();
  if (clientCaps.workspace?.didChangeWatchedFiles?.dynamicRegistration) {
    void connection.client.register(DidChangeWatchedFilesNotification.type, {
      watchers: [
        { globPattern: '**/*.pooria' },
        { globPattern: '**/*.por' },
      ],
    }).catch((err) => connection.console.warn(`pooria: watcher registration failed: ${String(err)}`));
  }
});

connection.onDidChangeWatchedFiles((params: DidChangeWatchedFilesParams) => {
  let changed = false;
  for (const event of params.changes) {
    // The editor owns the content of open documents; ignore disk events for them.
    if (documents.get(event.uri)) continue;
    const fsPath = uriToPath(event.uri);
    if (event.type === FileChangeType.Deleted) {
      if (index.get(event.uri)) { index.remove(event.uri); changed = true; }
    } else {
      try {
        const text = fs.readFileSync(fsPath, 'utf8');
        index.update(event.uri, fsPath, text);
        changed = true;
      } catch {
        // File vanished between notification and read.
        if (index.get(event.uri)) { index.remove(event.uri); changed = true; }
      }
    }
  }
  if (changed) {
    // Revalidate open documents whose imports may now resolve differently.
    for (const doc of documents.all()) validate(doc, true);
  }
});

connection.onDidChangeConfiguration((params: DidChangeConfigurationParams) => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const settings = (params.settings ?? {}) as any;
  const c = settings.pooria ?? {};
  const prevPath = cfg.compilerPath;
  const prevTimeout = cfg.timeoutMs;
  cfg = {
    apiBaseUrl: String(c.api?.baseUrl ?? ''),
    compilerPath: String(c.compiler?.path ?? ''),
    checkOnSave: c.check?.onSave !== false,
    checkOnType: c.check?.onType !== false,
    debounceMs: Math.max(0, Number(c.check?.debounceMs ?? 1000) || 0),
    timeoutMs: Math.max(100, Number(c.check?.timeoutMs ?? 10000) || 10000),
    formatEnabled: c.format?.enabled !== false,
    indentSize: Number(c.format?.indentSize ?? 2),
  };
  connection.console.log(`pooria: config changed path '${prevPath}' -> '${cfg.compilerPath}'`);
  if (cfg.compilerPath !== prevPath || cfg.timeoutMs !== prevTimeout) {
    compiler = null;
    void refreshCompiler();
  }
  for (const doc of documents.all()) validate(doc, true);
});

// ---- document events ------------------------------------------------------

documents.onDidOpen((e) => {
  // Prefer the editor's buffer over any stale on-disk copy found by scan().
  // TextDocuments also fires onDidChangeContent for the initial open, which
  // performs validation below; validating here as well would start two checks.
  index.update(e.document.uri, uriToPath(e.document.uri), e.document.getText());
});
documents.onDidChangeContent((e) => {
  // Fires for both the initial open and subsequent incremental changes.
  // Keep the index fresh for navigation and validate only this one event.
  const uri = e.document.uri;
  const p = uriToPath(uri);
  index.update(uri, p, e.document.getText());
  if (cfg.checkOnType) validate(e.document, true);
});
documents.onDidSave((e) => {
  if (cfg.checkOnSave) validate(e.document, false);
});
documents.onDidClose((e) => {
  const uri = e.document.uri;
  const t = debounceTimers.get(uri);
  if (t) clearTimeout(t);
  debounceTimers.delete(uri);
  runningProcs.get(uri)?.abort();
  runningProcs.delete(uri);
  clearOwnerDiagnostics(uri);
  void connection.sendDiagnostics({ uri, diagnostics: [] });
  lastPublished.delete(uri);
  // Do not leave unsaved buffer contents in the workspace index.
  const fsPath = uriToPath(uri);
  if (fsPath) {
    try {
      index.update(uri, fsPath, fs.readFileSync(fsPath, 'utf8'));
    } catch {
      index.remove(uri);
    }
  } else {
    index.remove(uri);
  }
});

// ---- diagnostics (real compiler) -----------------------------------------

function lexDiagnostics(doc: TextDocument): Diagnostic[] {
  const a = analysisOf(doc.uri);
  if (!a) return [];
  return a.lexDiagnostics.map((d) => ({
    range: Range.create(doc.positionAt(d.start), doc.positionAt(Math.min(d.end, doc.getText().length))),
    severity: DiagnosticSeverity.Error,
    message: d.message,
    source: 'pooria',
  }));
}

function validate(doc: TextDocument, debounce: boolean): void {
  const uri = doc.uri;
  const existing = debounceTimers.get(uri);
  if (existing) clearTimeout(existing);
  debounceTimers.delete(uri);
  // Cancel any in-flight or queued check synchronously so an older check can
  // never abort a newer one after an await.
  runningProcs.get(uri)?.abort();
  runningProcs.delete(uri);

  // Cheap, immediate lexer feedback while debouncing / running the compiler.
  publish(uri, lexDiagnostics(doc));

  const ac = new AbortController();
  if (debounce) {
    runningProcs.set(uri, ac);
    debounceTimers.set(uri, setTimeout(() => {
      debounceTimers.delete(uri);
      void runCompilerCheck(doc, ac);
    }, cfg.debounceMs));
  } else {
    void runCompilerCheck(doc, ac);
  }
}

function fallbackToLexer(uri: string, doc: TextDocument): void {
  clearOwnerDiagnostics(uri);
  publish(uri, lexDiagnostics(doc));
}

async function runCompilerCheck(doc: TextDocument, ac: AbortController): Promise<void> {
  const uri = doc.uri;
  if (ac.signal.aborted) return;

  if (!compiler) await refreshCompiler();
  if (ac.signal.aborted) return;
  if (!compiler) {
    fallbackToLexer(uri, doc);
    return;
  }

  const fsPath = uriToPath(uri);
  if (!fsPath) {
    fallbackToLexer(uri, doc);
    return;
  }

  // Same-directory temp file so relative imports resolve relative to the
  // document's directory. Hidden dot-prefix keeps it out of index.scan().
  const dir = path.dirname(fsPath);
  const base = path.basename(fsPath).replace(/\.pooria$/, '');
  const tmp = path.join(dir, `.pooria-check-${process.pid}-${Math.random().toString(36).slice(2, 8)}.pooria`);
  try {
    fs.writeFileSync(tmp, doc.getText(), 'utf8');
  } catch (err) {
    connection.console.warn(`pooria: cannot write temp file: ${String(err)}`);
    fallbackToLexer(uri, doc);
    return;
  }
  tempFiles.add(tmp);
  runningProcs.set(uri, ac);

  let res;
  try {
    res = await runProcess(compiler.path, ['check', tmp], {
      cwd: dir,
      timeoutMs: cfg.timeoutMs,
      signal: ac.signal,
    });
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    tempFiles.delete(tmp);
  }

  if (ac.signal.aborted || runningProcs.get(uri) !== ac) return; // superseded
  runningProcs.delete(uri);

  if (res.timedOut) {
    connection.console.warn(`pooria: check timed out for ${base}`);
    fallbackToLexer(uri, doc);
    return;
  }
  if (res.error && res.code === null) {
    connection.console.error(`pooria: check failed: ${res.error}`);
    compiler = null; // force re-discovery next time
    fallbackToLexer(uri, doc);
    return;
  }

  const diags = parseDiagnostics(res.stderr);
  if (diags.length === 0 && res.code !== 0) {
    const cliErr = parseCliError(res.stderr)?.split(tmp).join(fsPath) ?? null;
    const d: Diagnostic = {
      range: Range.create(0, 0, 0, 1),
      severity: DiagnosticSeverity.Error,
      message: cliErr ?? `por check failed (exit ${res.code})`,
      source: 'pooria',
    };
    setOwnerDiagnostics(uri, new Map([[uri, [d]]]));
    return;
  }

  // Group by file; the temp path maps back to the document's real URI.
  const byFile = new Map<string, Diagnostic[]>();
  for (const d of diags) {
    let file = d.file;
    if (file === tmp || path.resolve(file) === path.resolve(tmp)) {
      file = fsPath;
    } else if (!path.isAbsolute(file)) {
      file = path.resolve(dir, file);
    }
    const targetUri = pathToUri(file);
    const openDoc = documents.get(targetUri);
    let text: string;
    if (targetUri === uri || openDoc) {
      text = (openDoc ?? doc).getText();
    } else {
      try { text = fs.readFileSync(file, 'utf8'); } catch { text = ''; }
    }
    // A watched-file event may not have arrived yet. Analyze the exact text
    // just read from disk rather than snapping to stale index tokens.
    const a = !openDoc && targetUri !== uri
      ? analyze(targetUri, text)
      : index.get(targetUri)?.analysis;
    const diag: Diagnostic = {
      range: compilerDiagnosticRange(text, d.line, d.col, a?.tokens),
      severity: d.severity === 'warning' ? DiagnosticSeverity.Warning : DiagnosticSeverity.Error,
      message: d.message,
      source: 'por',
    };
    const arr = byFile.get(targetUri) ?? [];
    arr.push(diag);
    byFile.set(targetUri, arr);
  }

  setOwnerDiagnostics(uri, byFile);
}

function setOwnerDiagnostics(owner: string, byUri: Map<string, Diagnostic[]>): void {
  const previous = diagnosticsByOwner.get(owner);
  diagnosticsByOwner.set(owner, byUri);
  recomputePublished(new Set([...(previous?.keys() ?? []), ...byUri.keys(), owner]));
}

function clearOwnerDiagnostics(owner: string): void {
  const previous = diagnosticsByOwner.get(owner);
  if (!previous) return;
  diagnosticsByOwner.delete(owner);
  recomputePublished(previous.keys());
}

/** Union diagnostics from every checked document for each affected URI. */
function recomputePublished(uris: Iterable<string>): void {
  for (const uri of uris) {
    const out: Diagnostic[] = [];
    const seen = new Set<string>();
    for (const byUri of diagnosticsByOwner.values()) {
      for (const d of byUri.get(uri) ?? []) {
        const key = `${d.range.start.line}:${d.range.start.character}:${d.range.end.line}:${d.range.end.character}:${d.severity}:${d.source}:${d.message}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(d);
      }
    }
    publish(uri, out);
  }
}

function publish(uri: string, diagnostics: Diagnostic[]): void {
  const keys = new Set(diagnostics.map((d) =>
    `${d.range.start.line}:${d.range.start.character}:${d.range.end.line}:${d.range.end.character}:${d.severity}:${d.source ?? ''}:${d.message}`));
  const prev = lastPublished.get(uri);
  if (prev && prev.size === keys.size && [...keys].every((k) => prev.has(k))) return;
  lastPublished.set(uri, keys);
  void connection.sendDiagnostics({ uri, diagnostics });
}

// ---- analysis helpers -----------------------------------------------------

function analysisOf(uri: string): Analysis | null {
  const entry = index.get(uri);
  if (entry) return entry.analysis;
  const doc = documents.get(uri);
  if (doc) {
    index.update(uri, uriToPath(uri), doc.getText());
    return index.get(uri)?.analysis ?? null;
  }
  return null;
}

function offsetAt(doc: TextDocument, pos: Position): number {
  return doc.offsetAt(pos);
}

/** Find the occurrence covering an offset (word-level). */
function occurrenceAt(a: Analysis, offset: number): Occurrence | null {
  for (const o of a.occurrences) {
    if (offset >= o.start && offset <= o.end) return o;
  }
  return null;
}

function targetKey(target: ResolvedTarget): string | null {
  switch (target.type) {
    case 'symbol': return `sym:${target.uri}#${target.sym.nameStart}`;
    case 'prelude': return `prelude:${target.name}`;
    case 'builtinType': return `type:${target.name}`;
    case 'stdlib': return `std:${target.module}:${target.sym.name}`;
    case 'moduleImport': return `moduleImport:${target.uri ?? `std:${target.name}`}`;
    case 'recordField':
      return `field:${target.uri}#${target.record.nameStart}:${target.field.name}`;
    default: return null;
  }
}

function resolveOccurrence(a: Analysis, occ: Occurrence): ResolvedTarget | null {
  if (occ.resolved.kind === 'prelude') return { type: 'prelude', name: occ.resolved.name };
  if (occ.resolved.kind === 'typeRef' && BUILTIN_TYPES.has(occ.resolved.name)) {
    return { type: 'builtinType', name: occ.resolved.name };
  }
  return index.resolve(a, occ);
}

/** Absolute path of a bundled standard-library source file, if present. */
function bundledLibPath(bundled: string | undefined): string | null {
  if (!bundled) return null;
  for (const base of [
    path.join(__dirname, '..', '..', '..'), // out/src/server → package root
    path.join(__dirname, '..', '..'),       // out/server → package root
    process.cwd(),
  ]) {
    const p = path.join(base, bundled);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/** Find the declaration of `name` inside a bundled stdlib source file. */
function bundledSymbolRange(fsPath: string, name?: string): Range {
  if (!name) return Range.create(0, 0, 0, 0);
  try {
    const a = analyze(pathToUri(fsPath), fs.readFileSync(fsPath, 'utf8'));
    const sym = a.symbols.find((s) => s.name === name);
    if (sym) return Range.create(sym.line, sym.col, sym.line, sym.col + sym.name.length);
  } catch { /* ignore */ }
  return Range.create(0, 0, 0, 0);
}

// ---- completion -----------------------------------------------------------

function apiCompletionKind(kind: string): CompletionItemKind {
  switch (kind.toLowerCase()) {
    case 'function': return CompletionItemKind.Function;
    case 'type': case 'class': return CompletionItemKind.Class;
    case 'module': return CompletionItemKind.Module;
    case 'variable': return CompletionItemKind.Variable;
    case 'field': return CompletionItemKind.Field;
    case 'keyword': return CompletionItemKind.Keyword;
    default: return CompletionItemKind.Text;
  }
}

connection.onCompletion(async (params: CompletionParams): Promise<CompletionItem[]> => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return [];
  if (cfg.apiBaseUrl) {
    const line = doc.getText().split(/\r?\n/)[params.position.line] ?? '';
    const data = await new PooriaApiBridge(cfg.apiBaseUrl).post('/api/completion', {
      source: doc.getText(), line: params.position.line, col: utf8Column(line, params.position.character),
    });
    if (isRecord(data) && Array.isArray(data.items)) {
      const mapped = data.items.filter(isRecord).map((item): CompletionItem => ({
        label: apiString(item.label), kind: apiCompletionKind(apiString(item.kind)),
        detail: apiString(item.detail) || undefined,
        documentation: apiString(item.documentation) || undefined,
        insertText: apiString(item.label),
      })).filter(item => item.label);
      if (mapped.length) return mapped;
    }
  }
  const a = analysisOf(doc.uri);
  if (!a) return [];
  const offset = offsetAt(doc, params.position);
  const text = doc.getText();
  const before = text.slice(0, offset);

  // Never offer code completions inside comments or string literals, except
  // for quoted module paths inside a `use "..."` statement.
  const cur = a.tokens.find((t) => t.kind !== 'eof' && offset >= t.start && offset < t.end);
  if (cur && (cur.kind === 'comment' || cur.kind === 'string' ||
      (cur.kind === 'error' && cur.text.startsWith('"')))) {
    const quotedUse = before.match(/\buse\s+"([^"]*)$/);
    if (!quotedUse) return [];
  }

  // after `use ` → stdlib module names, or quoted relative file paths
  const useMatch = before.match(/\buse\s+(?:"([^"]*)|([\w]*))$/);
  if (useMatch) {
    const quoted = useMatch[1];
    const bare = useMatch[2] ?? '';
    const items: CompletionItem[] = [];
    if (quoted !== undefined) {
      const replaceRange = Range.create(doc.positionAt(offset - quoted.length - 1), params.position);
      for (const f of index.all()) {
        const rel = importPathBetween(uriToPath(a.uri), f.fsPath).replace(/\.(pooria|por)$/, '');
        if (quoted && !rel.startsWith(quoted)) continue;
        items.push({
          label: `"${rel}"`,
          kind: CompletionItemKind.Module,
          detail: `workspace module (${path.basename(f.fsPath)})`,
          textEdit: TextEdit.replace(replaceRange, `"${rel}"`),
        });
      }
    } else {
      for (const m of STDLIB) {
        if (bare && !m.name.startsWith(bare)) continue;
        items.push({
          label: m.name,
          kind: CompletionItemKind.Module,
          detail: 'POORIA standard library module',
          documentation: moduleDoc(m.name),
          insertText: m.name,
        });
      }
      for (const f of index.all()) {
        const base = path.basename(f.fsPath, '.pooria');
        if (base === 'main') continue;
        const rel = importPathBetween(uriToPath(a.uri), f.fsPath).replace(/\.(pooria|por)$/, '');
        const label = `"${rel}"`;
        if (bare && !label.startsWith(bare)) continue;
        items.push({
          label,
          kind: CompletionItemKind.Module,
          detail: `workspace module (${path.basename(f.fsPath)})`,
          insertText: label,
        });
      }
      for (const name of index.packageNames()) {
        if (bare && !name.startsWith(bare)) continue;
        items.push({
          label: name,
          kind: CompletionItemKind.Module,
          detail: 'installed POORIA package',
          insertText: name,
        });
      }
    }
    return items;
  }

  // after `Qualifier.` → module members or record fields (`p.x`)
  const memberMatch = before.match(/([A-Za-z_][A-Za-z0-9_]*)\.\s*([A-Za-z0-9_]*)$/);
  if (memberMatch) {
    const qualifier = memberMatch[1];
    const prefix = memberMatch[2];
    const imp = a.imports.find((i) => i.name === qualifier);
    if (imp) {
      const target = index.resolveImport(imp, a.uri, uriToPath(a.uri));
      const out: CompletionItem[] = [];
      if (target?.kind === 'stdlib') {
        for (const s of target.module.symbols) {
          if (prefix && !s.name.startsWith(prefix)) continue;
          out.push(stdlibCompletion(s, target.module.name));
        }
      } else if (target?.kind === 'file') {
        for (const s of target.entry.analysis.symbols) {
          if (prefix && !s.name.startsWith(prefix)) continue;
          out.push({
            label: s.name,
            kind: symbolCompletionKind(s.kind),
            detail: s.detail,
            documentation: s.doc ? { kind: 'markdown', value: s.doc } : undefined,
          });
        }
      }
      return out;
    }
    // Record field access on a value whose type was inferred from an
    // annotation or record literal (`let p be Point { ... }.`, `p.`).
    const recvOcc = a.occurrences
      .filter((o) => o.name === qualifier && o.end <= offset && o.resolved.kind === 'symbol')
      .pop();
    if (recvOcc && recvOcc.resolved.kind === 'symbol') {
      const decl = lookupDecl(a, recvOcc.resolved.declId);
      const valueType = decl?.kind === 'symbol' ? decl.sym.valueType : undefined;
      if (valueType) {
        const rec = index.recordOfValueType(a, valueType);
        const out: CompletionItem[] = [];
        for (const f of rec?.record.fields ?? []) {
          if (prefix && !f.name.startsWith(prefix)) continue;
          out.push({
            label: f.name,
            kind: CompletionItemKind.Field,
            detail: `as ${f.type}`,
            sortText: '0' + f.name,
          });
        }
        return out;
      }
    }
    return [];
  }

  // after `as ` → type names
  if (/\bas\s+[\w]*$/.test(before)) {
    const items: CompletionItem[] = [];
    const word = before.match(/[\w]*$/)?.[0] ?? '';
    for (const t of BUILTIN_TYPES) {
      if (word && !t.startsWith(word)) continue;
      items.push({
        label: t,
        kind: CompletionItemKind.TypeParameter,
        detail: BUILTIN_TYPE_DOCS[t],
      });
    }
    for (const s of a.symbols.filter((x) => x.kind === 'record')) {
      if (word && !s.name.startsWith(word)) continue;
      items.push({ label: s.name, kind: CompletionItemKind.Struct, detail: s.detail });
    }
    for (const imp of a.imports) {
      const target = index.resolveImport(imp, a.uri, uriToPath(a.uri));
      const syms = target?.kind === 'file'
        ? target.entry.analysis.symbols
        : target?.kind === 'stdlib' ? target.module.symbols : [];
      for (const s of syms) {
        if (s.kind !== 'record' || (word && !s.name.startsWith(word))) continue;
        items.push({
          label: `${imp.name}.${s.name}`,
          kind: CompletionItemKind.Struct,
          detail: s.detail,
        });
      }
    }
    return items;
  }

  // default: visible symbols + prelude + builtin types + keywords.
  // Local declarations shadow prelude/keywords with the same name.
  const items: CompletionItem[] = [];
  const seen = new Set<string>();
  const word = before.match(/[A-Za-z_][A-Za-z0-9_]*$/)?.[0] ?? '';
  const push = (item: CompletionItem): void => {
    if (seen.has(item.label)) return;
    seen.add(item.label);
    items.push(item);
  };
  for (const s of visibleSymbols(a, offset)) {
    if (word && !s.name.startsWith(word)) continue;
    push({
      label: s.name,
      kind: symbolCompletionKind(s.kind),
      detail: s.detail,
      documentation: s.doc ? { kind: 'markdown', value: s.doc } : undefined,
      sortText: '0' + s.name,
    });
  }
  // Imported record types are usable bare (`Point { ... }`); functions and
  // variables must be qualified (`helpers.triple`) and are offered after the
  // `Qualifier.` prefix above.
  for (const imp of a.imports) {
    const target = index.resolveImport(imp, a.uri, uriToPath(a.uri));
    const syms = target?.kind === 'file'
      ? target.entry.analysis.symbols
      : target?.kind === 'stdlib' ? target.module.symbols : [];
    for (const sym of syms) {
      if (sym.kind !== 'record' || (word && !sym.name.startsWith(word))) continue;
      push({
        label: sym.name,
        kind: CompletionItemKind.Struct,
        detail: `${imp.name} — ${sym.detail}`,
        documentation: sym.doc ? { kind: 'markdown', value: sym.doc } : undefined,
        sortText: '0' + sym.name,
      });
    }
  }
  for (const p of PRELUDE_ENTRIES) {
    if (word && !p.name.startsWith(word)) continue;
    push({
      label: p.name,
      kind: CompletionItemKind.Function,
      detail: p.signature,
      documentation: { kind: 'markdown', value: p.doc },
      sortText: '1' + p.name,
    });
  }
  for (const t of BUILTIN_TYPES) {
    if (word && !t.startsWith(word)) continue;
    push({
      label: t, kind: CompletionItemKind.TypeParameter,
      detail: BUILTIN_TYPE_DOCS[t], sortText: '2' + t,
    });
  }
  for (const k of KEYWORDS) {
    if (word && !k.startsWith(word)) continue;
    push({ label: k, kind: CompletionItemKind.Keyword, sortText: '3' + k });
  }
  return items;
});

function symbolCompletionKind(kind: string): CompletionItemKind {
  switch (kind) {
    case 'function':
    case 'native': return CompletionItemKind.Function;
    case 'record': return CompletionItemKind.Struct;
    case 'field': return CompletionItemKind.Field;
    case 'module': return CompletionItemKind.Module;
    case 'parameter': return CompletionItemKind.Variable;
    default: return CompletionItemKind.Variable;
  }
}

function stdlibCompletion(s: { name: string; kind: string; detail: string; doc?: string }, mod: string): CompletionItem {
  return {
    label: s.name,
    kind: symbolCompletionKind(s.kind),
    detail: `${mod}: ${s.detail}`,
    documentation: s.doc ? { kind: 'markdown', value: s.doc } : undefined,
  };
}

function moduleDoc(name: string): MarkupContent {
  const m = stdlibModule(name);
  if (!m) return { kind: 'plaintext', value: `module ${name}` };
  const list = m.symbols.map((s) => `- \`${s.detail}\``).join('\n');
  return { kind: 'markdown', value: `Standard library module **${name}**\n\n${list}` };
}

// ---- hover ----------------------------------------------------------------

connection.onHover(async (params): Promise<Hover | null> => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;
  if (cfg.apiBaseUrl) {
    const source = doc.getText();
    const line = source.split(/\r?\n/)[params.position.line] ?? '';
    const data = await new PooriaApiBridge(cfg.apiBaseUrl).post('/api/hover', {
      source, line: params.position.line, col: utf8Column(line, params.position.character),
    });
    if (isRecord(data) && data.found === true) {
      const signature = apiString(data.signature);
      const documentation = apiString(data.documentation);
      const value = [signature ? codeBlock(signature) : '', documentation].filter(Boolean).join('\n\n---\n\n');
      const word = apiString(data.word);
      const start = Math.max(0, params.position.character - word.length);
      return { contents: { kind: 'markdown', value }, range: Range.create(params.position.line, start, params.position.line, start + word.length) };
    }
    if (data !== null) return null;
  }
  const a = analysisOf(doc.uri);
  if (!a) return null;
  const offset = offsetAt(doc, params.position);
  const occ = occurrenceAt(a, offset);
  if (!occ) return null;
  const target = resolveOccurrence(a, occ);
  if (!target) return null;

  let md: string;
  switch (target.type) {
    case 'symbol':
      md = codeBlock(target.sym.detail) + (target.sym.doc ? `\n\n---\n\n${target.sym.doc}` : '');
      break;
    case 'prelude': {
      const p = preludeEntry(target.name);
      if (!p) return null;
      md = codeBlock(p.signature) + `\n\n---\n\n${p.doc}\n\n*POORIA prelude (always in scope).*`;
      break;
    }
    case 'builtinType':
      md = codeBlock(target.name) + `\n\n${BUILTIN_TYPE_DOCS[target.name] ?? ''}`;
      break;
    case 'stdlib':
      md = codeBlock(target.sym.detail) +
        (target.sym.doc ? `\n\n---\n\n${target.sym.doc}` : '') +
        `\n\n*Standard library: ${target.module}.*`;
      break;
    case 'moduleImport':
      md = codeBlock(`module ${target.name}`) +
        (target.doc ? `\n\n---\n\n${target.doc}` : '') +
        (target.bundled ? '\n\n*Standard library module.*' : '\n\n*Workspace module.*');
      break;
    case 'recordField':
      md = codeBlock(`${target.record.name}.${target.field.name} as ${target.field.type}`);
      break;
    default:
      return null;
  }
  return {
    contents: { kind: 'markdown', value: md },
    range: Range.create(doc.positionAt(occ.start), doc.positionAt(occ.end)),
  } satisfies Hover;
});

function codeBlock(s: string): string {
  return '```pooria\n' + s + '\n```';
}

// ---- definition -----------------------------------------------------------

connection.onDefinition((params: DefinitionParams): Location | null => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;
  const a = analysisOf(doc.uri);
  if (!a) return null;
  const offset = offsetAt(doc, params.position);
  const occ = occurrenceAt(a, offset);
  if (!occ) return null;
  const target = resolveOccurrence(a, occ);
  if (!target) return null;

  switch (target.type) {
    case 'symbol':
      return Location.create(target.uri, Range.create(
        target.sym.line, target.sym.col,
        target.sym.line, target.sym.col + target.sym.name.length));
    case 'recordField':
      return Location.create(target.uri, Range.create(
        target.field.line, target.field.col,
        target.field.line, target.field.col + target.field.name.length));
    case 'stdlib': {
      // jump to the declaration inside the bundled stdlib source
      const libPath = bundledLibPath(stdlibModule(target.module)?.bundled);
      return libPath
        ? Location.create(pathToUri(libPath), bundledSymbolRange(libPath, target.sym.name))
        : null;
    }
    case 'moduleImport':
      if (target.uri) return Location.create(target.uri, Range.create(0, 0, 0, 0));
      const libPath = bundledLibPath(target.bundled);
      return libPath ? Location.create(pathToUri(libPath), bundledSymbolRange(libPath)) : null;
    default:
      return null; // prelude / builtin types: no source location
  }
});

// ---- references -----------------------------------------------------------

function allReferences(target: ResolvedTarget): { uri: string; occ: Occurrence }[] {
  const key = targetKey(target);
  if (!key) return [];
  const out: { uri: string; occ: Occurrence }[] = [];
  for (const f of index.all()) {
    for (const occ of f.analysis.occurrences) {
      const t = resolveOccurrence(f.analysis, occ);
      if (t && targetKey(t) === key) out.push({ uri: f.uri, occ });
    }
  }
  return out;
}

function isDeclaration(target: ResolvedTarget, r: { uri: string; occ: Occurrence }): boolean {
  switch (target.type) {
    case 'symbol':
      return r.uri === target.uri && r.occ.start === target.sym.nameStart;
    case 'recordField':
      return r.uri === target.uri && r.occ.start === target.field.start;
    default:
      return false;
  }
}

connection.onReferences((params: ReferenceParams): Location[] => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return [];
  const a = analysisOf(doc.uri);
  if (!a) return [];
  const offset = offsetAt(doc, params.position);
  const occ = occurrenceAt(a, offset);
  if (!occ) return [];
  const target = resolveOccurrence(a, occ);
  if (!target) return [];
  const includeDeclaration = params.context.includeDeclaration !== false;
  return allReferences(target)
    .filter((r) => includeDeclaration || !isDeclaration(target, r))
    .map((r) => Location.create(r.uri, Range.create(
      r.occ.line, r.occ.col, r.occ.line, r.occ.col + r.occ.name.length)));
});

// ---- rename ---------------------------------------------------------------

connection.onRenameRequest((params: RenameParams): WorkspaceEdit | null => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;
  const a = analysisOf(doc.uri);
  if (!a) return null;
  const offset = offsetAt(doc, params.position);
  const occ = occurrenceAt(a, offset);
  if (!occ) return null;
  const target = resolveOccurrence(a, occ);
  if (!target) return null;
  // only user-declared symbols are renameable
  if (target.type !== 'symbol' && target.type !== 'recordField') return null;

  const refs = allReferences(target);
  const changes: Record<string, { range: Range; newText: string }[]> = {};
  for (const r of refs) {
    const arr = changes[r.uri] ?? [];
    arr.push({
      range: Range.create(r.occ.line, r.occ.col, r.occ.line, r.occ.col + r.occ.name.length),
      newText: params.newName,
    });
    changes[r.uri] = arr;
  }
  return { changes };
});

// ---- document symbols -----------------------------------------------------

connection.onDocumentSymbol((params): DocumentSymbol[] => {
  const a = analysisOf(params.textDocument.uri);
  if (!a) return [];
  return a.symbols.map((s) => {
    const sym: DocumentSymbol = {
      name: s.name,
      detail: s.detail,
      kind: symbolSymbolKind(s.kind),
      range: Range.create(s.line, s.col, s.line, s.col + s.name.length),
      selectionRange: Range.create(s.line, s.col, s.line, s.col + s.name.length),
    };
    if (s.kind === 'record' && s.fields?.length) {
      sym.children = s.fields.map((f) => ({
        name: f.name,
        detail: `as ${f.type}`,
        kind: SymbolKind.Field,
        range: Range.create(f.line, f.col, f.line, f.col + f.name.length),
        selectionRange: Range.create(f.line, f.col, f.line, f.col + f.name.length),
      }));
    }
    return sym;
  });
});

function symbolSymbolKind(kind: string): SymbolKind {
  switch (kind) {
    case 'function': return SymbolKind.Function;
    case 'native': return SymbolKind.Function;
    case 'record': return SymbolKind.Struct;
    case 'module': return SymbolKind.Module;
    case 'field': return SymbolKind.Field;
    default: return SymbolKind.Variable;
  }
}

// ---- workspace symbols ----------------------------------------------------

connection.onWorkspaceSymbol((params: WorkspaceSymbolParams): SymbolInformation[] => {
  const q = params.query.toLowerCase();
  const out: SymbolInformation[] = [];
  for (const f of index.all()) {
    for (const s of f.analysis.symbols) {
      if (!q || s.name.toLowerCase().includes(q)) {
        out.push({
          name: s.name,
          kind: symbolSymbolKind(s.kind),
          location: Location.create(f.uri, Range.create(
            s.line, s.col, s.line, s.col + s.name.length)),
        });
      }
      if (out.length >= 500) return out;
    }
  }
  return out;
});

// ---- signature help -------------------------------------------------------

connection.onSignatureHelp(async (params: SignatureHelpParams): Promise<SignatureHelp | null> => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;
  if (cfg.apiBaseUrl) {
    const source = doc.getText();
    const line = source.split(/\r?\n/)[params.position.line] ?? '';
    const data = await new PooriaApiBridge(cfg.apiBaseUrl).post('/api/signature', {
      source, line: params.position.line, col: utf8Column(line, params.position.character),
    });
    if (isRecord(data)) {
      if (data.found !== true) return null;
      const signature = apiString(data.signature);
      if (!signature) return null;
      return { signatures: [{ label: signature, documentation: apiString(data.documentation) || undefined }],
        activeSignature: 0, activeParameter: apiNumber(data.active_parameter) };
    }
  }
  const a = analysisOf(doc.uri);
  if (!a) return null;
  const offset = offsetAt(doc, params.position);

  // innermost call containing the cursor
  let call = null as Analysis['calls'][number] | null;
  for (const c of a.calls) {
    if (offset >= c.openParen && offset <= c.closeParen) {
      if (!call || c.openParen > call.openParen) call = c;
    }
  }
  if (!call) return null;

  let detail: string | undefined;
  let paramsList: { name: string; type: string }[] | undefined;
  let docText: string | undefined;

  if (call.calleeModule) {
    const imp = a.imports.find((i) => i.name === call.calleeModule);
    if (imp) {
      const target = index.resolveImport(imp, a.uri, uriToPath(a.uri));
      const sym = target?.kind === 'stdlib'
        ? target.module.symbols.find((s) => s.name === call.calleeName)
        : target?.kind === 'file'
          ? target.entry.analysis.symbols.find((s) => s.name === call.calleeName)
          : undefined;
      if (sym) {
        detail = sym.detail;
        paramsList = sym.params;
        docText = sym.doc;
      }
    }
  } else {
    const visible = visibleSymbols(a, call.openParen);
    const sym = visible.find((s) =>
      s.name === call.calleeName && (s.kind === 'function' || s.kind === 'native'));
    if (sym) {
      detail = sym.detail;
      paramsList = sym.params;
      docText = sym.doc;
    } else {
      const p = preludeEntry(call.calleeName);
      if (p) {
        detail = p.signature;
        docText = p.doc;
        paramsList = parsePreludeParams(p.signature);
      }
    }
  }
  if (!detail) return null;

  let active = 0;
  for (const m of call.argMarkers) {
    if (offset > m) active++;
  }
  if (paramsList) active = Math.min(active, Math.max(0, paramsList.length - 1));
  else active = 0;

  const sig: SignatureInformation = {
    label: detail,
    parameters: (paramsList ?? []).map((p) => ({ label: `${p.name} as ${p.type}` })),
    documentation: docText ? { kind: 'markdown', value: docText } : undefined,
  };
  return { signatures: [sig], activeSignature: 0, activeParameter: active };
});

function parsePreludeParams(sig: string): { name: string; type: string }[] {
  const inner = sig.slice(sig.indexOf('(') + 1, sig.indexOf(')'));
  if (!inner.trim()) return [];
  return inner.split(',').map((p) => {
    const [name, ...rest] = p.trim().split(/\s+/);
    return { name, type: rest.join(' ') };
  });
}

// ---- document highlights --------------------------------------------------

connection.onDocumentHighlight((params: DocumentHighlightParams): DocumentHighlight[] => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return [];
  const a = analysisOf(doc.uri);
  if (!a) return [];
  const offset = offsetAt(doc, params.position);
  const occ = occurrenceAt(a, offset);
  if (!occ) return [];
  const target = resolveOccurrence(a, occ);
  if (!target) return [];
  const key = targetKey(target);
  if (!key) return [];
  const out: DocumentHighlight[] = [];
  for (const o of a.occurrences) {
    const t = resolveOccurrence(a, o);
    if (t && targetKey(t) === key) {
      out.push({
        range: Range.create(o.line, o.col, o.line, o.col + o.name.length),
        kind: DocumentHighlightKind.Text,
      });
    }
  }
  return out;
});

// ---- code actions ---------------------------------------------------------

connection.onCodeAction((params: CodeActionParams): CodeAction[] => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return [];
  const a = analysisOf(doc.uri);
  if (!a) return [];
  const out: CodeAction[] = [];

  for (const d of params.context.diagnostics) {
    const msg = d.message;

    // undefined name → add a `use` if some stdlib/workspace module provides it
    const undef = msg.match(/^undefined name '(\w+)'$/);
    if (undef) {
      const name = undef[1];
      const stdlibModules = [...new Set(findStdlibMembers(name).map((h) => h.module))];
      // a missing stdlib module import: `Math.sqrt` without `use Math.`
      if (STDLIB.some((m) => m.name === name) && !stdlibModules.length) {
        out.push({
          title: `Add 'use ${name}.'`,
          kind: 'quickfix',
          diagnostics: [d],
          edit: {
            changes: {
              [doc.uri]: [TextEdit.insert(importInsertPosition(a), `use ${name}.\n`)],
            },
          },
        });
      }
      for (const module of stdlibModules) {
        const edits: TextEdit[] = [
          TextEdit.insert(importInsertPosition(a), `use ${module}.\n`),
        ];
        // spec §8: members are reachable as `Name.member` — qualify a bare
        // call so the result actually compiles
        const occ = a.occurrences.find(
          (o) => o.name === name && o.line === d.range.start.line);
        if (occ) {
          edits.push(TextEdit.replace(
            Range.create(occ.line, occ.col, occ.line, occ.col + occ.name.length),
            `${module}.${name}`));
        }
        out.push({
          title: `Add 'use ${module}.' and qualify as ${module}.${name}`,
          kind: 'quickfix',
          diagnostics: [d],
          isPreferred: true,
          edit: { changes: { [doc.uri]: edits } },
        });
      }
      // a module qualifier used without `use` (`helpers.triple` with no import)
      for (const f of index.all()) {
        if (f.uri === doc.uri) continue;
        if (path.basename(f.fsPath, '.pooria') === name) {
          const rel = importPathBetween(uriToPath(doc.uri), f.fsPath);
          out.push({
            title: `Add 'use "${rel}".'`,
            kind: 'quickfix',
            diagnostics: [d],
            edit: {
              changes: {
                [doc.uri]: [TextEdit.insert(importInsertPosition(a), `use "${rel}".\n`)],
              },
            },
          });
        }
      }
      // workspace modules exporting the name
      for (const f of index.all()) {
        if (f.uri === doc.uri) continue;
        if (f.analysis.symbols.some((s) => s.name === name &&
            (s.kind === 'function' || s.kind === 'native' || s.kind === 'record' ||
             s.kind === 'variable'))) {
          const rel = importPathBetween(uriToPath(doc.uri), f.fsPath);
          const modName = path.basename(f.fsPath, '.pooria');
          const edits: TextEdit[] = [
            TextEdit.insert(importInsertPosition(a), `use "${rel}".\n`),
          ];
          const occ = a.occurrences.find(
            (o) => o.name === name && o.line === d.range.start.line);
          if (occ) {
            edits.push(TextEdit.replace(
              Range.create(occ.line, occ.col, occ.line, occ.col + occ.name.length),
              `${modName}.${name}`));
          }
          out.push({
            title: `Add 'use "${rel}".' and qualify as ${modName}.${name}`,
            kind: 'quickfix',
            diagnostics: [d],
            edit: { changes: { [doc.uri]: edits } },
          });
        }
      }
    }

    // unknown module → closest name
    const unk = msg.match(/^unknown module '([^']+)'/);
    if (unk) {
      const name = unk[1];
      const candidates = [
        ...STDLIB.map((m) => m.name),
        ...index.all().map((f) => path.basename(f.fsPath, '.pooria')),
        ...a.imports.map((i) => i.name),
      ];
      const best = candidates
        .map((c) => ({ c, d: editDistance(name.toLowerCase(), c.toLowerCase()) }))
        .filter((x) => x.d > 0 && x.d <= 2)
        .sort((x, y) => x.d - y.d)[0];
      if (best) {
        const imp = a.imports.find((i) => i.name === name ||
          (i.path && i.path.includes(name)));
        if (imp) {
          out.push({
            title: `Did you mean '${best.c}'?`,
            kind: 'quickfix',
            diagnostics: [d],
            edit: {
              changes: {
                [doc.uri]: [{
                  range: Range.create(imp.line, imp.col, imp.line, imp.col + name.length),
                  newText: best.c,
                }],
              },
            },
          });
        }
      }
    }
  }
  return out;
});

function importInsertPosition(a: Analysis): Position {
  if (a.imports.length) {
    const last = a.imports.reduce((m, i) => Math.max(m, i.line), 0);
    return Position.create(last + 1, 0);
  }
  return Position.create(0, 0);
}

function importPathBetween(fromFile: string, toFile: string): string {
  const rel = path.relative(path.dirname(fromFile), toFile).replace(/\\/g, '/');
  return rel.replace(/\.(pooria|por)$/, '');
}

// ---- formatting -----------------------------------------------------------

connection.onDocumentFormatting(async (params: DocumentFormattingParams): Promise<TextEdit[]> => {
  if (!cfg.formatEnabled) return [];
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return [];
  let formatted: string;
  if (cfg.apiBaseUrl) {
    const data = await new PooriaApiBridge(cfg.apiBaseUrl, 10000).post('/api/format', { source: doc.getText() });
    if (isRecord(data) && data.ok === true && typeof data.source === 'string') formatted = data.source;
    else formatted = formatPoria(doc.getText(), { indentSize: cfg.indentSize });
  } else formatted = formatPoria(doc.getText(), { indentSize: cfg.indentSize });
  if (formatted === doc.getText()) return [];
  const end = doc.positionAt(doc.getText().length);
  return [{ range: Range.create(Position.create(0, 0), end), newText: formatted }];
});

// ---- semantic tokens ------------------------------------------------------

connection.languages.semanticTokens.on((params): SemanticTokens => {
  const a = analysisOf(params.textDocument.uri);
  if (!a) return { data: [] };
  return { data: semanticTokensFull(a, index) };
});

// ---- lifecycle ------------------------------------------------------------

process.on('exit', () => {
  for (const t of tempFiles) {
    try { fs.unlinkSync(t); } catch { /* ignore */ }
  }
});

documents.listen(connection);
connection.listen();
