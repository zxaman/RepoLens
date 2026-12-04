# Architecture

## Current runtime

```text
Angular renderer (standalone)
   │ narrow window.repolens API (scan, analysis, explicit graph generation)
   ▼
Sandboxed CommonJS preload (contextBridge; Zod response validation)
   │ fixed invoke channels + validated progress events
   ▼
Electron ESM main (sender checks, Zod request validation, CSP)
   ├── ProjectManagementService ──► native folder picker / SQLite project repository
   ├── AppSettingsService ────────► SQLite settings row
   ├── ScanManagementService ─────► SQLite summary history + per-project scan LRU
   ├── AnalysisManagementService ─► per-project analysis LRU + graph invalidation
   └── GraphManagementService ────► explicit generation + project-keyed graph provider
             │ start/cancel                     │ start/cancel
             ▼                                  ▼
    Scan worker thread                Analysis worker thread
             │ NodeScanFileSystem                │ inventory-scoped NodeAnalysisFileSystem
             ▼                                  ▼
    @repolens/core scanner ─────────── @repolens/core static analysis
                                                 │ TypeScript Compiler API
                                                 ▼
                                        @repolens/language-support
                                                 │ AnalysisResult retained in main memory
                                                 ▼
                user action: graphs.generate(projectId, scanId, analysisId)
                                                 │ validates current scan/analysis
                                                 ▼
                                        @repolens/core graph engine

RepoLens CLI ─────────────────────► @repolens/core (foundation; no scan command)
Angular renderer ─────────────────► @repolens/shared
```

Scan and analysis workers never trigger graph construction. Only the explicit `graphs.generate` request validates the current completed scan and matching analysis before the main process calls the core graph engine.

There is no separate backend server. The Angular dev server is used only for renderer development; the production Electron window loads static Angular assets. Browser-only renderer runs do not receive filesystem access and report project/settings/scan functions as desktop-only.

## Package boundaries

- `apps/desktop/src` is browser code. It imports neither Node.js filesystem APIs nor Electron modules. Project, scan, static-analysis, and graph operations go through the typed preload bridge; no renderer code receives a Graphology instance.
- `apps/desktop/electron` is the trusted local application layer. The ESM main process owns the native folder picker, path validation, worker lifecycle, Node filesystem adapters, IPC, and local persistence; the sandboxed preload is emitted as CommonJS (`preload.cjs`).
- `apps/cli` is a Node.js executable foundation; it currently exposes version/help only and does not scan projects.
- `packages/shared` owns Zod-validated project, scan, static-analysis, import, settings, graph DTO/query/export/progress, history, and result contracts. It has no application-layer dependencies.
- `packages/core` contains the reusable scanner engine, bounded static-analysis pipeline, and in-memory graph engine. The scanner/analyzer use narrow filesystem/parser interfaces; graph algorithms consume shared `AnalysisResult` data. Core has no Angular, Electron, Cytoscape, or visualization dependency.
- `packages/language-support` registers the TypeScript/JavaScript Compiler API adapter plus Tree-sitter WASM adapters for Python, Java, Go, and Rust. Framework analyzers are separate and currently unregistered.
- `packages/database` owns the Drizzle/SQLite schema, `better-sqlite3` connection, transactional versioned migrations, and typed table definitions. Electron main supplies the application `userData` path and repository adapters; the package does not open project paths.
- `packages/export` defines future export contracts and stays separate from the UI.
- `packages/ai` defines an optional provider contract. It is not a startup dependency and contains no network provider.

Internal imports use workspace package names and package exports, not cross-package source-relative paths. Root build scripts build shared contracts first and then consumers.

## Project-management flow

