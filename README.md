# RepoLens

**Understand your codebase.**

RepoLens is an open-source, local-first desktop project in active development. The project-management foundation registers local folders and saves application preferences. Phase 3 added a reusable local scanner, Phase 4 added bounded TypeScript/JavaScript AST analysis, and Phase 5 adds a reusable in-memory graph engine over those actual analysis results. The package version remains `0.2.0`; see [PROJECT_STATUS.md](PROJECT_STATUS.md) for the current milestone and verification state.

## Current capabilities

- Import a local folder with Electron's native folder picker, review its details, then confirm registration.
- Register ordinary folders whether or not they contain Git metadata or a package manifest. Optional import markers are metadata only.
- Normalize canonical paths, detect duplicate registrations (including symlink aliases and Windows path casing), and preserve registrations whose folders are temporarily unavailable.
- List, activate, refresh basic folder metadata, and remove project registrations. Removing a registration never removes or edits the original folder.
- Scan a registered project in a cancellable Electron worker thread: recursively discover files, apply bounded ignore and sensitive-file rules, classify files, detect extension-based languages and evidence-based technologies, record metadata, and compute streaming SHA-256 hashes.
- View real scan progress, per-file metadata and hashes for the current page session, language/technology evidence, warnings, and bounded per-project summary history. No mock analysis metrics are generated.
- Run bounded static analysis on the current validated scan inventory in a worker thread. Browse TypeScript/JavaScript symbols, import/export syntax, conservative local/alias/external dependency classifications, and diagnostics.
- Generate an evidence-based Graphology dependency graph from the real Phase 4 `AnalysisResult` through an explicit project-details action. Generation requires the matching current completed scan and a valid completed/partial analysis with at least one parsed source file; it reports counts, warnings, resolved/unresolved/external dependencies, and cycles. Query symbols/files, request bounded directional neighborhoods, traverse direct/transitive/reverse local dependencies, find paths, and request deterministic schema-validated JSON.
- Keep graph objects/results in process memory only; a newer analysis invalidates the previous graph, project removal disposes it, and application shutdown clears the provider. Project details provides a Cytoscape explorer that pages in the complete validated graph for its overview, then offers collapsible evidence-backed modules, path-spaced Clustered Architecture, paged module cards with Module Explorer navigation, and category, search, custom-node, application-flow, and neighborhood focus; type filters, eight layouts, labels, selection/highlighting, zoom/pan, and an inspector with source reveal. SVG/PNG can export the complete or current view; JSON always exports the complete graph. Every displayed edge comes from validated graph data; graphs are not persisted.
- Persist the project registry, settings, and up to 50 scan-history summaries per project under Electron's `userData` directory. Saved summaries omit file contents, inventories, hashes, analysis results, and graph data.
- Keep the renderer browser-only. Angular uses the typed, runtime-validated `window.repolens` preload API; Electron owns filesystem access and persistence.

Scanning, static analysis, and graph construction remain deliberately narrow. They do not execute imported-project code or commands, install dependencies, modify the repository, upload contents, or call a backend/cloud/AI service. The scanner does not parse ASTs or resolve dependencies; Phase 4 reads only source/configuration files already listed in the current `ScanResult`, resolves only against inventoried source/JSON paths, and uses scanned TypeScript config files with bounded local `extends`, `baseUrl`, and `paths` support. Phase 5 builds only evidence-backed import/export/containment relationships from the validated `AnalysisResult`: it does not infer calls, inheritance, API routes, or database models. Graphs are in-memory and not persisted. Project details loads and retains the full validated master graph through bounded snapshot pages. Complete Architecture clusters actual folder/file paths, can collapse real modules, and draws cross-module summaries only from analyzer-emitted edges; Clustered Architecture shows the same actual records in separated path-based regions. Neither view adds graph entities or discards master data. Module Explorer and focused category, custom, application-flow, search, and neighborhood views derive bounded presentations from that same graph; search is capped at 600 nodes, custom selection at 2,500, and neighborhoods at 250 nodes / 3 hops / 2,000 edges. Eight 2D layout choices are available (Complete Architecture, Clustered Architecture, Hierarchical Architecture, Dependency Network, Application Flow, Radial Network, advanced Force-Directed, and advanced Grid); Complete Architecture and Clustered Architecture use deterministic path-module positions, while advanced Force-Directed uses worker-backed fCoSE through 2,500 nodes and deterministic positions above that. 2D remains the default. SVG/PNG can export the complete or current view, including collapsed module summaries, while JSON always exports the complete graph. Optional 3D remains unevaluated and outside this implementation; no 3D implementation or default is claimed. Sensitive paths are excluded by default during scanning and require a scan-specific opt-in plus risk acknowledgement. `.gitignore` and `.repolensignore` support is a documented, tested root-level subset—not full Git compatibility. See [Scanner](docs/SCANNING.md), [Static Analysis](docs/STATIC_ANALYSIS.md), and [Graph Engine](docs/GRAPH_ENGINE.md) for limits and behavior.

## Architecture

