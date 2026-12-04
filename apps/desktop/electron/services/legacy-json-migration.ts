import { eq } from 'drizzle-orm';
import {
  appSettings,
  legacyImports,
  projects,
  scanLanguageStats,
  scanSummaries,
  scanTechnologies,
  scanWarnings,
  type RepoLensDatabase,
} from '@repolens/database';
import {
  appSettingsSchema,
  DEFAULT_APP_SETTINGS,
  scanHistoryItemSchema,
  type ScanHistoryItem,
} from '@repolens/shared';
import { canonicalPathKey } from './project-path-utils.js';
import { readValidatedJson } from './atomic-json-file.js';
import { emptyProjectRegistry, projectRegistrySchema } from './json-project-repository.js';
import { emptyScanHistoryFile, scanHistoryFileSchema } from './json-scan-history-repository.js';

const PROJECT_REGISTRY_SOURCE = 'project-registry.json';
const SETTINGS_SOURCE = 'settings.json';
const SCAN_HISTORY_SOURCE = 'scan-history.json';
const HISTORY_PER_PROJECT_LIMIT = 50;

export interface LegacyPersistencePaths {
  readonly projectRegistryPath: string;
  readonly settingsPath: string;
  readonly scanHistoryPath: string;
}

export interface LegacyMigrationSummary {
  readonly importedSources: readonly string[];
  readonly importedProjects: number;
  readonly importedScanSummaries: number;
}

/**
 * One-time, transactional import of the v0.2-v0.5 JSON stores. Legacy files are never deleted;
 * malformed files are quarantined by readValidatedJson, preserving the original as a recovery copy.
 */