1. The renderer calls `projects.importFolder()` without sending a path.
2. Electron main opens the native directory picker. Cancellation is a typed result.
3. Electron resolves the selected folder with `realpath`, verifies that it is an accessible directory, and rejects filesystem roots and known system locations. Symlink selections are resolved before checks.
4. Only direct, allowlisted marker names are inspected with filesystem metadata calls. Marker files are never opened or parsed; Git/package metadata is optional and is not required to register a folder.
5. A preview is returned with a short-lived selection token. The user explicitly confirms registration; Electron revalidates the folder and checks duplicates again before writing.
6. Duplicate keys use normalized canonical paths, including Windows case folding and trailing-separator normalization. The renderer cannot submit arbitrary filesystem paths.
7. Project list/get/refresh operations validate local availability and update basic metadata only. Unavailable registrations are retained. Removing a registration never deletes the imported folder.

Project registration and metadata refresh do not trigger a scan. The scan button is an explicit action from the project-details route.

## Scanner flow

1. The renderer calls `scans.start(projectId, config?)`; it cannot supply `rootPath`. Main validates the UUID and strict scan configuration, looks up the registered project, enforces one active scan, and creates a worker thread.
2. The worker validates its one-shot request, creates the Electron-owned `NodeScanFileSystem` adapter, and calls the framework-independent `scanProject` engine from `@repolens/core`.
3. The core engine canonicalizes and verifies the root, reads bounded root ignore files, walks directories iteratively, checks symlink targets against the canonical root, classifies files, computes extension-based language statistics, reads bounded `package.json` evidence, and streams eligible files through SHA-256 hashing.
4. The worker sends throttled, schema-validated progress and a schema-validated `ScanResult` back to main. Cancellation travels from a fixed IPC channel to the worker and aborts the core engine at asynchronous work boundaries.
5. Main validates the result, persists a summary to scan history, retains the latest full result per project in a bounded 50-entry LRU cache, and returns that result to the renderer. Per-file metadata and hashes remain memory-only; history is summary-only.

The scanner never executes repository code, package scripts, shell commands, or dependency managers; it never modifies or uploads the imported repository. See [Scanner](SCANNING.md) for classifications, defaults, limits, ignore precedence, and known limitations.

## Static-analysis flow

1. The renderer calls `analysis.start(projectId, scanId)` only after a scan result is available. Main looks up the registered project and requires the exact current full `ScanResult` in the per-project `ScanManagementService` cache; it never starts another scan or substitutes a persisted summary.
2. Main creates a one-shot analysis worker and sends the project root and validated scan inventory. The worker validates the request, and `NodeAnalysisFileSystem` accepts only normalized relative paths present in the inventory and contained by the registered root.
3. The worker runs two bounded passes sequentially over that scan. The established TypeScript/JavaScript parser and resolver continue to produce the legacy detail result; `analyzeScanToIR` runs the registered TypeScript/JavaScript and Tree-sitter Python/Java/Go/Rust adapters and produces the versioned language-neutral IR. Both paths use cooperative cancellation/progress and inventory-scoped reads. TypeScript/JavaScript work is repeated; no performance optimization is claimed.
4. The worker returns a strict worker-only envelope containing both results. The session and main-process management validate both schemas/IDs, retain the legacy result and full IR in separate bounded 50-entry LRUs, and return only the legacy result plus per-language coverage and IR diagnostics to renderer IPC/preload. Neither source text nor full IR is returned or persisted.
5. Graph construction is explicit: the renderer calls `graphs.generate(projectId, scanId, analysisId)`. `GraphManagementService` requires an available registered project, its matching current completed scan, matching valid analysis and IR, an IR source inventory contained in the scan, and at least one IR-parsed source file. It revalidates current scan/analysis/IR before publication; stale work returns a failed report without publishing.
6. `projectAnalysisIRToGraphInput` is the explicit compatibility boundary into the unchanged graph schema: it projects files, supported symbols, and evidence-backed import/export data into the current graph engine's result DTO. Unsupported IR relationship types and omitted records are warned about; unsupported relation types mark the graph report partial, unresolved imports remain references rather than local edges, and the renderer still receives the existing graph DTOs. The core builder supports progress, cancellation, and host-provided event-loop yielding. The provider lease prevents superseded publication. Guarded IPC exposes validated graph reports, paged complete snapshots, bounded neighborhoods, traversal, paths, cycles, metrics, and JSON. Project details retains the validated full graph snapshot for a Cytoscape overview and focused category/custom/application-flow/search/neighborhood views. Complete Architecture and Clustered Architecture derive modules from actual paths/containment; Complete Architecture supports collapse/expand and filter-aware aggregate links, while Clustered Architecture spatially separates actual records. Paged module cards and Module Explorer navigation do not mutate master data. The explorer supports eight layouts, filtered counts, labels, and renderer-generated current/complete SVG/PNG. Snapshot pages contain at most 5,000 nodes and 10,000 edges; search views cap at 600 nodes, custom selections at 2,500, and neighborhoods at 250 nodes / 3 hops / 2,000 edges. There is no graph-generation cancel action.