- **Desktop renderer:** Angular 21 standalone application in `apps/desktop/src`; it has no Node.js filesystem or Electron APIs.
- **Electron main/worker/preload:** the ESM main process validates project/config requests, owns filesystem access, starts and cancels scan/analysis workers, and persists local history. The sandboxed CommonJS preload exposes only approved typed methods and validated progress subscriptions.
- **Shared contracts:** `packages/shared` defines Zod-validated project, scan, analysis, and graph DTO/results/progress/history contracts.
- **Reusable core:** `packages/core` contains the framework-independent scanner, bounded static-analysis pipeline, and Graphology in-memory graph engine. They do not depend on Angular or Electron; graph construction accepts host-supplied progress, cancellation, and event-loop yielding.
- **Language support:** `packages/language-support` registers the TypeScript Compiler API parser for TypeScript and JavaScript syntax extraction.
- **Persistence:** project registry, settings, and bounded scan summaries use versioned JSON in Electron `userData`, with atomic replacement and malformed-file quarantine. Full scans and analysis results are memory-only; SQLite/Drizzle persistence and migration are future work.
- **Other workspaces:** the CLI remains an executable foundation (`--version` / `--help`); the graph engine is available as a library/bridge capability with a complete-snapshot Cytoscape explorer, renderer SVG/PNG export, and validated JSON export, but no CLI graph command. Database indexing, GraphML, report/ZIP export, and AI remain future work.

See [Architecture](docs/ARCHITECTURE.md), [Scanner](docs/SCANNING.md), [Static Analysis](docs/STATIC_ANALYSIS.md), [Graph Engine](docs/GRAPH_ENGINE.md), [Project Management](docs/PROJECT_MANAGEMENT.md), and [IPC architecture](docs/IPC_ARCHITECTURE.md).

## Technology and requirements

- Node.js `>=22.12.0` (verified with Node 22.22.3) and npm 10 or newer (verified with npm 10.9.8).
- Angular 21, TypeScript 5.9, Electron, npm workspaces, Zod, Vitest, ESLint, and Prettier.
- Electron runs with context isolation, sandboxing, `nodeIntegration: false`, a restrictive Content Security Policy, sender validation, and an allowlisted IPC surface.

## Run the desktop app

From the repository root, install dependencies and start the desktop app:

```bash
npm ci
npm run dev:desktop
```

`npm run dev:desktop` builds the workspace packages and Electron code, starts the Angular renderer locally, then opens it in a separate RepoLens Electron window. Use that desktop window to import a folder. The `http://localhost:4200/` address printed by Angular is only the renderer server that Electron loads; opening it in a browser does not provide the native project-management bridge. Keep the command running and wait for the Electron window—Angular's first development build can take a couple of minutes. A graphical desktop session and Electron's native binary are required. Rerun `npm ci` after pulling dependency updates; the desktop startup script checks for `cytoscape` and `cytoscape-fcose`, with an install hint if either is missing.

## Development and validation

```bash
npm run build
npm run typecheck
npm test
npm run lint
npm run format:check
```

For renderer-only UI work, `ng serve` (also available as `npm start` or `npm run dev:web`) starts a browser preview. It does not include Electron's native APIs, so project import, scanning, and analysis are not available in that preview.

The CLI is a separate, early foundation and currently supports only version and help; it does not import, scan, or analyze projects:

```bash
npm run build:cli
npm run cli -- --version
npm run cli -- --help
```

`npm run build` builds the workspace packages, CLI, Electron TypeScript/preload bundle, and production Angular renderer. Scanner automated tests use only the checked-in synthetic fixture in `fixtures/scanner/basic/`; they do not traverse arbitrary developer-machine repositories. Running the Electron GUI additionally requires the native Electron binary and a graphical session.

## Data and privacy

Project registrations, settings, and bounded scan summaries remain in the application's local `userData` directory. Full scan inventories—including paths, metadata, and hashes—and validated analysis results are held only in separate per-project LRU caches in application memory, each capped at 50 projects; saved scan history contains summaries only. Source text, analysis results, and graph data are not persisted. Graphs are generated only through the explicit project-details action for the matching current completed scan and analysis; the main-process provider retains the latest graph per project, replaces it when analysis or graph generation invalidates it, and clears it on removal, cleanup, expiry, or application shutdown. The scanner reads root ignore files, inspects bounded `package.json` manifests for allowlisted technology evidence, and detects other configuration evidence from filenames before streaming eligible file bytes for hashing. Static analysis reads only inventoried source/config files within fixed limits. File contents are not displayed or persisted. Imported-project code is never executed, dependencies are never installed, and the repository is never modified or uploaded.

## Project status

See [PROJECT_STATUS.md](PROJECT_STATUS.md) for the exact verification results, known limitations, and any incomplete acceptance criteria. The Electron GUI/native picker has not been launched in this sandbox because its native binary could not be downloaded and no display server is available; compilation/tests are not a manual GUI smoke test.

## Documentation

- [Scanner and ignore support](docs/SCANNING.md)
- [Static analysis](docs/STATIC_ANALYSIS.md)
- [Graph engine](docs/GRAPH_ENGINE.md)
- [Project management](docs/PROJECT_MANAGEMENT.md)
- [Architecture](docs/ARCHITECTURE.md)
- [IPC and Electron security](docs/IPC_ARCHITECTURE.md)
- [Security policy](docs/SECURITY.md)
- [Installation](docs/INSTALLATION.md)
- [Development guide](docs/DEVELOPMENT.md)
- [Package structure](docs/PACKAGE_STRUCTURE.md)
- [Roadmap](docs/ROADMAP.md)

## License

MIT. See [LICENSE](LICENSE).
