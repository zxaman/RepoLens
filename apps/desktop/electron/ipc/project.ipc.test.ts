import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '../security/ipc-channels.js';
import type { AnalysisManagementService } from '../services/analysis-management.service.js';
import type { ProjectManagementService } from '../services/project-management.service.js';
import type { ScanManagementService } from '../services/scan-management.service.js';
import { registerProjectIpc } from './project.ipc.js';

type RegisteredHandler = Parameters<IpcMain['handle']>[1];

const projectId = 'a1b2c3d4-e5f6-47a8-9012-abcdef123456';

describe('project IPC source navigation', () => {
  it('validates the project-relative path behind the trusted-sender guard', async () => {
    const handlers = new Map<string, RegisteredHandler>();
    const ipcMain = {
      handle(channel: string, listener: RegisteredHandler) {
        handlers.set(channel, listener);
      },
    } as unknown as Pick<IpcMain, 'handle'>;
    const senderGuard = vi.fn();
    const projects = {
      revealSourceFile: vi.fn(async () => ({ revealed: true as const })),
    } as unknown as ProjectManagementService;
    registerProjectIpc(
      ipcMain,
      projects,
      {} as ScanManagementService,
      {} as AnalysisManagementService,
      senderGuard,
    );

    const handler = handlers.get(IPC_CHANNELS.projectsRevealSourceFile);
    const event = {} as IpcMainInvokeEvent;
    await expect(
      handler?.(event, { projectId, relativePath: 'src/app.component.ts' }),
    ).resolves.toEqual({ ok: true, data: { revealed: true } });
    expect(projects.revealSourceFile).toHaveBeenCalledWith(projectId, 'src/app.component.ts');

    await expect(
      handler?.(event, { projectId, relativePath: '../outside.ts' }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(projects.revealSourceFile).toHaveBeenCalledOnce();
    expect(senderGuard).toHaveBeenCalledTimes(2);
  });
});
