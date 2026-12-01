import { parentPort } from 'node:worker_threads';
import { isAbsolute } from 'node:path';
import {
  ANALYSIS_IR_SCHEMA_VERSION,
  analysisIRSchema,
  analysisResultSchema,
  analysisWorkerResultSchema,
  scanResultSchema,
} from '@repolens/shared';
import type { AnalysisIR, AnalysisProgress, AnalysisResult, ScanResult } from '@repolens/shared';
import { z } from 'zod';
import { analyzeScan, analyzeScanToIR } from '@repolens/core';
import { createDefaultLanguageAdapterRegistry, TypeScriptParser } from '@repolens/language-support';
import { NodeAnalysisFileSystem } from './node-analysis-file-system.js';
import { safeErrorDetails } from './diagnostic-logging.js';

interface StartMessage {
  readonly type: 'start';
  readonly analysisId: string;
  readonly projectId: string;
  readonly scanId: string;
  readonly rootPath: string;
  readonly scan: ScanResult;
}

interface CancelMessage {
  readonly type: 'cancel';
}

type WorkerRequest = StartMessage | CancelMessage;

type WorkerResponse =
  | { readonly type: 'progress'; readonly progress: AnalysisProgress }
  | { readonly type: 'result'; readonly result: unknown }
  | { readonly type: 'failure'; readonly message: string };

const startRequestSchema = z
  .object({
    type: z.literal('start'),
    analysisId: z.uuid(),
    projectId: z.uuid(),
    scanId: z.uuid(),
    rootPath: z.string().min(1).max(4096),
    scan: scanResultSchema,
  })
  .strict();

if (parentPort === null) {
  throw new Error('RepoLens analysis worker must be started as a worker thread.');
}

let controller: AbortController | null = null;
let started = false;

parentPort.on('message', (value: unknown) => {
  const message = parseWorkerRequest(value);
  if (message === null) {
    postMessage({ type: 'failure', message: 'The analysis worker received an invalid request.' });
    parentPort?.close();
    return;
  }
  if (message.type === 'cancel') {
    controller?.abort();
    return;
  }
  if (started) {
    postMessage({ type: 'failure', message: 'An analysis worker can process only one request.' });
    return;
  }

  started = true;
  controller = new AbortController();
  void runAnalysis(message, controller);
});

async function runAnalysis(message: StartMessage, abortController: AbortController): Promise<void> {
  let lastProgressAt = 0;
  let pendingProgress: AnalysisProgress | null = null;
  const reportProgress = (progress: AnalysisProgress): void => {
    const now = Date.now();
    if (now - lastProgressAt >= 75 || progress.phase === 'finalizing') {
      lastProgressAt = now;
      pendingProgress = null;
      postMessage({ type: 'progress', progress });
    } else {
      pendingProgress = progress;
    }
  };

  try {
    const allowedPaths = new Set(message.scan.files.map((file) => file.relativePath));
    const fileSystem = new NodeAnalysisFileSystem(message.rootPath, allowedPaths);
    let legacyFinalizingProgress: AnalysisProgress | null = null;
    const reportLegacyProgress = (progress: AnalysisProgress): void => {
      if (progress.phase === 'finalizing') {
        legacyFinalizingProgress = progress;
        return;
      }
      reportProgress(progress);
    };
    const legacyResult = analysisResultSchema.parse(
      await analyzeScan({
        analysisId: message.analysisId,
        scan: message.scan,
        fileSystem,
        parsers: [new TypeScriptParser()],
        signal: abortController.signal,
        onProgress: reportLegacyProgress,
      }),
    );

    reportProgress({
      analysisId: message.analysisId,
      projectId: message.projectId,
      scanId: message.scanId,
      phase: 'language-analysis',
      filesTotal: message.scan.sourceFiles,
      filesProcessed: 0,
    });
    let analysisIR: AnalysisIR;
    try {
      analysisIR = await analyzeScanToIR({
        analysisId: message.analysisId,
        scan: message.scan,
        fileSystem,
        adapters: createDefaultLanguageAdapterRegistry().list(),
        signal: abortController.signal,
        onProgress: (progress) =>
          reportProgress({
            analysisId: message.analysisId,
            projectId: message.projectId,
            scanId: message.scanId,
            phase: 'language-analysis',
            filesTotal: progress.filesTotal,
            filesProcessed: progress.filesProcessed,
            ...(progress.currentPath === undefined ? {} : { currentPath: progress.currentPath }),
          }),
      });
    } catch (error) {
      if (!abortController.signal.aborted) {
        console.error(
          'RepoLens could not produce the language-neutral analysis IR.',
          safeErrorDetails(error, [message.rootPath]),
        );
      }
      analysisIR = createFallbackIR(message, legacyResult, abortController.signal.aborted);
    }

    if (pendingProgress !== null) {
      postMessage({ type: 'progress', progress: pendingProgress });
      pendingProgress = null;
    }
    reportProgress(
      legacyFinalizingProgress ?? {
        analysisId: message.analysisId,
        projectId: message.projectId,
        scanId: message.scanId,
        phase: 'finalizing',
        filesTotal: legacyResult.filesSelected,
        filesProcessed: legacyResult.filesSelected,
      },
    );
    postMessage({
      type: 'result',
      result: analysisWorkerResultSchema.parse({ ...legacyResult, analysisIR }),
    });
  } catch (error) {
    console.error(
      'RepoLens static-analysis worker failed.',
      safeErrorDetails(error, [message.rootPath]),
    );
    postMessage({
      type: 'failure',
      message: 'The analysis worker stopped before it could return a validated result.',
    });
  } finally {
    parentPort?.close();
  }
}

function createFallbackIR(
  message: StartMessage,
  legacyResult: AnalysisResult,
  wasCancelled: boolean,
): AnalysisIR {
  const completedAt = new Date().toISOString();
  const status = wasCancelled
    ? 'cancelled'
    : legacyResult.status === 'failed'
      ? 'failed'
      : legacyResult.status === 'cancelled'
        ? 'cancelled'
        : 'partial';
  return analysisIRSchema.parse({
    schemaVersion: ANALYSIS_IR_SCHEMA_VERSION,
    analysisId: message.analysisId,
    scanId: message.scanId,
    projectId: message.projectId,
    status,
    startedAt: legacyResult.startedAt,
    completedAt,
    durationMs: Math.max(0, Date.parse(completedAt) - Date.parse(legacyResult.startedAt)),
    sourceFiles: [],
    symbols: [],
    relationships: [],
    coverage: [],
    diagnostics: [
      {
        code: wasCancelled ? 'ANALYSIS_CANCELLED' : 'IR_PIPELINE_FAILED',
        severity: wasCancelled ? 'info' : 'error',
        message: wasCancelled
          ? 'Language-neutral analysis was cancelled; its incomplete records were not returned.'
          : 'The language-neutral analysis could not complete. The existing TypeScript and JavaScript analysis result remains available.',
      },
    ],
  });
}

function parseWorkerRequest(value: unknown): WorkerRequest | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (record['type'] === 'cancel' && Object.keys(record).length === 1) {
    return { type: 'cancel' };
  }
  const parsed = startRequestSchema.safeParse(value);
  if (
    !parsed.success ||
    !isAbsolute(parsed.data.rootPath) ||
    parsed.data.scan.id !== parsed.data.scanId ||
    parsed.data.scan.projectId !== parsed.data.projectId
  ) {
    return null;
  }
  return parsed.data;
}

function postMessage(message: WorkerResponse): void {
  try {
    parentPort?.postMessage(message);
  } catch {
    // A closed window or worker must not interrupt local analysis cleanup.
  }
}
