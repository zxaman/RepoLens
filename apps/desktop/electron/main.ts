import { app, BrowserWindow, dialog, ipcMain, session, shell } from 'electron';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerIpcHandlers } from './ipc/register-ipc.js';
import { AnalysisManagementService } from './services/analysis-management.service.js';
import { GraphManagementService } from './services/graph-management.service.js';
import { InMemoryGraphProvider } from '@repolens/core';
import { AppSettingsService } from './services/app-settings.service.js';
import { ScanManagementService } from './services/scan-management.service.js';
import { ProjectManagementService } from './services/project-management.service.js';
import { safeErrorDetails } from './services/diagnostic-logging.js';
import { buildContentSecurityPolicy } from './security/content-security-policy.js';
import {
  assertTrustedIpcInvocation,
  isTrustedRendererUrl,
  type RendererTrustPolicy,
} from './security/sender-validation.js';
import { createAppInfo } from './services/app-info.service.js';
import { openRepoLensDatabase, type DatabaseConnection } from '@repolens/database';
import { migrateLegacyJsonPersistence } from './services/legacy-json-migration.js';
import { SqliteProjectRepository } from './services/sqlite-project-repository.js';
import { SqliteSettingsRepository } from './services/sqlite-settings-repository.js';
import { SqliteScanHistoryRepository } from './services/sqlite-scan-history-repository.js';

const electronDirectory = dirname(fileURLToPath(import.meta.url));
let activeWindow: BrowserWindow | null = null;
let databaseConnection: DatabaseConnection | null = null;

interface RendererTarget {
  readonly developmentUrl: URL | null;
  readonly filePath: string;
  readonly trustPolicy: RendererTrustPolicy;
}

function createRendererTarget(): RendererTarget {
  const filePath = join(electronDirectory, '../renderer/browser/index.html');
  const configuredUrl = app.isPackaged ? undefined : process.env['REPOLENS_RENDERER_URL'];
  const developmentUrl = configuredUrl ? new URL(configuredUrl) : null;

  if (developmentUrl !== null) {
    const isLoopbackHost =
      developmentUrl.hostname === 'localhost' || developmentUrl.hostname === '127.0.0.1';
    const isAllowed =
      developmentUrl.protocol === 'http:' &&
      developmentUrl.port === '4200' &&
      developmentUrl.pathname === '/' &&
      developmentUrl.username === '' &&
      developmentUrl.password === '' &&
      isLoopbackHost;

    if (!isAllowed) {
      throw new Error('REPOLENS_RENDERER_URL must be the local Angular origin on port 4200.');
    }
  }

  const trustPolicy: RendererTrustPolicy =
    developmentUrl === null
      ? { mode: 'file', filePath }
      : { mode: 'development', origin: developmentUrl.origin };

  return { developmentUrl, filePath, trustPolicy };
}

function installContentSecurityPolicy(development: boolean): void {
  const contentSecurityPolicy = buildContentSecurityPolicy(development);

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    if (details.resourceType !== 'mainFrame') {
      callback({});
      return;
    }

    const responseHeaders = { ...(details.responseHeaders ?? {}) };
    for (const headerName of Object.keys(responseHeaders)) {
      if (headerName.toLowerCase() === 'content-security-policy') {
        delete responseHeaders[headerName];
      }
    }
    responseHeaders['Content-Security-Policy'] = [contentSecurityPolicy];
    callback({ responseHeaders });
  });
}

async function createMainWindow(target: RendererTarget): Promise<void> {
  const mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    show: false,
    webPreferences: {
      preload: join(electronDirectory, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
    },
  });

  activeWindow = mainWindow;
  mainWindow.setMenuBarVisibility(false);
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, destination) => {
    if (!isTrustedRendererUrl(destination, target.trustPolicy)) {
      event.preventDefault();
    }
  });
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => {
    if (activeWindow === mainWindow) {
      activeWindow = null;
    }
  });

  if (target.developmentUrl === null) {
    await mainWindow.loadFile(target.filePath);
  } else {
    await mainWindow.loadURL(target.developmentUrl.href);
  }
}

async function pickProjectDirectory(): Promise<string | null> {
  const options = { properties: ['openDirectory'] as const };
  const result =
    activeWindow === null
      ? await dialog.showOpenDialog({ properties: [...options.properties] })
      : await dialog.showOpenDialog(activeWindow, { properties: [...options.properties] });
  return result.canceled ? null : (result.filePaths[0] ?? null);
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

void app
  .whenReady()
  .then(async () => {
    const rendererTarget = createRendererTarget();
    const appInfo = createAppInfo({
      name: app.getName(),
      version: app.getVersion(),
      platform: process.platform,
    });
    const userDataDirectory = app.getPath('userData');
    databaseConnection = openRepoLensDatabase(join(userDataDirectory, 'repolens.sqlite'));
    const migration = await migrateLegacyJsonPersistence(databaseConnection.db, {
      projectRegistryPath: join(userDataDirectory, 'project-registry.json'),
      settingsPath: join(userDataDirectory, 'settings.json'),
      scanHistoryPath: join(userDataDirectory, 'scan-history.json'),
    });
    if (migration.importedSources.length > 0) {
      console.info('RepoLens imported legacy local data into SQLite.', {
        projectCount: migration.importedProjects,
        scanSummaryCount: migration.importedScanSummaries,
      });
    }
    const projectRepository = new SqliteProjectRepository(databaseConnection.db);
    const settingsRepository = new SqliteSettingsRepository(databaseConnection.db);
    const settingsService = new AppSettingsService(settingsRepository, projectRepository);
    const projectService = new ProjectManagementService(
      projectRepository,
      settingsService,
      { pickDirectory: pickProjectDirectory },
      undefined,
      { revealInFileManager: (absoluteFilePath) => shell.showItemInFolder(absoluteFilePath) },
    );
    const scanHistoryRepository = new SqliteScanHistoryRepository(databaseConnection.db);
    const scanService = new ScanManagementService(projectService, scanHistoryRepository);
    const graphProvider = new InMemoryGraphProvider();
    const analysisService = new AnalysisManagementService(
      projectService,
      scanService,
      undefined,
      graphProvider,
    );
    const graphService = new GraphManagementService(
      projectService,
      graphProvider,
      scanService,
      analysisService,
    );

    app.on('before-quit', () => {
      graphProvider.dispose();
      databaseConnection?.close();
      databaseConnection = null;
    });
    installContentSecurityPolicy(rendererTarget.developmentUrl !== null);
    registerIpcHandlers(
      ipcMain,
      appInfo,
      (event) => {
        assertTrustedIpcInvocation(
          event.senderFrame?.url ?? null,
          event.sender.mainFrame?.url ?? null,
          rendererTarget.trustPolicy,
        );
      },
      projectService,
      settingsService,
      scanService,
      analysisService,
      graphService,
    );

    await createMainWindow(rendererTarget);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        void createMainWindow(rendererTarget).catch((error: unknown) => {
          console.error('Could not re-open the RepoLens window.', safeErrorDetails(error));
        });
      }
    });
  })
  .catch((error: unknown) => {
    databaseConnection?.close();
    databaseConnection = null;
    console.error('RepoLens desktop failed to initialize.', safeErrorDetails(error));
    app.exit(1);
  });
