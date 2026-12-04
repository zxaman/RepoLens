import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { appSettings, CURRENT_SCHEMA_VERSION, openRepoLensDatabase } from './index.js';

async function temporaryDirectory(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'repolens-sqlite-test-'));
}

describe('SQLite persistence connection', () => {
  it('applies migrations once, seeds settings, and reopens the database', async () => {
    const directory = await temporaryDirectory();
    const databasePath = join(directory, 'user-data', 'repolens.sqlite');
    try {
      const first = openRepoLensDatabase(databasePath);
      expect(first.driver.pragma('user_version', { simple: true })).toBe(CURRENT_SCHEMA_VERSION);
      expect(first.driver.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(first.driver.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(first.db.select().from(appSettings).all()).toHaveLength(1);
      first.close();

      const reopened = openRepoLensDatabase(databasePath);
      expect(reopened.driver.pragma('user_version', { simple: true })).toBe(CURRENT_SCHEMA_VERSION);
      expect(reopened.db.select().from(appSettings).all()).toHaveLength(1);
      reopened.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('supports isolated in-memory databases and rejects relative paths', () => {
    const connection = openRepoLensDatabase(':memory:');
    expect(connection.db.select().from(appSettings).all()).toHaveLength(1);
    connection.close();
    expect(() => openRepoLensDatabase('relative.sqlite')).toThrow(/must be absolute/i);
  });

  it('fails closed when the database schema is newer than this build', async () => {
    const directory = await temporaryDirectory();
    const databasePath = join(directory, 'future.sqlite');
    const Database = (await import('better-sqlite3')).default;
    const driver = new Database(databasePath);
    driver.pragma(`user_version = ${CURRENT_SCHEMA_VERSION + 1}`);
    driver.close();
    try {
      expect(() => openRepoLensDatabase(databasePath)).toThrow(/newer than this RepoLens build/i);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
