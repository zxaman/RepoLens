# Static analysis

RepoLens static analysis is an explicit, local-only follow-up to a project scan. It consumes the validated `ScanResult` already held in Electron main memory; it does not launch another scan or substitute a saved scan summary. Source text stays in the analysis worker and is discarded after processing.

## Current language coverage

The desktop worker currently runs two bounded passes over the same validated scan:

1. The established TypeScript/JavaScript analyzer, which backs the detailed symbol/import/export/dependency/diagnostic tables and retains its existing TypeScript config/path-mapping behavior.
2. The versioned language-neutral Analysis IR pipeline, which feeds per-language coverage and the graph compatibility projection.

These passes run sequentially. TypeScript/JavaScript source is parsed by both; work has not yet been deduplicated or performance-measured.

| Language                        | Parser                  | Current evidence and boundaries                                                                                                                                                                 |
| ------------------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript / JavaScript         | TypeScript Compiler API | Syntax-level symbols, imports, exports, diagnostics, and bounded local/alias/external/unresolved resolution. Existing detail tables are still sourced from the legacy TypeScript-shaped result. |
| Python                          | Tree-sitter WASM        | Syntax-level classes/functions, static import forms, and bounded module-path/manifest resolution.                                                                                               |
| Java                            | Tree-sitter WASM        | Syntax-level classes/interfaces/records/enums/methods/constructors, static imports, and bounded module-path/manifest resolution.                                                                |
| Go                              | Tree-sitter WASM        | Syntax-level structs/interfaces/functions/methods, package imports, exported-name evidence, and bounded module-path/manifest resolution.                                                        |
| Rust                            | Tree-sitter WASM        | Syntax-level structs/enums/traits/modules/functions, `use`/module declarations, visibility evidence, and selected same-file trait relationships.                                                |
| Other detected source languages | No registered parser    | Shown as unsupported/skipped in coverage; scanner detection alone is not parser support.                                                                                                        |

All adapters report capability status and evidence level. They are syntax-level and do not type-check or execute project code. Framework-analyzer registry is intentionally empty; framework support is not inferred from package presence or a reserved graph category. See [Analysis Engine](ANALYSIS_ENGINE.md) for the original audit and precise adapter/relationship limits.

## Graph compatibility boundary

Graph generation consumes the current validated IR through `projectAnalysisIRToGraphInput`, a tested compatibility projection into the existing graph engine input. The graph DTO/export schema remains version `1.0.0` with its fixed node/edge vocabulary. The projection preserves scanned file paths, maps graph-supported symbols, and carries imports/exports only when required evidence is present. Resolved-local imports require a validated in-IR target; external imports require an adapter-provided package identifier. Unresolved, dynamic, unsupported, or missing-evidence imports never become resolved local edges.

`CONTAINS` is rebuilt from source-file and symbol-parent records. Resolved local imports require a resolved IR target; the existing TypeScript resolver may also preserve a unique, scanned `tsconfig` path-alias resolution when the same source path/specifier and target are present in the validated legacy result and included IR inventory. Current graph schema cannot represent other IR relation types (for example, `IMPLEMENTS`, `EXTENDS`, and calls); those types are reported as omitted, and the graph report is partial rather than silently relabeling them. IR symbols outside the established graph node vocabulary are not emitted as graph nodes and are reported. The renderer continues to consume the existing graph DTOs. This is an explicit interoperability boundary, not a migration to a general-purpose IR graph renderer.

## Worker, IPC, and renderer

The Electron worker validates its request, reads only normalized paths from the scan inventory beneath the registered project root, and returns a strict worker-only envelope containing the legacy result and full Analysis IR. The worker session and analysis-management service revalidate both IDs/contracts and retain the IR in a separate bounded 50-project LRU. The renderer receives only the legacy detail result plus bounded `languageCoverage` and `languageDiagnostics`; it does not receive the full IR or source contents. Scan history remains summary-only.

Project details shows detected/parsed/failed/unsupported/skipped counts, import-resolution counts, adapter capabilities/evidence/notes, and language-adapter diagnostics. Its existing detailed tables are explicitly labeled TypeScript/JavaScript compatibility data. Graph generation is enabled when at least one registered language adapter parsed a file, even if the legacy TypeScript/JavaScript analyzer found no files.

## Bounds and execution

