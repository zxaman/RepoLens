# Changelog

## [Unreleased] — v0.6.0 SQLite persistence

### Added

- A versioned Drizzle schema and `better-sqlite3` connection stored under Electron `userData`, with transactional `PRAGMA user_version` migrations, WAL, foreign-key enforcement, busy timeout, and restrictive POSIX file permissions.
- Typed SQLite repository adapters for projects, singleton app settings/active-project state, and normalized scan-history summaries, language statistics, technology evidence, and warnings. History remains capped at 50 records per project.
- An idempotent, single-transaction migration of the legacy JSON project registry, settings, and scan history. Valid legacy files remain as recovery copies; malformed files use the existing quarantine behavior.
- SQLite migration, repository, retention/cascade, and restart tests. The mixed-language desktop workflow now uses SQLite and reopens the database between service sessions.
- [Persistence documentation](docs/PERSISTENCE.md) covering data-at-rest, recovery, migration, privacy, and the correctness gates for future incremental indexing.

### Fixed

- The desktop startup preflight now resolves `better-sqlite3` and Drizzle's SQLite adapter from the database workspace and reports the `npm ci` recovery step before Electron startup if either package is missing.
- IR-to-graph symbol-kind mapping uses an explicit alias map, avoiding the inherited `constructor` object key collision that could reject otherwise-valid constructor symbols during graph generation.

### Scope and limitations

- SQLite stores project registrations, settings, and bounded scan summaries only. Full scan inventories and file hashes, source text, analysis/IR, and graph data remain transient; incremental indexing is not implemented.
- SQLite repository tests and the mixed-language workflow run in Node. Native Electron GUI behavior and installer/ASAR packaging are not verified.

### Verification

- `npm test` passed: 45 Vitest files / 176 tests, 8 Angular spec files / 37 tests, emitted worker smoke, and SQLite-backed mixed-language workflow. The worker loaded all four Tree-sitter grammars; the workflow scanned 9 fixture files across 5 language coverage rows and generated a 22-node / 32-edge graph with 1 cycle after reopening the database.
- `npm run typecheck`, `npm run build`, `npm run lint`, `npm run format:check`, and `git diff --check` passed. The production build retains non-fatal Angular initial-bundle/style budget warnings.
- `npm ci --ignore-scripts` passed; npm reports 15 dependency audit findings (13 moderate, 1 high, 1 critical). No audit fix or unrelated dependency upgrade was applied.

## [Unreleased] — Phase 8 language-neutral analysis integration

### Added

- Versioned shared Analysis IR (`1.0.0`) with bounded records, per-file status, nullable export certainty, evidence-backed relationships, language capabilities/coverage, and diagnostics.
- Separate language-adapter and framework-analyzer registries, a TypeScript/JavaScript adapter, and Tree-sitter WASM syntax adapters for Python, Java, Go, and Rust.
- A bounded, cancellable scan-to-IR pipeline plus a worker-only result envelope that connects the IR to the Electron analysis worker/session and ID-validated main-process management.
- A public desktop analysis response that retains legacy TypeScript/JavaScript detail records while adding per-language coverage and adapter diagnostics. The project-details UI displays capability status/evidence and labels the legacy detail tables as TypeScript/JavaScript-only.
- A tested IR-to-graph compatibility projection. Graph generation now consumes the current IR, maps only evidence-backed files/supported symbols/imports/exports into the unchanged graph schema, and warns/marks partial when unsupported IR relationship types or required compatibility fields are omitted.
- Desktop dependency checks for the Tree-sitter runtime and Python/Java/Go/Rust WASM grammar files; mixed-language emitted-worker and desktop workflow integration coverage.
- The Phase 8 analysis-engine audit and current migration boundaries in [Analysis Engine](docs/ANALYSIS_ENGINE.md).

### Limitations and follow-up

- The existing graph schema/export remains `1.0.0` with a fixed node/edge vocabulary. The compatibility projection does not render the full IR relationship model; unsupported relationship types and symbols are reported.
- The worker runs the legacy TypeScript/JavaScript pipeline and the IR pipeline sequentially, so TypeScript/JavaScript work is duplicated. Performance has not been measured or optimized.
- The startup guard and emitted-worker test verify the compiled worker against installed npm package assets; no installer/ASAR packaging pipeline is configured or verified. Native Electron GUI/folder-picker E2E is also outstanding.
- Framework analyzers, semantic/type-checking behavior, PHP/C#/Ruby/C/C++ adapters, capability/accuracy evaluation, performance measurements, impact analysis, and report writers remain unimplemented. Scanner labels alone are not parser support.

