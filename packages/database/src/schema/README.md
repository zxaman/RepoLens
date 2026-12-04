# SQLite schema

The version-1 schema is defined by the Drizzle tables in `index.ts` and created by migration `0001_initial_persistence`. It stores project registrations, singleton app settings/active-project state, normalized scan-history summaries and their language/technology/warning children, plus one-time legacy-import markers.

Full scan inventories and per-file hashes, source text, static-analysis/IR records, and graphs are intentionally not part of this schema. The current data-at-rest boundary and future incremental-index design are documented in [`docs/PERSISTENCE.md`](../../../../docs/PERSISTENCE.md).
