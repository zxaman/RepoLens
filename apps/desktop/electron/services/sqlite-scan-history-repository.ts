import { asc, desc, eq, inArray } from 'drizzle-orm';
import { scanHistoryItemSchema, type ScanHistoryItem } from '@repolens/shared';
import {
  scanLanguageStats,
  scanSummaries,
  scanTechnologies,
  scanWarnings,
  type RepoLensDatabase,
} from '@repolens/database';
import { ServiceError } from './service-error.js';
import type { ScanHistoryRepository } from './scan-history-repository.js';

const HISTORY_PER_PROJECT_LIMIT = 50;

export class SqliteScanHistoryRepository implements ScanHistoryRepository {
  constructor(private readonly database: RepoLensDatabase) {}

  async list(projectId: string): Promise<readonly ScanHistoryItem[]> {
    const rows = this.database
      .select()
      .from(scanSummaries)
      .where(eq(scanSummaries.projectId, projectId))
      .orderBy(desc(scanSummaries.startedAt), asc(scanSummaries.id))
      .limit(HISTORY_PER_PROJECT_LIMIT)
      .all();
    return readHistoryItems(this.database, rows);
  }

  async getLatest(projectId: string): Promise<ScanHistoryItem | null> {
    const rows = this.database
      .select()
      .from(scanSummaries)
      .where(eq(scanSummaries.projectId, projectId))
      .orderBy(desc(scanSummaries.startedAt), asc(scanSummaries.id))
      .limit(1)
      .all();
    return readHistoryItems(this.database, rows)[0] ?? null;
  }

  async append(projectId: string, item: ScanHistoryItem): Promise<ScanHistoryItem> {
    const parsed = scanHistoryItemSchema.safeParse(item);
    if (!parsed.success || parsed.data.projectId !== projectId) {
      throw new ServiceError('INVALID_INPUT', 'The scan history record is invalid.');
    }
    const value = parsed.data;
    const { languages, technologies, warnings, ...summary } = value;

    this.database.transaction((transaction) => {
      transaction
        .insert(scanSummaries)
        .values({ ...summary, errorSummary: summary.errorSummary ?? null })
        .onConflictDoUpdate({
          target: scanSummaries.id,
          set: { ...summary, errorSummary: summary.errorSummary ?? null },
        })
        .run();
      transaction.delete(scanLanguageStats).where(eq(scanLanguageStats.scanId, value.id)).run();
      transaction.delete(scanTechnologies).where(eq(scanTechnologies.scanId, value.id)).run();
      transaction.delete(scanWarnings).where(eq(scanWarnings.scanId, value.id)).run();

      if (languages.length > 0) {
        transaction
          .insert(scanLanguageStats)
          .values(
            languages.map(({ name, ...language }) => ({
              scanId: value.id,
              language: name,
              ...language,
            })),
          )
          .run();
      }
      if (technologies.length > 0) {
        transaction
          .insert(scanTechnologies)
          .values(
            technologies.map((technology, ordinal) => ({
              scanId: value.id,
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
              scanId: value.id,
              ordinal,
              code: warning.code,
              message: warning.message,
              relativePath: warning.relativePath ?? null,
            })),
          )
          .run();
      }

      const currentIds = transaction
        .select({ id: scanSummaries.id })
        .from(scanSummaries)
        .where(eq(scanSummaries.projectId, projectId))
        .orderBy(desc(scanSummaries.startedAt), asc(scanSummaries.id))
        .all()
        .map((row) => row.id);
      const expiredIds = currentIds.slice(HISTORY_PER_PROJECT_LIMIT);
      if (expiredIds.length > 0) {
        transaction.delete(scanSummaries).where(inArray(scanSummaries.id, expiredIds)).run();
      }
    });

    return value;
  }

  async removeProject(projectId: string): Promise<void> {
    this.database.transaction((transaction) => {
      transaction.delete(scanSummaries).where(eq(scanSummaries.projectId, projectId)).run();
    });
  }
}

function readHistoryItems(
  database: RepoLensDatabase,
  rows: readonly (typeof scanSummaries.$inferSelect)[],
): ScanHistoryItem[] {
  if (rows.length === 0) return [];
  const scanIds = rows.map((row) => row.id);
  const languagesByScan = groupByScan(
    database
      .select()
      .from(scanLanguageStats)
      .where(inArray(scanLanguageStats.scanId, scanIds))
      .all(),
  );
  const technologiesByScan = groupByScan(
    database
      .select()
      .from(scanTechnologies)
      .where(inArray(scanTechnologies.scanId, scanIds))
      .orderBy(asc(scanTechnologies.ordinal))
      .all(),
  );
  const warningsByScan = groupByScan(
    database
      .select()
      .from(scanWarnings)
      .where(inArray(scanWarnings.scanId, scanIds))
      .orderBy(asc(scanWarnings.ordinal))
      .all(),
  );

  return rows.map((row) =>
    scanHistoryItemSchema.parse({
      id: row.id,
      projectId: row.projectId,
      status: row.status,
      startedAt: row.startedAt,
      completedAt: row.completedAt,
      durationMs: row.durationMs,
      directoriesDiscovered: row.directoriesDiscovered,
      filesDiscovered: row.filesDiscovered,
      filesProcessed: row.filesProcessed,
      sourceFiles: row.sourceFiles,
      configurationFiles: row.configurationFiles,
      packageManifests: row.packageManifests,
      documentationFiles: row.documentationFiles,
      assetFiles: row.assetFiles,
      otherFiles: row.otherFiles,
      ignoredFiles: row.ignoredFiles,
      ignoredDirectories: row.ignoredDirectories,
      sensitiveEntriesExcluded: row.sensitiveEntriesExcluded,
      symlinksSkipped: row.symlinksSkipped,
      bytesHashed: row.bytesHashed,
      languages:
        languagesByScan.get(row.id)?.map(({ language, fileCount, totalBytes }) => ({
          name: language,
          fileCount,
          totalBytes,
        })) ?? [],
      technologies:
        technologiesByScan
          .get(row.id)
          ?.map(({ name, category, certainty, confidence, evidence }) => ({
            name,
            category,
            certainty,
            confidence,
            evidence,
          })) ?? [],
      warnings:
        warningsByScan.get(row.id)?.map(({ code, message, relativePath }) => ({
          code,
          message,
          ...(relativePath === null ? {} : { relativePath }),
        })) ?? [],
      ...(row.errorSummary === null ? {} : { errorSummary: row.errorSummary }),
    }),
  );
}

function groupByScan<T extends { readonly scanId: string }>(rows: readonly T[]): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const current = grouped.get(row.scanId) ?? [];
    current.push(row);
    grouped.set(row.scanId, current);
  }
  return grouped;
}