export async function migrateLegacyJsonPersistence(
  database: RepoLensDatabase,
  paths: LegacyPersistencePaths,
  now: () => Date = () => new Date(),
): Promise<LegacyMigrationSummary> {
  const alreadyImported = new Set(
    database
      .select({ sourceKey: legacyImports.sourceKey })
      .from(legacyImports)
      .all()
      .map((row) => row.sourceKey),
  );
  const needsProjects = !alreadyImported.has(PROJECT_REGISTRY_SOURCE);
  const needsSettings = !alreadyImported.has(SETTINGS_SOURCE);
  const needsHistory = !alreadyImported.has(SCAN_HISTORY_SOURCE);
  if (!needsProjects && !needsSettings && !needsHistory) {
    return { importedSources: [], importedProjects: 0, importedScanSummaries: 0 };
  }

  const [registry, settings, history] = await Promise.all([
    needsProjects
      ? readValidatedJson(
          paths.projectRegistryPath,
          projectRegistrySchema,
          emptyProjectRegistry(),
          'project registry',
        )
      : Promise.resolve(emptyProjectRegistry()),
    needsSettings
      ? readValidatedJson(
          paths.settingsPath,
          appSettingsSchema,
          { ...DEFAULT_APP_SETTINGS },
          'application settings',
        )
      : Promise.resolve({ ...DEFAULT_APP_SETTINGS }),
    needsHistory
      ? readValidatedJson(
          paths.scanHistoryPath,
          scanHistoryFileSchema,
          emptyScanHistoryFile(),
          'scan history',
        )
      : Promise.resolve(emptyScanHistoryFile()),
  ]);
  const importedAt = now().toISOString();
  const importedSources: string[] = [];
  let importedProjects = 0;
  let importedScanSummaries = 0;

  database.transaction((transaction) => {
    const sourceIsImported = (sourceKey: string): boolean =>
      transaction
        .select({ sourceKey: legacyImports.sourceKey })
        .from(legacyImports)
        .where(eq(legacyImports.sourceKey, sourceKey))
        .get() !== undefined;
    const markImported = (sourceKey: string, recordCount: number): void => {
      transaction
        .insert(legacyImports)
        .values({ sourceKey, importedAt, recordCount })
        .onConflictDoNothing()
        .run();
      importedSources.push(sourceKey);
    };

    if (needsProjects && !sourceIsImported(PROJECT_REGISTRY_SOURCE)) {
      for (const candidate of registry.projects) {
        const project = candidate;
        const sameId = transaction
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.id, project.id))
          .get();
        const rootPathKey = canonicalPathKey(project.rootPath);
        const samePath = transaction
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.rootPathKey, rootPathKey))
          .get();
        if (sameId !== undefined || samePath !== undefined) continue;
        transaction
          .insert(projects)
          .values({ ...project, rootPathKey })
          .run();
        importedProjects += 1;
      }
      if (registry.activeProjectId !== null) {
        const activeProject = transaction
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.id, registry.activeProjectId))
          .get();
        if (activeProject !== undefined) {
          transaction
            .update(appSettings)
            .set({ activeProjectId: registry.activeProjectId })
            .where(eq(appSettings.id, 1))
            .run();
        }
      }
      markImported(PROJECT_REGISTRY_SOURCE, importedProjects);
    }

    if (needsSettings && !sourceIsImported(SETTINGS_SOURCE)) {
      const validatedSettings = appSettingsSchema.parse(settings);
      const defaultProjectId =
        validatedSettings.defaultProjectId !== null &&
        transaction
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.id, validatedSettings.defaultProjectId))
          .get() !== undefined
          ? validatedSettings.defaultProjectId
          : null;
      transaction
        .update(appSettings)
        .set({
          theme: validatedSettings.theme,
          defaultProjectId,
          confirmBeforeRemovingProject: validatedSettings.confirmBeforeRemovingProject,
          recentProjectsLimit: validatedSettings.recentProjectsLimit,
          defaultGraphLayout: validatedSettings.defaultGraphLayout,
        })
        .where(eq(appSettings.id, 1))
        .run();
      markImported(SETTINGS_SOURCE, 1);
    }

    if (needsHistory && !sourceIsImported(SCAN_HISTORY_SOURCE)) {
      const projectIds = Object.keys(history.projects).sort();
      for (const projectId of projectIds) {
        const project = transaction
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.id, projectId))
          .get();
        if (project === undefined) continue;

        const recentItems = [...(history.projects[projectId] ?? [])]
          .sort((left, right) => right.startedAt.localeCompare(left.startedAt))
          .slice(0, HISTORY_PER_PROJECT_LIMIT);
        for (const rawItem of recentItems) {
          const item = scanHistoryItemSchema.parse(rawItem);
          if (
            transaction
              .select({ id: scanSummaries.id })
              .from(scanSummaries)
              .where(eq(scanSummaries.id, item.id))
              .get() !== undefined
          ) {
            continue;
          }
          insertScanHistoryItem(transaction, item);
          importedScanSummaries += 1;
        }
      }
      markImported(SCAN_HISTORY_SOURCE, importedScanSummaries);
    }
  });

  return { importedSources, importedProjects, importedScanSummaries };
}

function insertScanHistoryItem(
  transaction: Parameters<RepoLensDatabase['transaction']>[0] extends (value: infer T) => unknown
    ? T
    : never,
  item: ScanHistoryItem,
): void {
  const { languages, technologies, warnings, ...summary } = item;
  transaction
    .insert(scanSummaries)
    .values({
      ...summary,
      errorSummary: summary.errorSummary ?? null,
    })
    .run();
  if (languages.length > 0) {
    transaction
      .insert(scanLanguageStats)
      .values(
        languages.map(({ name, fileCount, totalBytes }) => ({
          scanId: item.id,
          language: name,
          fileCount,
          totalBytes,
        })),
      )
      .run();
  }
  if (technologies.length > 0) {
    transaction
      .insert(scanTechnologies)
      .values(
        technologies.map((technology, ordinal) => ({
          scanId: item.id,
          ordinal,
          ...technology,
          evidence: [...technology.evidence],
        })),
      )
      .run();
  }
  if (warnings.length > 0) {
    transaction
      .insert(scanWarnings)
      .values(
        warnings.map((warning, ordinal) => ({
          scanId: item.id,
          ordinal,
          code: warning.code,
          message: warning.message,
          relativePath: warning.relativePath ?? null,
        })),
      )
      .run();
  }
}
