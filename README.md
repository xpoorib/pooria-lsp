# POORIA Language Server

Official standalone LSP server for `.pooria` files, based on the structural analyzer and LSP server in the official [POORIA language repository](https://github.com/xpoorib/pooria-language/tree/main/vscode). The implementation reuses the upstream extension's lexer, analyzer, workspace index, formatter, semantic token provider, stdlib catalog, and compiler diagnostic integration; it does not invent POORIA syntax.

## Install and run

Requires Node.js 18+. Build with `npm ci && npm run compile`; run with `npm start` (stdio transport). Editors should launch `node <path-to-this-repository>/out/server/server.js` and communicate over stdio. `npm install -g pooria-lsp` will provide `pooria-language-server` when published.

Configure the optional compiler executable through initialization settings `pooria.compiler.path`, or ensure `por` is on `PATH`. Compiler-backed diagnostics are disabled if it is absent; lexer diagnostics and structural editor features remain available.

### Optional POORIA Language API bridge

The server can delegate completion, hover, and signature help to the official POORIA Language API from `pooria-ecosystem`. Run that service locally, then set `pooria.api.baseUrl` (for example `http://127.0.0.1:8787`). Requests include the current source text and cursor position. The bridge translates LSP UTF-16 columns to the API's documented UTF-8 byte columns, applies a short request timeout, and falls back to built-in analysis if the service is unavailable. No source is sent anywhere unless this setting is explicitly configured. The API itself documents its structural-analysis limitations; enabling the bridge does not make those features compiler-grade. `por check` is authoritative for semantic validation.

## Capabilities

Incremental sync, compiler/lexer diagnostics, completion, hover, definition, references, rename, signature help, document/workspace symbols, highlights, semantic tokens, code actions, formatting, multi-file workspace indexing, package/stdlib discovery, and efficient per-document debounced validation. Supports any LSP client over stdio; the existing VS Code extension can use this standalone process by configuring its language client/server executable path or embedding the same upstream server source.

## Honest capability boundary

The compiler exposes a CLI (`por check`, `por fmt`) rather than a stable embeddable analysis API. Accordingly semantic diagnostics and formatting invoke the actual compiler, while navigation and completion use the official extension's documented token-based structural analysis. Resolution in dynamic/complex cases is best-effort; the server does not claim compiler-grade type inference. No fabricated compiler API is used.

## Tests and release

`npm test` compiles and runs the upstream structural analyzer, lexer, diagnostics, formatter, and grammar tests. CI tests Node 18/20/22 on Linux, macOS, and Windows. Version tags `v*` trigger a tested GitHub Release containing the npm tarball. The official extension source and specification are the source of truth; consult their documentation for the language and compiler setup.