All built-in language adapters are syntax-level, not type checking or program execution; the framework-analyzer registry is intentionally empty. The desktop graph schema currently represents containment/import/export, not the full set of IR relationships. See [Static Analysis](STATIC_ANALYSIS.md), [Analysis Engine](ANALYSIS_ENGINE.md), and [Graph Engine](GRAPH_ENGINE.md).

## Persistence and settings

- `SqliteProjectRepository`, `SqliteSettingsRepository`, and `SqliteScanHistoryRepository` implement the app's repository interfaces over the versioned Drizzle schema in `app.getPath('userData')/repolens.sqlite`. The settings singleton also stores the active-project pointer; foreign keys clear settings references and cascade history when a project is removed.
- Scan summaries are split across `scan_summaries`, `scan_language_stats`, `scan_technologies`, and `scan_warnings`, with at most 50 summaries per project. Full file lists and hashes are not persisted. `ScanManagementService` retains the latest full scan result per project in a 50-entry LRU memory cache so static analysis and explicit graph generation can reuse it. Validated legacy analysis results and full Analysis IR documents use separate 50-entry LRU memory caches; neither analysis format, source text, nor graph data is persisted. IPC returns coverage/diagnostics, not the full IR.
- The main process applies versioned schema migrations and transactionally imports legacy JSON registry/settings/history stores once, using `legacy_imports` markers; valid JSON files remain as recovery copies. Malformed files retain the existing quarantine path. The migrated storage and incremental-index design are detailed in [Persistence](PERSISTENCE.md).
- `InMemoryGraphProvider` retains a bounded set of latest project graphs in process memory (default maximum 50 entries and six-hour inactivity/age limit). New analyses invalidate the prior graph; project removal and app shutdown dispose graphs. No Graphology graph is stored in SQLite.
- SQLite connection uses WAL, foreign-key enforcement, a bounded busy timeout, and restrictive POSIX permissions; its transaction callbacks contain only synchronous database work.
- The saved theme is applied to the document root; a `system` preference defers to the operating system color-scheme preference. A configured default project is selected at application startup, but this does not trigger a scan.

## Shared contracts and IPC

`packages/shared` defines strict project, import-preview/result, settings, scan config/file/result/progress/history, legacy analysis result/progress, versioned Analysis IR/worker envelope/renderer coverage, graph node/edge/query/metrics/export/progress, and app-error schemas. Main validates every request; the preload validates every response and progress event before passing it to Angular. IPC channels and payload shapes are fixed and allowlisted; sender frame and top-level main-frame URLs must match the trusted renderer.

The renderer receives only project/scan/analysis IDs, normalized project-relative graph queries, and scan options. Filesystem paths remain in the registry/main process. Scan, analysis, and graph progress APIs return disposers; they do not expose `ipcRenderer`, Graphology, arbitrary channels, or unrestricted event listeners. Graph progress is sent only to the renderer that initiated `graphs.generate`. See [IPC architecture](IPC_ARCHITECTURE.md) for the complete API, boundary, and window protections.

## Angular migration

The original Angular 21 renderer, styles, assets, routing, and unit tests were copied into `apps/desktop` before configuration changes. The migrated app build and unit tests were verified before removing the duplicate root copy. Server-rendering entry points were removed because RepoLens uses Electron as its local application layer and does not need an Express/SSR backend.
