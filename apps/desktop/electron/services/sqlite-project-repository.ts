import { asc, eq } from 'drizzle-orm';
import { appSettings, projects, type RepoLensDatabase } from '@repolens/database';
import { projectSchema, type Project } from '@repolens/shared';
import { canonicalPathKey } from './project-path-utils.js';
import { ServiceError } from './service-error.js';
import type { ProjectRepository } from './project-repository.js';

export class SqliteProjectRepository implements ProjectRepository {
  constructor(private readonly database: RepoLensDatabase) {}

  async list(): Promise<readonly Project[]> {
    const rows = this.database.select().from(projects).orderBy(asc(projects.createdAt)).all();
    return rows.map(toProject);
  }

  async getById(id: string): Promise<Project | null> {
    const row = this.database.select().from(projects).where(eq(projects.id, id)).get();
    return row === undefined ? null : toProject(row);
  }

  async getByPath(path: string): Promise<Project | null> {
    const row = this.database
      .select()
      .from(projects)
      .where(eq(projects.rootPathKey, canonicalPathKey(path)))
      .get();
    return row === undefined ? null : toProject(row);
  }

  async create(project: Project): Promise<Project> {
    const validated = projectSchema.parse(project);
    return this.database.transaction((transaction) => {
      if (
        transaction
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.id, validated.id))
          .get()
      ) {
        throw new ServiceError('INVALID_INPUT', 'A project with this identifier already exists.');
      }
      const rootPathKey = canonicalPathKey(validated.rootPath);
      if (
        transaction
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.rootPathKey, rootPathKey))
          .get()
      ) {
        throw new ServiceError(
          'PROJECT_ALREADY_REGISTERED',
          'This folder is already registered in RepoLens.',
        );
      }

      transaction
        .insert(projects)
        .values({ ...validated, rootPathKey })
        .run();
      return validated;
    });
  }

  async update(project: Project): Promise<Project> {
    const validated = projectSchema.parse(project);
    return this.database.transaction((transaction) => {
      if (
        !transaction
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.id, validated.id))
          .get()
      ) {
        throw new ServiceError('PROJECT_NOT_FOUND', 'That project is no longer registered.');
      }
      const rootPathKey = canonicalPathKey(validated.rootPath);
      if (
        transaction
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.rootPathKey, rootPathKey))
          .all()
          .some((row) => row.id !== validated.id)
      ) {
        throw new ServiceError(
          'PROJECT_ALREADY_REGISTERED',
          'Another project is already registered at this location.',
        );
      }

      transaction
        .update(projects)
        .set({ ...validated, rootPathKey })
        .where(eq(projects.id, validated.id))
        .run();
      return validated;
    });
  }

  async delete(id: string): Promise<void> {
    this.database.transaction((transaction) => {
      const existing = transaction
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, id))
        .get();
      if (existing === undefined) {
        throw new ServiceError('PROJECT_NOT_FOUND', 'That project is no longer registered.');
      }
      transaction.delete(projects).where(eq(projects.id, id)).run();
    });
  }

  async getActiveProjectId(): Promise<string | null> {
    const row = this.database
      .select({ activeProjectId: appSettings.activeProjectId })
      .from(appSettings)
      .where(eq(appSettings.id, 1))
      .get();
    if (row === undefined) {
      throw new Error('The RepoLens app-settings row is missing.');
    }
    return row.activeProjectId;
  }

  async setActiveProjectId(id: string | null): Promise<void> {
    this.database.transaction((transaction) => {
      if (
        id !== null &&
        !transaction.select({ id: projects.id }).from(projects).where(eq(projects.id, id)).get()
      ) {
        throw new ServiceError('PROJECT_NOT_FOUND', 'That project is no longer registered.');
      }
      transaction
        .update(appSettings)
        .set({ activeProjectId: id })
        .where(eq(appSettings.id, 1))
        .run();
    });
  }
}

function toProject(row: typeof projects.$inferSelect): Project {
  return projectSchema.parse({
    id: row.id,
    name: row.name,
    rootPath: row.rootPath,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.lastOpenedAt === null ? {} : { lastOpenedAt: row.lastOpenedAt }),
    status: row.status,
    repositoryType: row.repositoryType,
    repositoryIndicators: row.repositoryIndicators,
  });
}
