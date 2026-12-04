import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_APP_SETTINGS,
  projectSchema,
  scanHistoryItemSchema,
  type Project,
  type ScanHistoryItem,
} from '@repolens/shared';
import { openRepoLensDatabase } from '@repolens/database';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteProjectRepository } from './sqlite-project-repository.js';
import { SqliteScanHistoryRepository } from './sqlite-scan-history-repository.js';
import { SqliteSettingsRepository } from './sqlite-settings-repository.js';
import { migrateLegacyJsonPersistence } from './legacy-json-migration.js';

const temporaryDirectories: string[] = [];
const timestamp = '2026-11-27T00:00:00.000Z';

async function makeDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'repolens-legacy-migration-test-'));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function project(rootPath: string, overrides: Partial<Project> = {}): Project {
  return projectSchema.parse({
    id: randomUUID(),
    name: 'legacy-project',
    rootPath,
    createdAt: timestamp,
    updatedAt: timestamp,
    status: 'registered',
    repositoryType: 'git',
    repositoryIndicators: ['.git', 'package.json'],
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
    durationMs: 10,
    directoriesDiscovered: 2,
    filesDiscovered: 5,
    filesProcessed: 4,
    sourceFiles: 2,
    configurationFiles: 1,
    packageManifests: 1,
    documentationFiles: 0,
    assetFiles: 0,
    otherFiles: 1,
    ignoredFiles: 1,
    ignoredDirectories: 1,
    sensitiveEntriesExcluded: 0,
    symlinksSkipped: 0,
    bytesHashed: 2048,
    languages: [{ name: 'TypeScript', fileCount: 2, totalBytes: 1400 }],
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
        message: 'A source file was unavailable.',
        relativePath: 'src/main.ts',
      },
    ],
    ...overrides,
  });
}

describe('legacy JSON to SQLite migration', () => {
  it('imports projects, active/default selections, settings, and normalized scan-history records once', async () => {
    const directory = await makeDirectory();
    const userDataDirectory = join(directory, 'user-data');
    const projectRegistryPath = join(userDataDirectory, 'project-registry.json');
    const settingsPath = join(userDataDirectory, 'settings.json');
    const scanHistoryPath = join(userDataDirectory, 'scan-history.json');
    const databasePath = join(userDataDirectory, 'repolens.sqlite');
    await mkdir(userDataDirectory, { recursive: true });
    const registered = project(join(directory, 'source'));
    const item = historyItem(registered.id);
    await writeFile(
      projectRegistryPath,
      JSON.stringify({ version: 1, projects: [registered], activeProjectId: registered.id }),
      'utf8',
    );
    await writeFile(
      settingsPath,
      JSON.stringify({
        ...DEFAULT_APP_SETTINGS,
        theme: 'dark',
        defaultProjectId: registered.id,
        recentProjectsLimit: 4,
      }),
      'utf8',
    );
    await writeFile(
      scanHistoryPath,
      JSON.stringify({ version: 1, projects: { [registered.id]: [item] } }),
      'utf8',
    );

    const connection = openRepoLensDatabase(databasePath);
    try {
      const summary = await migrateLegacyJsonPersistence(
        connection.db,
        {
          projectRegistryPath,
          settingsPath,
          scanHistoryPath,
        },
        () => new Date(timestamp),
      );
      expect(summary).toEqual({
        importedSources: ['project-registry.json', 'settings.json', 'scan-history.json'],
        importedProjects: 1,
        importedScanSummaries: 1,
      });
      const projects = new SqliteProjectRepository(connection.db);
      const settings = new SqliteSettingsRepository(connection.db);
      const history = new SqliteScanHistoryRepository(connection.db);
      await expect(projects.list()).resolves.toEqual([registered]);
      await expect(projects.getActiveProjectId()).resolves.toBe(registered.id);
      await expect(settings.get()).resolves.toMatchObject({
        theme: 'dark',
        defaultProjectId: registered.id,
        recentProjectsLimit: 4,
      });
      await expect(history.list(registered.id)).resolves.toEqual([item]);

      await writeFile(
        settingsPath,
        JSON.stringify({ ...DEFAULT_APP_SETTINGS, theme: 'light' }),
        'utf8',
      );
      const repeated = await migrateLegacyJsonPersistence(connection.db, {
        projectRegistryPath,
        settingsPath,
        scanHistoryPath,
      });
      expect(repeated).toEqual({
        importedSources: [],
        importedProjects: 0,
        importedScanSummaries: 0,
      });
      await expect(settings.get()).resolves.toMatchObject({ theme: 'dark' });
      await expect(readFile(projectRegistryPath, 'utf8')).resolves.toContain(registered.id);
      await expect(readFile(scanHistoryPath, 'utf8')).resolves.toContain(item.id);
    } finally {
      connection.close();
    }
  });

  it('quarantines malformed legacy data, initializes safe defaults, and keeps a recovery copy', async () => {
    const directory = await makeDirectory();
    const userDataDirectory = join(directory, 'user-data');
    const projectRegistryPath = join(userDataDirectory, 'project-registry.json');
    const settingsPath = join(userDataDirectory, 'settings.json');
    const scanHistoryPath = join(userDataDirectory, 'scan-history.json');
    await mkdir(userDataDirectory, { recursive: true });
    await writeFile(projectRegistryPath, '{broken project registry', 'utf8');
    const logger = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const connection = openRepoLensDatabase(join(userDataDirectory, 'repolens.sqlite'));
    try {
      const summary = await migrateLegacyJsonPersistence(connection.db, {
        projectRegistryPath,
        settingsPath,
        scanHistoryPath,
      });
      expect(summary.importedSources).toHaveLength(3);
      await expect(new SqliteProjectRepository(connection.db).list()).resolves.toEqual([]);
      await expect(new SqliteSettingsRepository(connection.db).get()).resolves.toEqual(
        DEFAULT_APP_SETTINGS,
      );
      const files = await readdir(userDataDirectory);
      expect(files.some((name) => name.startsWith('project-registry.json.corrupt-'))).toBe(true);
      await expect(readFile(projectRegistryPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      connection.close();
      logger.mockRestore();
    }
  });
});
