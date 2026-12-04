import { eq } from 'drizzle-orm';
import { appSettings, type RepoLensDatabase } from '@repolens/database';
import { appSettingsSchema, DEFAULT_APP_SETTINGS, type AppSettings } from '@repolens/shared';
import { ServiceError } from './service-error.js';
import type { SettingsRepository } from './settings-repository.js';

export class SqliteSettingsRepository implements SettingsRepository {
  constructor(private readonly database: RepoLensDatabase) {}

  async get(): Promise<AppSettings> {
    const row = this.database.select().from(appSettings).where(eq(appSettings.id, 1)).get();
    if (row === undefined) {
      throw new Error('The RepoLens app-settings row is missing.');
    }
    return appSettingsSchema.parse({
      theme: row.theme,
      defaultProjectId: row.defaultProjectId,
      confirmBeforeRemovingProject: row.confirmBeforeRemovingProject,
      recentProjectsLimit: row.recentProjectsLimit,
      defaultGraphLayout: row.defaultGraphLayout,
    });
  }

  async update(settings: AppSettings): Promise<AppSettings> {
    const parsed = appSettingsSchema.safeParse(settings);
    if (!parsed.success) {
      throw new ServiceError('INVALID_INPUT', 'The supplied settings are invalid.');
    }
    this.database.transaction((transaction) => {
      transaction.update(appSettings).set(parsed.data).where(eq(appSettings.id, 1)).run();
    });
    return parsed.data;
  }

  reset(): Promise<AppSettings> {
    return this.update(DEFAULT_APP_SETTINGS);
  }
}
