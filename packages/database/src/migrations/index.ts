import type Database from 'better-sqlite3';
import { initialMigration } from './0001-initial.js';

const migrations = [initialMigration] as const;
export const CURRENT_SCHEMA_VERSION = migrations.at(-1)?.version ?? 0;

/** Applies each versioned schema change atomically; newer databases fail closed. */
export function migrateDatabase(database: Database.Database): void {
  const appliedVersion = Number(database.pragma('user_version', { simple: true }));
  if (!Number.isSafeInteger(appliedVersion) || appliedVersion < 0) {
    throw new Error('The SQLite database reports an invalid schema version.');
  }
  if (appliedVersion > CURRENT_SCHEMA_VERSION) {
    throw new Error(
      `The SQLite database schema version ${appliedVersion} is newer than this RepoLens build supports (${CURRENT_SCHEMA_VERSION}).`,
    );
  }

  for (const migration of migrations) {
    if (migration.version <= appliedVersion) continue;
    const applyMigration = database.transaction(() => {
      migration.up(database);
      database.pragma(`user_version = ${migration.version}`);
    });
    applyMigration();
  }
}