### Verification

- `npm test` passed: 42 Vitest files / 169 tests, 8 Angular spec files / 37 tests, emitted Electron worker smoke, and mixed-language desktop workflow. The worker smoke loaded the Python/Java/Go/Rust WASM grammars and projected an 18-node / 24-edge graph; the workflow scanned 9 fixture files across 5 language coverage rows and generated a 22-node / 32-edge graph with 1 cycle through worker/service/IPC/preload.
- `npm run typecheck`, `npm run build`, `npm run lint`, `npm run format:check`, and `git diff --check` passed. Production Angular output retains non-fatal bundle/style budget warnings.
- The Tree-sitter dependency guard and worker test verify the compiled worker with installed npm package assets, not an installer/ASAR distribution. Native Electron GUI/folder-picker E2E remains unverified.

## [Unreleased] — Phase 5 explicit graph generation and complete-graph explorer (target v0.5.0)

### Added

- Shared Zod contracts for analyzed-file inventories, graph-generation requests/reports, progress, nodes/edges/dependencies, paged queries and complete-snapshot pages, bounded directional neighborhoods, cycles, and JSON export, with normalized-path, identity, reference, endpoint, truncation, and size validation.
- Framework-independent asynchronous Graphology construction from real Phase 4 `AnalysisResult` data. Parser-confirmed files remain in the graph even when they have no symbols/imports; relationships are evidence-backed, and resolved, external, and unresolved imports remain distinct.
- Explicit `graphs.generate(projectId, scanId, analysisId)` IPC/preload API and project-details report panel. Generation requires the matching current completed scan and completed/partial analysis, at least one analyzed source file, and inventory consistency; it revalidates current scan/analysis before publication. The bridge also exposes validated paged node queries and bounded directional neighborhoods.
- Partial-result warnings, user-safe failure reports for failed/stale/empty/out-of-inventory cases, and no partial or project-only graph publication.
- Project-ID-keyed in-memory graph lifecycle with revision leases, stale-publication prevention, replacement, disposal, age/capacity cleanup, and progress. Full scan inventories and analysis results use separate bounded 50-project LRU memory caches.
- Directed local dependency traversal/dependent queries with cycle-safe depth limits, shortest paths, deterministic node queries whose returned edges reference only page nodes, neighborhoods capped at 250 nodes / 3 hops / 2,000 edges, metrics, iterative SCC detection, and bounded canonical simple-cycle enumeration.
- A complete-snapshot Cytoscape Architecture Explorer in project details. It loads the full validated graph through bounded pages (up to 5,000 nodes / 10,000 edges per page) and supports Complete and Clustered Architecture views, actual-path modules, collapse/expand, paged module cards and Module Explorer navigation, category focus, paged name/path search (up to 600 rendered nodes), bounded custom graphs (2,500 selected nodes), evidence-backed application-flow focus, type filters, eight 2D layouts, labels, inspector/source reveal, and depth/direction-controlled neighborhoods (up to 250 nodes / 3 hops / 2,000 edges). An application-wide preference stores the default layout; analysis coverage exposes at most 100 analyzed paths and 100 diagnostics with explicit retention caveats.
- Replaced the primary Complete Architecture compound/rectangle view with a flat node-link view over the same complete master graph. Every actual project, folder, file, supported symbol, and analyzer-emitted relationship remains a graph element; subdued containment edges are enabled by default. Complete Architecture and Clustered Architecture derive regions from actual paths/containment and use deterministic cluster-aware positions. Complete Architecture supports collapse/expand and filter-aware directed aggregates for actual cross-module relationships; visible, represented, and master totals remain distinct. Only the optional Force-Directed layout uses worker-backed fCoSE through 2,500 nodes, falling back to deterministic positions above that size; the optional Hierarchical layout retains compounds.
- Deterministic graph-engine/provider/schema/service/IPC/bridge/UI tests and real worker/workflow assertions for explicit graph counts, cycles, endpoint-valid search pages, bounded neighborhoods, force-layout fCoSE positions, component/module packing, filter-aware aggregate relationships, SVG module export, module navigation, and master-graph preservation. An 8,000-file / 100-module stress fixture checks 8,103 nodes, 16,102 edges, 101 clusters, 100 module links, and finite positions under 30 seconds. See [Graph Engine](docs/GRAPH_ENGINE.md).

