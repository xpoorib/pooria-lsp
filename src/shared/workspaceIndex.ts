/**
 * Workspace index: parses every .pooria file once and resolves cross-module
 * references (imports, record fields, stdlib members via the catalog).
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  Analysis, SymbolInfo, FieldInfo, ImportInfo, analyze, declIdOf, Occurrence,
} from './analyzer';
import stdlib from './stdlib.json';

export interface StdlibSymbol {
  name: string;
  kind: string;
  detail: string;
  doc?: string;
  params?: { name: string; type: string }[];
  ret?: string;
  fields?: { name: string; type: string }[];
}
export interface StdlibModule {
  name: string;
  /** path of the bundled copy inside the extension, if present */
  bundled?: string;
  /** module header comment from the library source, when present */
  doc?: string;
  symbols: StdlibSymbol[];
}

export const STDLIB: StdlibModule[] = (stdlib as { modules: StdlibModule[] }).modules;

export function stdlibModule(name: string): StdlibModule | undefined {
  return STDLIB.find((m) => m.name === name);
}

/** All stdlib symbols named `name` with their module. */
export function findStdlibMembers(name: string): { module: string; sym: StdlibSymbol }[] {
  const out: { module: string; sym: StdlibSymbol }[] = [];
  for (const m of STDLIB) {
    for (const s of m.symbols) {
      if (s.name === name) out.push({ module: m.name, sym: s });
    }
  }
  return out;
}

export interface FileEntry {
  uri: string;
  fsPath: string;
  text: string;
  analysis: Analysis;
}

export type ResolvedTarget =
  | { type: 'symbol'; uri: string; sym: SymbolInfo }
  | { type: 'prelude'; name: string }
  | { type: 'builtinType'; name: string }
  | { type: 'stdlib'; module: string; sym: StdlibSymbol }
  | { type: 'moduleImport'; name: string; uri?: string; bundled?: string; doc?: string }
  | { type: 'recordField'; uri: string; record: SymbolInfo; field: { name: string; type: string; line: number; col: number; start: number; end: number } };

export class WorkspaceIndex {
  private files = new Map<string, FileEntry>();
  private roots: string[] = [];

  setRoots(roots: string[]): void {
    this.roots = roots;
  }

  getRoots(): string[] {
    return this.roots;
  }

  all(): FileEntry[] {
    return [...this.files.values()];
  }

  get(uri: string): FileEntry | undefined {
    return this.files.get(uri);
  }

  update(uri: string, fsPath: string, text: string): void {
    this.files.set(uri, { uri, fsPath, text, analysis: analyze(uri, text) });
  }

  remove(uri: string): void {
    this.files.delete(uri);
  }

  clear(): void {
    this.files.clear();
  }

