import { describe, expect, it } from 'vitest';
import { IPC_CHANNELS, isAllowedIpcChannel } from '../security/ipc-channels.js';
import { validateIpcPayload } from './validation.js';

describe('IPC validation', () => {
  it('allows only declared channels and their expected no-payload shape', () => {
    expect(isAllowedIpcChannel(IPC_CHANNELS.appGetVersion)).toBe(true);
    expect(validateIpcPayload(IPC_CHANNELS.appGetVersion, undefined)).toEqual({
      ok: true,
      data: undefined,
    });
  });

  it('accepts only UUID project and scan identifiers for static analysis', () => {
    expect(
      validateIpcPayload(IPC_CHANNELS.analysisStart, {
        projectId: 'a1b2c3d4-e5f6-47a8-9012-abcdef123456',
        scanId: '92370c1b-8755-4057-ae23-0d885ad4d94b',
      }),
    ).toMatchObject({ ok: true });
    expect(
      validateIpcPayload(IPC_CHANNELS.analysisStart, {
        projectId: 'a1b2c3d4-e5f6-47a8-9012-abcdef123456',
        scanId: '../outside',
      }),
    ).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(
      validateIpcPayload(IPC_CHANNELS.analysisCancel, {
        analysisId: '7d707ca0-312b-4a6f-8950-8df3441d973a',
        rootPath: '/tmp',
      }),
    ).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('accepts only a normalized in-project source path for source navigation', () => {
    expect(
      validateIpcPayload(IPC_CHANNELS.projectsRevealSourceFile, {
        projectId: 'a1b2c3d4-e5f6-47a8-9012-abcdef123456',
        relativePath: 'src/app.component.ts',
      }),
    ).toMatchObject({ ok: true });
    for (const relativePath of [
      '../outside.ts',
      '/outside.ts',
      'C:/outside.ts',
      'src\\\\outside.ts',
      'src//outside.ts',
      'src/./outside.ts',
      'src/\\u0001outside.ts',
    ]) {
      expect(
        validateIpcPayload(IPC_CHANNELS.projectsRevealSourceFile, {
          projectId: 'a1b2c3d4-e5f6-47a8-9012-abcdef123456',
          relativePath,
        }),
      ).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
  });

  it('validates bounded complete-graph snapshot pages without accepting oversized pages', () => {
    expect(
      validateIpcPayload(IPC_CHANNELS.graphsSnapshotPage, {
        projectId: 'a1b2c3d4-e5f6-47a8-9012-abcdef123456',
        query: { nodesOffset: 0, edgesOffset: 0 },
      }),
    ).toMatchObject({
      ok: true,
      data: {
        query: {
          nodesOffset: 0,
          edgesOffset: 0,
          nodesLimit: 2_000,
          edgesLimit: 5_000,
        },
      },
    });
    expect(
      validateIpcPayload(IPC_CHANNELS.graphsSnapshotPage, {
        projectId: 'a1b2c3d4-e5f6-47a8-9012-abcdef123456',
        query: { nodesOffset: 0, edgesOffset: 0, nodesLimit: 5_001 },
      }),
    ).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('rejects unexpected payloads and unapproved channel names', () => {
    expect(validateIpcPayload(IPC_CHANNELS.projectsList, { path: '/tmp' })).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    });
    expect(isAllowedIpcChannel('node:fs')).toBe(false);
    expect(validateIpcPayload('node:fs', undefined)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    });
  });
});
