# POORIA Language Server

Standalone Language Server Protocol support for POORIA `.pooria` files. The server builds on the official [POORIA language repository](https://github.com/xpoorib/pooria-language/tree/main/vscode): its lexer, structural analyzer, workspace index, formatter, semantic-token provider, stdlib catalog, and compiler CLI integration are reused rather than replaced with a second implementation of POORIA's parser or semantic rules.

## Install and run

Requires Node.js 18 or newer.

```sh
npm ci
npm run compile
node out/src/server/server.js --stdio
```

`npm start` runs the same stdio server. Editors should launch `out/src/server/server.js` with stdio transport (the npm `bin` name is `pooria-language-server` when the package is published). The server uses the real `por` executable for compiler-backed diagnostics. Set `pooria.compiler.path` to its absolute path, place it in a workspace root, or put `por` on `PATH`.

Example initialization settings:

```json
{
  "pooria": {
    "compiler": { "path": "/absolute/path/to/por" },
    "check": {
      "onType": true,
      "onSave": true,
      "debounceMs": 1000,
      "timeoutMs": 10000
    },
    "format": { "enabled": true, "indentSize": 2 }
  }
}
```

### Optional POORIA Language API bridge

Set `pooria.api.baseUrl` to delegate completion, hover, signature help, and formatting to the official POORIA Language API service. The bridge converts LSP UTF-16 columns to the API's UTF-8 byte columns, applies a timeout, and falls back to the local structural implementation when the service is unavailable. Source text is sent only when this option is explicitly configured. The API bridge does not replace `por check` for semantic validation.

## Supported LSP capabilities

| Area | Behavior |
| --- | --- |
| Document synchronization | Open, incremental change, save, and close notifications are supported. Open buffers update the workspace index immediately; closing an unsaved buffer restores its on-disk contents. |
| Syntax and semantic diagnostics | With `por`, `por check` validates a same-directory temporary copy of the current buffer, with debounced check-on-type and check-on-save. Diagnostics are also associated with files reported by the compiler. Without `por`, only lexer diagnostics are available. |
| Error locations and ranges | Compiler 1-based line/UTF-8-byte columns are converted to LSP 0-based UTF-16 positions. Ranges are token-aware where possible, ordered, and clamped to the document, including EOF diagnostics in incomplete files. |
| Completion | Visible declarations, keywords, prelude functions, builtin and record types, quoted workspace module paths, stdlib and installed-package modules, imported module members, and record fields are offered where the structural analysis can determine them. Completion is suppressed in comments and strings except for quoted `use` paths. |
| Hover | Declarations, module imports, stdlib and prelude entries, builtin types, and record fields provide structural hover information. |
| Go to definition | Local and indexed cross-file declarations, imported records and fields, module imports, and bundled stdlib declarations are supported when a source location is available. Prelude and builtin-type entries have no source location. |
| Find references | References are collected across indexed workspace files and honor `includeDeclaration`. Resolution is best-effort for dynamic or complex cases. |
| Workspace indexing | Workspace roots are scanned recursively for `.pooria` and legacy `.por` files. Open buffers take precedence over disk, watched-file changes update the index, and installed packages below `.pooria/packages` are discovered. The bundled stdlib catalog is used for module/member information. |
| Incremental updates | LSP incremental edits are applied by the text-document manager; analysis is refreshed and older compiler checks are cancelled so stale diagnostics do not overwrite newer results. |

The server also provides rename for user-declared symbols and record fields, document and workspace symbols, signature help, document highlights, diagnostic quick fixes, semantic tokens, and document formatting.

Formatting uses the repository's structural formatter (or the optional API bridge), **not** `por fmt`. Rename does not rewrite prelude, builtin, stdlib, or module declarations.

## Capability boundaries and missing functionality

- The compiler exposes a CLI rather than a stable embeddable parser/semantic API. Navigation, completion, hover, references, and rename therefore use the official extension's token-based structural analysis, not compiler-grade type inference. Dynamic and complex cross-module resolution remains best-effort.
- Compiler-backed syntax and semantic diagnostics require `por`. If it cannot be found or a check cannot be run, the server reports lexer diagnostics instead; if the compiler exits without parseable diagnostics, it reports a CLI error. It does not invent parser or semantic errors locally.
- A compiler check writes only the current buffer to its temporary file. Imported files are read from disk by `por`, so unsaved changes in other open buffers are not included in that compiler check (the structural index still uses those buffers).
- Formatting is local/API-bridge formatting, not a compiler formatting service.
- Prepare-rename, type definition, implementation, call hierarchy, folding ranges, inlay hints, and code lens are not currently implemented or advertised.

Malformed, incomplete, and adversarial source files are handled without terminating the server. Compiler output is parsed defensively, process timeouts and cancellation are supported, and diagnostic ranges are bounded even when the compiler reports EOF.

## Tests

```sh
npm test
```

This compiles the TypeScript sources and runs unit tests plus JSON-RPC stdio LSP integration tests against realistic `.pooria` fixtures. By default the integration suite uses a small `por`-format test double so it does not require a C compiler build.

To run the LSP suite against an actual POORIA compiler, build/provide `por` and set `POR_BIN`:

```sh
npm run compile
POR_BIN=/path/to/por npx mocha 'out/src/test/lsp.test.js' --timeout 60000
```

The real-compiler run covers syntax and semantic diagnostics, Unicode source ranges, malformed and incomplete inputs, incremental edits, navigation, completion, hover, references, and workspace updates. CI runs the compile/test workflow on Node 18, 20, and 22 across Linux, macOS, and Windows.