  /** Recursively scan roots for .pooria files (skips dot-dirs, node_modules, out). */
  scan(): void {
    const skip = new Set(['node_modules', '.git', '.vscode', 'out', 'dist', '.pooria-check']);
    const walk = (dir: string, depth: number): void => {
      if (depth > 12) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name.startsWith('.') && e.name !== '.') continue;
        if (e.isDirectory()) {
          if (skip.has(e.name)) continue;
          walk(path.join(dir, e.name), depth + 1);
        } else if (e.isFile() && (e.name.endsWith('.pooria') || e.name.endsWith('.por'))) {
          const fsPath = path.join(dir, e.name);
          const uri = pathToUri(fsPath);
          if (this.files.has(uri)) continue;
          try {
            const text = fs.readFileSync(fsPath, 'utf8');
            this.files.set(uri, { uri, fsPath, text, analysis: analyze(uri, text) });
          } catch {
            /* unreadable file: skip */
          }
        }
      }
    };
    for (const r of this.roots) {
      walk(r, 0);
      // Spec §8 / pkgman.c: installed packages live in
      // <root>/.pooria/packages/<name>/<version>/, hidden from ordinary scans.
      walk(path.join(r, '.pooria', 'packages'), 0);
    }
  }

  /** Names of installed packages discovered under .pooria/packages/. */
  packageNames(): string[] {
    const out = new Set<string>();
    const re = /[\\/]\.pooria[\\/]packages[\\/]([^\\/]+)[\\/]/;
    for (const f of this.files.values()) {
      const m = f.fsPath.match(re);
      if (m) out.add(m[1]);
    }
    return [...out].sort();
  }

  /** Entry point of an installed package's module, per its pooria.json. */
  packageEntry(name: string): FileEntry | null {
    const re = /[\\/]\.pooria[\\/]packages[\\/]([^\\/]+)[\\/][^\\/]+[\\/]/;
    for (const f of this.files.values()) {
      const m = f.fsPath.match(re);
      if (!m || m[1] !== name) continue;
      const pkgDir = f.fsPath.slice(0, (m.index ?? 0) + m[0].length - 1);
      let main = 'main.pooria';
      try {
        const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, 'pooria.json'), 'utf8'));
        if (typeof manifest.main === 'string') main = manifest.main;
      } catch { /* default main */ }
      if (path.resolve(f.fsPath) === path.resolve(pkgDir, main)) return f;
    }
    return null;
  }

  /**
   * Resolve `import` from the file at fromUri to a module:
   * stdlib by name, files by relative path.
   */
  resolveImport(
    imp: ImportInfo,
    fromUri: string,
    fromFsPath: string,
  ): { kind: 'stdlib'; module: StdlibModule } | { kind: 'file'; entry: FileEntry } | null {
    if (!imp.path) {
      const m = stdlibModule(imp.name);
      if (m) return { kind: 'stdlib', module: m };
      const pkg = this.packageEntry(imp.name);
      return pkg ? { kind: 'file', entry: pkg } : null;
    }
    const base = path.dirname(fromFsPath);
    const p = path.resolve(base, imp.path);
    // Spec §8: extension optional; `.pooria` is tried first, then legacy `.por`.
    // If the basename already carries an extension, use the path verbatim.
    const basename = path.basename(imp.path);
    const candidates = basename.includes('.') ? [p] : [`${p}.pooria`, `${p}.por`];
    for (const cand of candidates) {
      const entry = this.files.get(pathToUri(cand));
      if (entry) return { kind: 'file', entry };
    }
    return null;
  }

  /** Resolve a `Mod.member` occurrence. */
  resolveMember(a: Analysis, occ: Occurrence): ResolvedTarget | null {
    const r = occ.resolved;
    if (r.kind !== 'member') return null;
    const imp = a.imports[r.importIndex];
    if (!imp) return null;
    const from = this.files.get(a.uri);
    const fromFs = from ? from.fsPath : uriToPath(a.uri);
    const target = this.resolveImport(imp, a.uri, fromFs);
    if (!target) return null;
    if (target.kind === 'stdlib') {
      const sym = target.module.symbols.find((s) => s.name === r.member);
      return sym ? { type: 'stdlib', module: target.module.name, sym } : null;
    }
    const sym = target.entry.analysis.symbols.find((s) => s.name === r.member);
    return sym ? { type: 'symbol', uri: target.entry.uri, sym } : null;
  }

  /** Resolve an occurrence to a target (definition source). */
  resolve(a: Analysis, occ: Occurrence): ResolvedTarget | null {
    const r = occ.resolved;
    switch (r.kind) {
      case 'symbol': {
        const entry = this.files.get(a.uri);
        const sym = symbolMap(entry?.analysis ?? a).get(r.declId) ?? symbolMap(a).get(r.declId);
        if (sym) return { type: 'symbol', uri: a.uri, sym };
        // `type Point { x as Int }`: the analyzer records field name
        // occurrences as symbol declIds, but fields are FieldInfo, not
        // SymbolInfo. Resolve them to their record field declaration.
        const fd = fieldDeclMap(entry?.analysis ?? a).get(r.declId) ?? fieldDeclMap(a).get(r.declId);
        return fd ? { type: 'recordField', uri: a.uri, ...fd } : null;
      }
      case 'prelude':
        return { type: 'prelude', name: r.name };
      case 'module': {
        // definition of a module import = its file or bundled stdlib source
        const imp = a.imports[r.importIndex];
        if (!imp) return null;
        if (!imp.path) {
          const m = stdlibModule(imp.name);
          if (m) return { type: 'moduleImport', name: m.name, bundled: m.bundled, doc: m.doc };
          const pkg = this.packageEntry(imp.name);
          return pkg ? { type: 'moduleImport', name: imp.name, uri: pkg.uri } : null;
        }
        const from = this.files.get(a.uri);
        const target = this.resolveImport(imp, a.uri, from ? from.fsPath : uriToPath(a.uri));
        return target && target.kind === 'file'
          ? { type: 'moduleImport', name: imp.name, uri: target.entry.uri }
          : null;
      }
      case 'member':
        return this.resolveMember(a, occ);
      case 'typeRef': {
        const entry = this.files.get(a.uri);
        const sym = entry?.analysis.symbols.find(
          (s) => s.kind === 'record' && s.name === r.name);
        if (sym) return { type: 'symbol', uri: a.uri, sym };
        // imported record type
        for (const imp of a.imports) {
          const target = this.resolveImport(imp, a.uri, entry ? entry.fsPath : uriToPath(a.uri));
          if (target && target.kind === 'file') {
            const s2 = target.entry.analysis.symbols.find(
              (x) => x.kind === 'record' && x.name === r.name);
            if (s2) return { type: 'symbol', uri: target.entry.uri, sym: s2 };
          }
        }
        return null;
      }
      case 'fieldLabel':
        return this.resolveField(a, r.recordName, r.member);
      case 'fieldAccess':
        return this.resolveFieldAccess(a, occ, r.receiver, r.member);
      default:
        return null;
    }
  }

  private resolveField(a: Analysis, recordName: string | undefined, member: string): ResolvedTarget | null {
    if (recordName) {
      const found = this.recordOfValueType(a, recordName);
      if (found?.record.fields) {
        const field = found.record.fields.find((f) => f.name === member);
        if (field) return { type: 'recordField', uri: found.uri, record: found.record, field };
      }
    } else {
      // Field labels inside literals of an imported record type
      // (`Point { x: 1 }`) can lack `recordName` because the qualifier is
      // resolved across modules. Best-effort: find a visible record with
      // that field.
      const entry = this.files.get(a.uri);
      if (!entry) return null;
      const candidates = entry.analysis.symbols
        .filter((s) => s.kind === 'record')
        .map((s) => ({ uri: a.uri, record: s }));
      for (const imp of a.imports) {
        const target = this.resolveImport(imp, a.uri, entry.fsPath);
        if (target?.kind !== 'file') continue;
        for (const s of target.entry.analysis.symbols) {
          if (s.kind === 'record') candidates.push({ uri: target.entry.uri, record: s });
        }
      }
      for (const c of candidates) {
        const field = c.record.fields?.find((f) => f.name === member);
        if (field) return { type: 'recordField', uri: c.uri, record: c.record, field };
      }
    }
    return null;
  }

  /**
   * Resolve a record type name (local or imported, optionally `mod.Type`)
   * to its declaration. Shared by field resolution and member completion.
   */
  recordOfValueType(a: Analysis, valueType: string): { uri: string; record: SymbolInfo } | null {
    const entry = this.files.get(a.uri);
    if (!entry) return null;
    if (valueType.includes('.')) {
      const [modName, recName] = valueType.split('.');
      const imp = a.imports.find((i) => i.name === modName);
      if (!imp) return null;
      const target = this.resolveImport(imp, a.uri, entry.fsPath);
      if (!target || target.kind !== 'file') return null;
      const rec = target.entry.analysis.symbols.find(
        (s) => s.kind === 'record' && s.name === recName);
      return rec ? { uri: target.entry.uri, record: rec } : null;
    }
    const rec = entry.analysis.symbols.find(
      (s) => s.kind === 'record' && s.name === valueType);
    if (rec) return { uri: a.uri, record: rec };
    // Spec §8: imported record types are usable bare (`Point { ... }`).
    for (const imp of a.imports) {
      const target = this.resolveImport(imp, a.uri, entry.fsPath);
      if (target?.kind !== 'file') continue;
      const imported = target.entry.analysis.symbols.find(
        (s) => s.kind === 'record' && s.name === valueType);
      if (imported) return { uri: target.entry.uri, record: imported };
    }
    return null;
  }

  private resolveFieldAccess(
    a: Analysis, occ: Occurrence, receiver: string, member: string,
  ): ResolvedTarget | null {
    const entry = this.files.get(a.uri);
    if (!entry) return null;
    // Prefer the receiver occurrence immediately preceding this field access
    // (handles shadowed names in nested scopes).
    const candidates = entry.analysis.occurrences.filter(
      (o) => o.name === receiver && o.resolved.kind === 'symbol' && o.end <= occ.start);
    const recvOcc = candidates[candidates.length - 1] ?? entry.analysis.occurrences.find(
      (o) => o.name === receiver && o.resolved.kind === 'symbol');
    if (!recvOcc || recvOcc.resolved.kind !== 'symbol') return null;
    const sym = symbolMap(entry.analysis).get(recvOcc.resolved.declId) ?? symbolMap(a).get(recvOcc.resolved.declId);
    if (!sym?.valueType) return null;
    const found = this.recordOfValueType(a, sym.valueType);
    if (!found?.record.fields) return null;
    const field = found.record.fields.find((f) => f.name === member);
    return field ? { type: 'recordField', uri: found.uri, record: found.record, field } : null;
  }
}

