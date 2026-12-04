import type Database from 'better-sqlite3';

export const initialMigration = {
  version: 1,
  name: '0001_initial_persistence',
  up(database: Database.Database): void {
    database.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL,
        root_path_key TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_opened_at TEXT,
        status TEXT NOT NULL CHECK (status IN ('registered', 'unavailable')),
        repository_type TEXT NOT NULL CHECK (repository_type IN ('git', 'local')),
        repository_indicators TEXT NOT NULL CHECK (
          json_valid(repository_indicators) AND json_type(repository_indicators) = 'array'
        )
      ) STRICT;

      CREATE TABLE app_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        theme TEXT NOT NULL CHECK (theme IN ('system', 'light', 'dark')),
        default_project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        active_project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        confirm_before_removing_project INTEGER NOT NULL CHECK (confirm_before_removing_project IN (0, 1)),
        recent_projects_limit INTEGER NOT NULL CHECK (recent_projects_limit BETWEEN 1 AND 50),
        default_graph_layout TEXT NOT NULL CHECK (
          default_graph_layout IN ('architecture', 'clustered', 'hierarchical', 'dependencies',
            'application-flow', 'radial', 'force', 'grid')
        )
      ) STRICT;

      CREATE TABLE scan_summaries (
        id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('completed', 'failed', 'cancelled')),
        started_at TEXT NOT NULL,
        completed_at TEXT NOT NULL,
        duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
        directories_discovered INTEGER NOT NULL CHECK (directories_discovered >= 0),
        files_discovered INTEGER NOT NULL CHECK (files_discovered >= 0),
        files_processed INTEGER NOT NULL CHECK (files_processed >= 0),
        source_files INTEGER NOT NULL CHECK (source_files >= 0),
        configuration_files INTEGER NOT NULL CHECK (configuration_files >= 0),
        package_manifests INTEGER NOT NULL CHECK (package_manifests >= 0),
        documentation_files INTEGER NOT NULL CHECK (documentation_files >= 0),
        asset_files INTEGER NOT NULL CHECK (asset_files >= 0),
        other_files INTEGER NOT NULL CHECK (other_files >= 0),
        ignored_files INTEGER NOT NULL CHECK (ignored_files >= 0),
        ignored_directories INTEGER NOT NULL CHECK (ignored_directories >= 0),
        sensitive_entries_excluded INTEGER NOT NULL CHECK (sensitive_entries_excluded >= 0),
        symlinks_skipped INTEGER NOT NULL CHECK (symlinks_skipped >= 0),
        bytes_hashed INTEGER NOT NULL CHECK (bytes_hashed >= 0),
        error_summary TEXT
      ) STRICT;
      CREATE INDEX scan_summaries_project_started_idx
        ON scan_summaries(project_id, started_at DESC);

      CREATE TABLE scan_language_stats (
        scan_id TEXT NOT NULL REFERENCES scan_summaries(id) ON DELETE CASCADE,
        language TEXT NOT NULL,
        file_count INTEGER NOT NULL CHECK (file_count >= 0),
        total_bytes INTEGER NOT NULL CHECK (total_bytes >= 0),
        PRIMARY KEY (scan_id, language)
      ) STRICT;

      CREATE TABLE scan_technologies (
        scan_id TEXT NOT NULL REFERENCES scan_summaries(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
        name TEXT NOT NULL,
        category TEXT NOT NULL CHECK (category IN ('frontend', 'backend', 'database', 'tooling')),
        certainty TEXT NOT NULL CHECK (certainty IN ('confirmed', 'inferred')),
        confidence TEXT NOT NULL CHECK (confidence IN ('high', 'medium')),
        evidence TEXT NOT NULL CHECK (json_valid(evidence) AND json_type(evidence) = 'array'),
        PRIMARY KEY (scan_id, ordinal)
      ) STRICT;

      CREATE TABLE scan_warnings (
        scan_id TEXT NOT NULL REFERENCES scan_summaries(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
        code TEXT NOT NULL,
        message TEXT NOT NULL,
        relative_path TEXT,
        PRIMARY KEY (scan_id, ordinal)
      ) STRICT;

      CREATE TABLE legacy_imports (
        source_key TEXT PRIMARY KEY NOT NULL,
        imported_at TEXT NOT NULL,
        record_count INTEGER NOT NULL CHECK (record_count >= 0)
      ) STRICT;

      INSERT INTO app_settings (
        id, theme, default_project_id, active_project_id,
        confirm_before_removing_project, recent_projects_limit, default_graph_layout
      ) VALUES (1, 'system', NULL, NULL, 1, 10, 'architecture');
    `);
  },
} as const;
