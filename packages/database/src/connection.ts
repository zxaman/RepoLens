import { chmodSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrateDatabase } from './migrations/index.js';
import { schema } from './schema/index.js';

export type RepoLensDatabase = ReturnType<typeof createDrizzleDatabase>;
export type RepoLensSqliteDriver = Database.Database;

function createDrizzleDatabase(driver: Database.Database) {
  return drizzle(driver, { schema });
}

export interface DatabaseConnection {
  readonly db: RepoLensDatabase;
  readonly driver: RepoLensSqliteDriver;
  close(): void;
}

export interface DatabaseConnectionFactory {
  open(databasePath: string): DatabaseConnection;
}

/** Opens the application-owned SQLite file; the caller must pass an app-data path, never a repo path. */
export function openRepoLensDatabase(databasePath: string): DatabaseConnection {
  if (databasePath.length === 0 || (databasePath !== ':memory:' && !isAbsolute(databasePath))) {
    throw new TypeError('The RepoLens database path must be absolute.');
  }

  const resolvedPath = databasePath === ':memory:' ? databasePath : resolve(databasePath);
  if (resolvedPath !== ':memory:') {
    mkdirSync(dirname(resolvedPath), { recursive: true, mode: 0o700 });
  }

  const driver = new Database(resolvedPath);
  try {
    driver.pragma('foreign_keys = ON');
    driver.pragma('busy_timeout = 5000');
    driver.pragma('synchronous = NORMAL');
    if (resolvedPath !== ':memory:') {
      driver.pragma('journal_mode = WAL');
    }
    migrateDatabase(driver);
    if (resolvedPath !== ':memory:' && process.platform !== 'win32') {
      chmodSync(resolvedPath, 0o600);
    }
    return {
      db: createDrizzleDatabase(driver),
      driver,
      close: () => driver.close(),
    };
  } catch (error) {
    driver.close();
    throw error;
  }
}