/** Look up a symbol or record-field declaration by its analyzer declId. */
export function lookupDecl(a: Analysis, declId: string):
  | { kind: 'symbol'; sym: SymbolInfo }
  | { kind: 'field'; record: SymbolInfo; field: FieldInfo }
  | null {
  const sym = symbolMap(a).get(declId);
  if (sym) return { kind: 'symbol', sym };
  const fd = fieldDeclMap(a).get(declId);
  return fd ? { kind: 'field', ...fd } : null;
}

const symbolMapCache = new WeakMap<Analysis, Map<string, SymbolInfo>>();
const fieldDeclMapCache = new WeakMap<Analysis, Map<string, { record: SymbolInfo; field: FieldInfo }>>();

function symbolMap(a: Analysis): Map<string, SymbolInfo> {
  let map = symbolMapCache.get(a);
  if (!map) {
    map = new Map();
    for (const s of a.symbols) map.set(declIdOf(s.uri, s.nameStart), s);
    for (const sc of a.scopes) {
      for (const s of sc.symbols) map.set(declIdOf(s.uri, s.nameStart), s);
    }
    symbolMapCache.set(a, map);
  }
  return map;
}

function fieldDeclMap(a: Analysis): Map<string, { record: SymbolInfo; field: FieldInfo }> {
  let map = fieldDeclMapCache.get(a);
  if (!map) {
    map = new Map();
    for (const rec of a.symbols) {
      if (rec.kind !== 'record' || !rec.fields) continue;
      for (const field of rec.fields) {
        map.set(declIdOf(a.uri, field.start), { record: rec, field });
      }
    }
    fieldDeclMapCache.set(a, map);
  }
  return map;
}

/** Simple edit distance (for "did you mean" suggestions). */
export function editDistance(a: string, b: string): number {
  const m = a.length, n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = cur;
  }
  return prev[n];
}

/** fs path → file URI (POSIX + Windows safe). */
export function pathToUri(p: string): string {
  let norm = p.replace(/\\/g, '/');
  if (!norm.startsWith('/')) norm = '/' + norm;
  return 'file://' + norm.split('/').map((seg, i) =>
    (i === 0 ? seg : encodeURIComponent(seg))).join('/');
}

export function uriToPath(uri: string): string {
  let p = uri.replace(/^file:\/\//, '');
  p = p.split('/').map((seg, i) => {
    if (i === 0) return seg;
    try { return decodeURIComponent(seg); } catch { return seg; }
  }).join('/');
  if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1); // Windows drive letter
  return p;
}