### Scope and limitations

- Only Phase 4 evidence is used. Graphs do not infer calls, inheritance, API routes, or database models. The renderer retains a validated full snapshot for the overview; Complete Architecture and Clustered Architecture use deterministic path-module positions at every size. The optional Force-Directed layout uses cancellable worker-backed fCoSE through 2,500 nodes and deterministic positions above that threshold. All records remain in the master graph. Optional 3D remains unevaluated, and a CLI graph command is not included.
- Graphs remain transient and bounded in memory; SQLite introduced in v0.6 stores project/settings/history data only, not graph snapshots. SVG/PNG can export the current or complete graph; JSON exports the complete graph. GraphML, incremental indexing, report/ZIP export, and change-impact analysis are not implemented. The core engine supports cancellation, but the desktop generation action has no graph-specific cancel control.
- Automated verification does not replace the outstanding supported-platform Electron GUI/native-picker/graph-generation smoke test.

### Verification

- `npm test` passed: 38 Vitest files / 146 tests, 8 Angular spec files / 36 tests, emitted worker smoke test, and desktop workflow integration covering explicit generation/progress, endpoint-valid search pages, project/directed-import neighborhoods, queries, paths, cycles, JSON export, disposal, scan cancellation, history, and source integrity. The worker smoke test built 6 nodes / 8 edges; the desktop workflow built 10 nodes / 16 edges with 1 cycle. Angular tests cover actual-path modules, filtered/collapsed aggregate counts, module geometry and navigation, full-snapshot loading, focused scopes, SVG cluster export, optional force-layout worker behavior, and master-graph preservation.
- `npm run typecheck`, `npm run build`, `npm run lint`, and `npm run format:check` passed. Production Angular output has non-fatal initial-bundle and component-style budget warnings; see [Project Status](PROJECT_STATUS.md).
- Electron's native GUI/picker and supported-platform manual smoke test remain unverified in this sandbox.

## [Unreleased] — Phase 4 static analysis (target v0.4.0; implementation under review)

### Added

- Shared Zod contracts and typed start/cancel/progress API for transient analysis results.
- TypeScript Compiler API parser for TypeScript/TSX/JavaScript/JSX syntax, symbols, imports, exports, path-alias/local dependency classification, and diagnostics. Angular class roles are identified only from real `Component`/`Injectable` decorators imported from `@angular/core`, including aliases and namespace imports.
- Bounded `@repolens/core` analysis over the exact current validated Phase 3 scan inventory, with cancellation, progress, source/config byte and file-count limits, result limits, and inventory-scoped file reads. Resolver config selection handles bounded local relative `tsconfig` `extends` chains, effective `baseUrl`/`paths`, JSON imports, and ambiguous specialized configs without following package configs.
- Electron analysis worker/session/management/IPC/preload integration; Electron main retains full scan inventories and validated analysis results only in separate bounded per-project memory caches, while source contents remain transient.
- Project-details analysis UI with progress, cancellation, searchable symbols, import/export/dependency tables, and diagnostics.
- Emitted Electron worker smoke tests, parser/pipeline/IPC/preload/service tests, and Angular UI tests. `npm run test:electron-workers` verifies the compiled worker output paths without launching Electron's native GUI.
- Static-analysis, architecture, security, IPC, package-structure, development, and project-status documentation updates.

### Security and limitations

- Analysis reads only scanned source/configuration paths, never executes project code, does not type-check or follow imports into `node_modules`, and does not write source or analysis results to persistence.
- Phase 4 analysis produces syntax relationships; Phase 5 consumes them only through a separate explicit graph-generation action. Full scan inventories still inherit Phase 3's lack of an overall file-count ceiling.
- The Electron GUI/native-picker manual launch remains unverified in the sandbox because the native binary and graphical display are unavailable.