Both passes use the worker's scan-inventory-scoped filesystem adapter. The main process passes the trusted root and validated scan; paths are normalized, allowlisted against that scan, and checked for containment. Reads are capped by the recorded scan-time size and per-file byte limit. The worker never accepts arbitrary renderer paths. Progress includes a `language-analysis` phase; cancellation is passed to both pipelines and incomplete IR is not treated as completed analysis.

The legacy TypeScript/JavaScript pass retains its established bounds:

| Limit                                            |                              Maximum |
| ------------------------------------------------ | -----------------------------------: |
| Concurrent source parses                         |                                    4 |
| Eligible source files                            |                               10,000 |
| Bytes per source file                            | 1 MiB, also capped at scan-time size |
| Total source bytes                               |                               32 MiB |
| Symbols                                          |                               50,000 |
| Imports, exports, or dependencies per list       |                               50,000 |
| Import bindings / export-symbol links            |                          50,000 each |
| Diagnostics                                      |                                2,000 |
| Scanned TypeScript config files                  |                                  100 |
| Bytes per config / total config bytes            |                      512 KiB / 4 MiB |
| TypeScript path mappings / local `extends` depth |                             256 / 16 |

The IR pass applies the same source-file, source-byte, parse-concurrency, symbol, and diagnostic limits, plus at most 100 package manifests (512 KiB each / 4 MiB total), 100,000 relationships, 64 coverage rows, 10,000 source-file records, and bounded metadata fields. Local targets must exist in the validated scan and remain within the included-file limit. Records excluded by these limits are counted/reported as skipped or partial; omitted records are never represented as resolved edges.

Phase 3 scanning still has no total file/directory-count ceiling. A very large scan inventory can therefore consume memory and worker-transfer time before analysis limits apply. The two passes also repeat source reads/parsing for TypeScript/JavaScript; no performance claim is made.

The legacy resolver continues to use only inventoried source/JSON paths and bounded scanned `tsconfig.json` / `tsconfig.*.json` files. It follows only safe local relative `extends` chains (maximum depth 16), merges effective `baseUrl`/`paths`, and leaves ambiguous paths unresolved. The IR adapters use their own bounded evidence-based resolver; no adapter executes project code, installs dependencies, loads project plugins, evaluates scripts, or follows imports into `node_modules`.

## Renderer and data lifetime

On project details, choose **Analyze scanned source** after a scan has returned an inventory. The page shows progress, supports cancellation, and displays the combined result status. Expand **Language-neutral coverage** for per-language support. The legacy detailed symbol/import/export/dependency tables and their diagnostics remain explicitly TypeScript/JavaScript-only; language-adapter diagnostics and capabilities appear in separate sections. Long tables are capped to the first 200 rows for display.

Full `ScanResult`, legacy analysis, and Analysis IR data remain in bounded application memory only. The API returns the existing analysis records plus coverage/diagnostics, not the full IR. Source text is not returned, persisted, or logged. Navigating away clears renderer state and requests cancellation of in-flight work; the main process may retain validated results for a later explicit graph-generation request. Closing the application discards these caches. Graphs are also transient. See [Graph Engine](GRAPH_ENGINE.md).

## Verification

- `npm run test:unit` covers shared contracts, adapters, the scan-to-IR pipeline, IR-to-graph projection, legacy parser/resolution, cancellation/limits, worker coordination, graph management, IPC/preload, and the desktop dependency guard.
- `npm run test:angular` covers the project-details analysis UI, capability/coverage display, progress, and cancellation.
- `npm run test:electron-workers` rebuilds the emitted Electron worker, loads the Python/Java/Go/Rust WASM grammars from `@vscode/tree-sitter-wasm`, and checks a mixed-language worker fixture. It also exercises mixed-language coverage, explicit graph generation, and graph queries through the desktop workflow services and simulated IPC/preload bridge.
- The startup dependency guard checks the installed Tree-sitter runtime and all four required grammar files. This verifies the compiled worker plus the local npm dependency tree; it is **not** a packaged installer/ASAR test and does not launch the native Electron GUI or folder picker.

The graph remains a separate explicit action. Persistent graph storage, general framework analysis, semantic/type checking, impact analysis, GraphML, language-specific graph layouts, and a full IR-vocabulary renderer are not implemented.
