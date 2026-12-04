# Migrations

`migrations/index.ts` applies the ordered TypeScript migration list using SQLite `PRAGMA user_version`. Each upgrade is a synchronous transaction; an upgrade error rolls back the DDL and version number. A database with a newer schema version is rejected. Never modify an already released migration; add a new migration with the next version.

The initial v0.6 migration creates the project/settings/history schema and seeds the singleton settings row. A separate startup service imports the previous JSON registry, settings, and history in one transaction, with `legacy_imports` markers. Legacy files are retained; see [`docs/PERSISTENCE.md`](../../../../docs/PERSISTENCE.md).
