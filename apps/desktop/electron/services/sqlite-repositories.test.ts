import { randomUUID } from 'node:crypto';
import {
  appSettingsSchema,
  DEFAULT_APP_SETTINGS,
  projectSchema,
  scanHistoryItemSchema,
  type Project,
  type ScanHistoryItem,
} from '@repolens/shared';
import { describe, expect, it } from 'vitest';
import { openRepoLensDatabase } from '@repolens/database';
import { SqliteProjectRepository } from './sqlite-project-repository.js';
import { SqliteScanHistoryRepository } from './sqlite-scan-history-repository.js';
import { SqliteSettingsRepository } from './sqlite-settings-repository.js';

const timestamp = '2026-11-27T00:00:00.000Z';

function project(rootPath: string, overrides: Partial<Project> = {}): Project {
  return projectSchema.parse({
    id: randomUUID(),
    name: 'sample',
    rootPath,
    createdAt: timestamp,
    updatedAt: timestamp,
    status: 'registered',
    repositoryType: 'local',
    repositoryIndicators: [],
    ...overrides,
  });
}

function historyItem(projectId: string, overrides: Partial<ScanHistoryItem> = {}): ScanHistoryItem {
  return scanHistoryItemSchema.parse({
    id: randomUUID(),
    projectId,
    status: 'completed',
    startedAt: timestamp,
    completedAt: timestamp,
    durationMs: 3,
    directoriesDiscovered: 2,
    filesDiscovered: 4,
    filesProcessed: 3,
    sourceFiles: 2,
    configurationFiles: 1,
    packageManifests: 1,
    documentationFiles: 0,
    assetFiles: 0,
    otherFiles: 0,
    ignoredFiles: 1,
    ignoredDirectories: 1,
    sensitiveEntriesExcluded: 0,
    symlinksSkipped: 0,
    bytesHashed: 123,
    languages: [{ name: 'TypeScript', fileCount: 2, totalBytes: 100 }],
    technologies: [
      {
        name: 'Angular',
        category: 'frontend',
        certainty: 'confirmed',
        confidence: 'high',
        evidence: ['package.json dependencies'],
      },
    ],
    warnings: [
      {
        code: 'FILE_UNAVAILABLE',
        message: 'A file could not be read.',
        relativePath: 'src/main.ts',
      },
    ],
    ...overrides,
  });
}

describe('SQLite repositories', () => {
  it('preserves project registry semantics, path uniqueness, active selection, and settings', async () => {
    const connection = openRepoLensDatabase(':memory:');
    try {
      const projects = new SqliteProjectRepository(connection.db);
      const settings = new SqliteSettingsRepository(connection.db);
      const original = project('/workspace/sample');

      await expect(projects.create(original)).resolves.toEqual(original);
      await expect(projects.getById(original.id)).resolves.toEqual(original);
      await expect(projects.getByPath('/workspace/sample/')).resolves.toEqual(original);
      await expect(projects.create(project('/workspace/sample/'))).rejects.toMatchObject({
        code: 'PROJECT_ALREADY_REGISTERED',
      });
      await projects.setActiveProjectId(original.id);
      await expect(projects.getActiveProjectId()).resolves.toBe(original.id);

      const updated = projectSchema.parse({ ...original, status: 'unavailable' });
      await expect(projects.update(updated)).resolves.toEqual(updated);
      const preferences = appSettingsSchema.parse({
        ...DEFAULT_APP_SETTINGS,
        theme: 'dark',
        defaultProjectId: original.id,
        recentProjectsLimit: 5,
      });
      await expect(settings.update(preferences)).resolves.toEqual(preferences);
      await expect(projects.getActiveProjectId()).resolves.toBe(original.id);
      await expect(settings.get()).resolves.toEqual(preferences);

      await projects.delete(original.id);
      await expect(projects.getActiveProjectId()).resolves.toBeNull();
      await expect(settings.get()).resolves.toMatchObject({ defaultProjectId: null });
      await expect(projects.list()).resolves.toEqual([]);
    } finally {
      connection.close();
    }
  });

  it('round-trips normalized scan summaries, replaces duplicate IDs, prunes old history, and cascades deletes', async () => {
    const connection = openRepoLensDatabase(':memory:');
    try {
      const projects = new SqliteProjectRepository(connection.db);
      const history = new SqliteScanHistoryRepository(connection.db);
      const registered = project('/workspace/history');
      await projects.create(registered);

      const original = historyItem(registered.id);
      await expect(history.append(registered.id, original)).resolves.toEqual(original);
      await expect(history.list(registered.id)).resolves.toEqual([original]);
      await expect(history.getLatest(registered.id)).resolves.toEqual(original);

      const replaced = scanHistoryItemSchema.parse({ ...original, status: 'cancelled' });
      await history.append(registered.id, replaced);
      await expect(history.list(registered.id)).resolves.toEqual([replaced]);

      const newerItems = Array.from({ length: 55 }, (_, index) =>
        historyItem(registered.id, {
          startedAt: new Date(Date.UTC(2026, 10, 28, 0, index)).toISOString(),
          completedAt: new Date(Date.UTC(2026, 10, 28, 0, index)).toISOString(),
        }),
      );
      for (const item of newerItems) await history.append(registered.id, item);
      const retained = await history.list(registered.id);
      expect(retained).toHaveLength(50);
      expect(retained[0]?.id).toBe(newerItems.at(-1)?.id);

      await projects.delete(registered.id);
      await expect(history.list(registered.id)).resolves.toEqual([]);
    } finally {
      connection.close();
    }
  });
});
