import {
  integer,
  index,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import type { ProjectIndicator, ScanTechnology, ScanWarning } from '@repolens/shared';

export const projects = sqliteTable(
  'projects',
  {
    id: text('id').primaryKey().notNull(),
    name: text('name').notNull(),
    rootPath: text('root_path').notNull(),
    rootPathKey: text('root_path_key').notNull(),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    lastOpenedAt: text('last_opened_at'),
    status: text('status').$type<'registered' | 'unavailable'>().notNull(),
    repositoryType: text('repository_type').$type<'git' | 'local'>().notNull(),
    repositoryIndicators: text('repository_indicators', { mode: 'json' })
      .$type<ProjectIndicator[]>()
      .notNull(),
  },
  (table) => [uniqueIndex('projects_root_path_key_uq').on(table.rootPathKey)],
);

/** The singleton stores UI preferences plus the active-project pointer owned by ProjectRepository. */
export const appSettings = sqliteTable('app_settings', {
  id: integer('id').primaryKey(),
  theme: text('theme').$type<'system' | 'light' | 'dark'>().notNull(),
  defaultProjectId: text('default_project_id').references(() => projects.id, {
    onDelete: 'set null',
  }),
  activeProjectId: text('active_project_id').references(() => projects.id, {
    onDelete: 'set null',
  }),
  confirmBeforeRemovingProject: integer('confirm_before_removing_project', {
    mode: 'boolean',
  }).notNull(),
  recentProjectsLimit: integer('recent_projects_limit').notNull(),
  defaultGraphLayout: text('default_graph_layout')
    .$type<
      | 'architecture'
      | 'clustered'
      | 'hierarchical'
      | 'dependencies'
      | 'application-flow'
      | 'radial'
      | 'force'
      | 'grid'
    >()
    .notNull(),
});

export const scanSummaries = sqliteTable(
  'scan_summaries',
  {
    id: text('id').primaryKey().notNull(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    status: text('status').$type<'completed' | 'failed' | 'cancelled'>().notNull(),
    startedAt: text('started_at').notNull(),
    completedAt: text('completed_at').notNull(),
    durationMs: integer('duration_ms').notNull(),
    directoriesDiscovered: integer('directories_discovered').notNull(),
    filesDiscovered: integer('files_discovered').notNull(),
    filesProcessed: integer('files_processed').notNull(),
    sourceFiles: integer('source_files').notNull(),
    configurationFiles: integer('configuration_files').notNull(),
    packageManifests: integer('package_manifests').notNull(),
    documentationFiles: integer('documentation_files').notNull(),
    assetFiles: integer('asset_files').notNull(),
    otherFiles: integer('other_files').notNull(),
    ignoredFiles: integer('ignored_files').notNull(),
    ignoredDirectories: integer('ignored_directories').notNull(),
    sensitiveEntriesExcluded: integer('sensitive_entries_excluded').notNull(),
    symlinksSkipped: integer('symlinks_skipped').notNull(),
    bytesHashed: integer('bytes_hashed').notNull(),
    errorSummary: text('error_summary'),
  },
  (table) => [index('scan_summaries_project_started_idx').on(table.projectId, table.startedAt)],
);

export const scanLanguageStats = sqliteTable(
  'scan_language_stats',
  {
    scanId: text('scan_id')
      .notNull()
      .references(() => scanSummaries.id, { onDelete: 'cascade' }),
    language: text('language').notNull(),
    fileCount: integer('file_count').notNull(),
    totalBytes: integer('total_bytes').notNull(),
  },
  (table) => [primaryKey({ columns: [table.scanId, table.language] })],
);

export const scanTechnologies = sqliteTable(
  'scan_technologies',
  {
    scanId: text('scan_id')
      .notNull()
      .references(() => scanSummaries.id, { onDelete: 'cascade' }),
    ordinal: integer('ordinal').notNull(),
    name: text('name').notNull(),
    category: text('category').$type<ScanTechnology['category']>().notNull(),
    certainty: text('certainty').$type<ScanTechnology['certainty']>().notNull(),
    confidence: text('confidence').$type<ScanTechnology['confidence']>().notNull(),
    evidence: text('evidence', { mode: 'json' }).$type<string[]>().notNull(),
  },
  (table) => [primaryKey({ columns: [table.scanId, table.ordinal] })],
);

export const scanWarnings = sqliteTable(
  'scan_warnings',
  {
    scanId: text('scan_id')
      .notNull()
      .references(() => scanSummaries.id, { onDelete: 'cascade' }),
    ordinal: integer('ordinal').notNull(),
    code: text('code').$type<ScanWarning['code']>().notNull(),
    message: text('message').notNull(),
    relativePath: text('relative_path'),
  },
  (table) => [primaryKey({ columns: [table.scanId, table.ordinal] })],
);

/** Marks each legacy JSON source as imported once; source files are retained as recovery copies. */
export const legacyImports = sqliteTable('legacy_imports', {
  sourceKey: text('source_key').primaryKey().notNull(),
  importedAt: text('imported_at').notNull(),
  recordCount: integer('record_count').notNull(),
});

export const schema = {
  projects,
  appSettings,
  scanSummaries,
  scanLanguageStats,
  scanTechnologies,
  scanWarnings,
  legacyImports,
};