## [Unreleased] — Phase 3 scanner (target v0.3.0)

### Added

- Reusable core scanner with iterative directory-tree discovery; canonical-root and symlink-boundary checks; file classification; extension-derived language statistics; evidence-based technology detection; metadata; SHA-256 hashing; cancellation; progress; safe warnings/errors; and default exclusions for generated bundles, source maps, and common mobile web-output directories.
- Root `.gitignore` and `.repolensignore` support for a documented, tested pattern subset with explicit precedence. Mandatory `.git`/`node_modules` exclusions and default sensitive-path protections cannot be overridden by project negation.
- Scan schemas for strict config, result/file metadata, progress, warnings/errors, and per-project history summaries. Sensitive inclusion requires an explicit per-scan opt-in and risk acknowledgement.
- Electron-owned Node filesystem adapter and worker-thread scan execution, validated start/cancel/history/latest IPC, a narrow preload progress subscription, and bounded versioned JSON scan-history persistence.
- Project-details scan controls, progress/cancellation, language/technology evidence, current-session file inventory/hash results, and saved summary history.
- Synthetic scanner fixtures, core filesystem/scanner tests, Node adapter/IPC/preload/history service tests, and Angular project-details tests.
- [Scanner documentation](docs/SCANNING.md), architecture/security/IPC updates, and Phase 3 status tracking.

### Security and limitations

- Scanning does not execute imported code or commands, install dependencies, modify or upload the repository, or call a backend/AI service.
- Root ignore support is a subset, not full Git compatibility. Sensitive-name filtering is conservative but not a detector for secrets embedded in ordinary source files.
- Full file inventories and hashes are returned for the current scan session; persisted history contains at most 50 summaries per project and does not retain per-file details or contents.
- Electron GUI/native-picker manual launch remains unverified in the sandbox because the Electron binary and graphical display are unavailable.

## [0.2.0] - 2026-11-27

### Added

- Shared Zod contracts for projects, import previews/results, application settings, and structured IPC results.
- Native Electron folder selection with canonical path validation, root/system-directory safeguards, optional top-level marker detection, duplicate prevention, and an explicit confirmation step.
- A version-1 JSON project registry and a separate JSON settings file in Electron `userData`, backed by repository interfaces and atomic file replacement. Invalid persisted JSON is preserved as a quarantined file before safe defaults are used.
- Project registration, listing, active-project selection, metadata refresh, unavailable-folder preservation, and registration-only removal.
- Guarded project/settings IPC handlers and narrow preload methods with sender, payload, channel, and response validation.
- Angular welcome, project list, project details, and settings screens. At that milestone the details view reported “Not scanned yet”; no analysis results were fabricated.
- Persistent theme, startup project preference, removal-confirmation, and recent-project-limit settings.
- Temporary-directory tests for project path validation, JSON persistence, duplicate/concurrent registration, import lifecycle, unavailable folders, settings, IPC/preload validation, and theme application.
- Renderer development startup from the repository root using `ng serve` (or `npm start`), with shared contracts resolved directly from workspace source.

### Security and scope

- The v0.2.0 import flow did not recursively scan folders, read source files, initialize Git, execute scripts, install dependencies, modify/delete repository files, upload source, or call cloud/AI services.
- The registry repository interface is suitable for a future SQLite adapter; SQLite persistence and JSON-to-SQLite migration were not part of that milestone.

### Verification notes

- The Electron GUI could not be launched in the sandbox: the native Electron binary download failed and the environment has no display server. Builds and automated tests do not constitute a GUI launch test.

## [0.1.0] - 2026-11-27

### Added

- npm workspace foundation and strict TypeScript package boundaries.
- Migrated the existing Angular 21 renderer into `apps/desktop`.
- Minimal RepoLens welcome screen with version obtained through Electron IPC when available.
- Electron main/preload structure with a typed, allowlisted bridge and sender validation.
- Commander CLI executable foundation with `--version` and `--help`.
- Shared Zod contracts and initial core, language-support, database, export, and optional AI interfaces.
- ESLint, Prettier, Vitest, documentation, and project status tracking.

### Not included in v0.1.0

Repository scanning, parsing, persistence, graphs, API/model discovery, export generation, offline viewer, and AI providers were future work at that milestone.
