# Persistence and local database (v0.6.0)

## Current implementation

The Electron main process owns one SQLite database at `app.getPath('userData')/repolens.sqlite`, outside imported repositories. `@repolens/database` opens it through Drizzle ORM and `better-sqlite3`; the renderer never opens a database or receives a database handle. The native driver is synchronous, so every database transaction is short and contains no file I/O, worker wait, or other `await`.

The connection enables SQLite foreign keys, a five-second busy timeout, WAL journaling, and `synchronous=NORMAL`. On POSIX systems, new data directories are created with mode `0700` and the database file is set to `0600`; on Windows, storage relies on the current user's `userData` directory ACL. SQLite schema upgrades are versioned with `PRAGMA user_version` and applied one migration at a time in a transaction. A database created by a newer RepoLens build is rejected rather than silently downgraded.

### Current tables

| Table                 | Stored data                                                                                                         | Retention / relationships                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `projects`            | Validated project registration, canonical root path, status, timestamps, and allowlisted repository indicators      | Unique canonical path key; referenced by settings and scan history             |
| `app_settings`        | Theme, default project, remove confirmation, recent-project limit, default graph layout, and active-project pointer | A seeded singleton; project references become `NULL` when a project is removed |
| `scan_summaries`      | Existing `ScanHistoryItem` counts, status, timestamps, and optional error summary                                   | At most 50 summaries per project; deleting a project cascades to its history   |
| `scan_language_stats` | Per-scan language name, file count, and byte total                                                                  | Normalized child rows of a scan summary                                        |
| `scan_technologies`   | Per-scan technology evidence and confidence                                                                         | Normalized child rows; evidence is bounded by the shared scan schema           |
| `scan_warnings`       | Per-scan warning code/message and optional project-relative path                                                    | Normalized child rows, preserving order                                        |
| `legacy_imports`      | One-time import marker and imported row count for each old JSON source                                              | Prevents JSON files left on disk from overwriting later SQLite changes         |

Repository adapters continue to validate domain inputs and outputs with the shared Zod schemas. Project creation/update/active selection, settings writes, scan-history append plus pruning, project deletion/cascades, and legacy import use SQLite transactions. Scan history is deterministically ordered by start time and scan ID.

### One-time migration from earlier desktop data

At startup, before IPC handlers are registered, RepoLens checks the migration markers and imports the old `project-registry.json`, `settings.json`, and `scan-history.json` only when their marker is absent. Validated project rows are imported before settings and history so foreign-key references can be checked. Scan history is capped at the existing 50-item per-project limit. Orphaned history records and invalid default/active project references are skipped or cleared rather than attached to another project.

Each source is read and validated using the prior JSON contract. All pending imports and their markers are committed in one SQLite transaction, so a database write failure does not produce a partially migrated registry/settings/history. Missing JSON files are treated as empty legacy stores. Malformed or schema-invalid files use the existing quarantine behavior: the file is renamed to a `.corrupt-*` recovery copy and safe defaults are imported. The original valid JSON files are retained after successful migration; RepoLens does not delete them. Migration is idempotent, and subsequent launches use SQLite only.

A failed database open, migration, or transaction is not silently replaced by an empty store: startup fails and reports a sanitized error. The legacy files remain available for recovery. Users should close RepoLens before manually copying or restoring `repolens.sqlite`; while the app is open, SQLite may also have active `-wal` and `-shm` files.

## Data-at-rest and privacy boundary

SQLite now persists project names/root paths and indicators, user settings, and the same bounded scan-history summaries that were previously stored as JSON. A summary can include technology evidence, warning messages, and optional project-relative warning paths. The migration markers record only fixed source names, timestamps, and row counts.

The following remain transient and are **not** written to SQLite or the legacy JSON stores:

- Full scan inventories, per-file metadata and SHA-256 digests, and scan configuration.
- Source text, TypeScript/JavaScript detail results, the full Analysis IR, and parser/analysis caches.
- Graph DTOs, Graphology data, graph exports, and renderer state.

Full scans and analysis/graph results continue to use bounded in-memory caches. Scan-history removal is coupled to project removal; database foreign-key cascades are a second consistency boundary. See [Scanning](SCANNING.md), [Static Analysis](STATIC_ANALYSIS.md), and [Security](SECURITY.md).

## Incremental indexing design and limits

This persistence milestone does **not** implement incremental scanning or analysis. Since it stores summary history only, RepoLens still performs a fresh scan and both analysis passes for each explicit user action. No prior file hash or file inventory is used as a cache key.

A future incremental index should add a separate, versioned per-project file-snapshot store. The design should:

1. Key records by project ID and normalized project-relative path, with the scan/config/parser versions that produced them.
2. Track size, modification time, classification, language, hash status, and SHA-256 only when hashing succeeded. Do not persist source contents.
3. Treat metadata as a hint, not proof of unchanged content: a metadata-only fast path must state its correctness trade-off. For correctness-first reuse, hash current file bytes and key syntax-cache entries by content digest plus adapter/parser version.
4. Recompute inventory-dependent local resolution against the current scan and current TypeScript configuration; do not reuse stale resolved targets just because a source file hash is unchanged.
5. Commit a completed snapshot atomically and never promote a cancelled/failed partial scan to the last-known-good index.
6. Define deletion/rename semantics as removal of the old path plus addition of the new path, and prevent cache reuse across project roots.
7. Add a distinct privacy decision for durable file paths/hashes, especially for scans that opt into sensitive paths. Current scan opt-in is session-scoped and does not imply permission to retain those paths after the session.

Any implementation should be benchmarked against full scans, tested for preserved results when files change or disappear, and documented before it changes the current memory-only inventory policy.

## Verification and known limits

Automated coverage includes migration version/idempotency, forward-version rejection, SQLite integrity settings, repository validation/transactions/retention/cascades, legacy JSON import and quarantine, and a mixed-language desktop workflow that closes and reopens the SQLite connection before continuing. These tests run in Node with the installed native driver; they do not launch the Electron GUI or verify an installer/ASAR distribution. A supported-platform desktop launch and packaged-driver verification remain manual release checks.
