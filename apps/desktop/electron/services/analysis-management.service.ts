import { randomUUID } from 'node:crypto';
import { InMemoryGraphProvider } from '@repolens/core';
import {
  analysisIRSchema,
  analysisResultSchema,
  analysisResultWithCoverageSchema,
  analysisWorkerResultSchema,
} from '@repolens/shared';
import type {
  AnalysisIR,
  AnalysisProgress,
  AnalysisResult,
  AnalysisResultWithCoverage,
} from '@repolens/shared';
import type { ProjectManagementService } from './project-management.service.js';
import { safeErrorDetails } from './diagnostic-logging.js';
import { ServiceError } from './service-error.js';
import type { ScanManagementService } from './scan-management.service.js';
import {
  ElectronAnalysisWorkerSession,
  type AnalysisWorkerSession,
  type WorkerAnalysisInput,
} from './analysis-worker-session.js';

const MAX_IN_MEMORY_ANALYSES = 50;

interface ActiveAnalysis {
  readonly analysisId: string;
  readonly projectId: string;
  readonly scanId: string;
  readonly worker: AnalysisWorkerSession;
}

export type AnalysisWorkerFactory = () => AnalysisWorkerSession;
export type AnalysisProgressSink = (progress: AnalysisProgress) => void;

/** Coordinates worker analysis and retains only the latest validated result per project in memory. */
export class AnalysisManagementService {
  private activeAnalysis: ActiveAnalysis | null = null;
  private startingAnalysis = false;
  private startingProjectId: string | null = null;
  private readonly removingProjectIds = new Set<string>();
  private readonly latestResults = new Map<string, AnalysisResult>();
  private readonly latestIRs = new Map<string, AnalysisIR>();

  constructor(
    private readonly projects: ProjectManagementService,
    private readonly scans: ScanManagementService,
    private readonly createWorker: AnalysisWorkerFactory = () =>
      new ElectronAnalysisWorkerSession(),
    private readonly graphProvider: InMemoryGraphProvider = new InMemoryGraphProvider(),
  ) {}

  async start(
    projectId: string,
    scanId: string,
    progressSink: AnalysisProgressSink,
  ): Promise<AnalysisResultWithCoverage> {
    if (
      this.startingAnalysis ||
      this.activeAnalysis !== null ||
      this.removingProjectIds.has(projectId)
    ) {
      throw new ServiceError(
        'ANALYSIS_ALREADY_RUNNING',
        'A static-analysis or project operation is already running.',
      );
    }
    this.startingAnalysis = true;
    this.startingProjectId = projectId;

    let worker: AnalysisWorkerSession | null = null;
    const analysisId = randomUUID();
    try {
      const project = await this.projects.getById(projectId);
      if (project === null) {
        throw new ServiceError('PROJECT_NOT_FOUND', 'That project is no longer registered.');
      }
      if (project.status === 'unavailable') {
        throw new ServiceError(
          'PROJECT_UNAVAILABLE',
          'Restore the project folder before analyzing it.',
        );
      }

      const scan = this.scans.getCurrentResult(projectId, scanId);
      if (scan === null) {
        throw new ServiceError(
          'ANALYSIS_SCAN_UNAVAILABLE',
          'Run a new project scan before starting static analysis.',
        );
      }

      this.latestResults.delete(projectId);
      this.latestIRs.delete(projectId);
      this.graphProvider.disposeProject(projectId);

      try {
        worker = this.createWorker();
      } catch (error) {
        console.error(
          'RepoLens could not create the analysis worker.',
          safeErrorDetails(error, [project.rootPath]),
        );
        throw new ServiceError('INTERNAL_ERROR', 'RepoLens could not start the analysis worker.');
      }

      this.activeAnalysis = {
        analysisId,
        projectId,
        scanId,
        worker,
      };
      this.startingAnalysis = false;
      this.startingProjectId = null;
      try {
        progressSink({
          analysisId,
          scanId,
          projectId,
          phase: 'initializing',
          filesTotal: 0,
          filesProcessed: 0,
        });
      } catch {
        // A progress observer cannot prevent worker startup.
      }
      const input: WorkerAnalysisInput = {
        analysisId,
        projectId,
        scanId,
        rootPath: project.rootPath,
        scan,
      };
      try {
        const workerResult = analysisWorkerResultSchema.parse(
          await worker.run(input, progressSink),
        );
        const { analysisIR: untrustedIR, ...legacyResult } = workerResult;
        const result = analysisResultSchema.parse(legacyResult);
        const ir = analysisIRSchema.parse(untrustedIR);
        if (
          result.analysisId !== analysisId ||
          result.projectId !== projectId ||
          result.scanId !== scanId ||
          ir.analysisId !== analysisId ||
          ir.projectId !== projectId ||
          ir.scanId !== scanId
        ) {
          throw new Error('The analysis worker returned results for a different operation.');
        }
        const combinedResult = analysisResultSchema.parse({
          ...result,
          status: combineAnalysisStatuses(result.status, ir.status),
        });
        this.retainLatestResult(projectId, combinedResult);
        this.retainLatestIR(projectId, ir);
        return analysisResultWithCoverageSchema.parse({
          ...combinedResult,
          languageCoverage: ir.coverage,
          languageDiagnostics: ir.diagnostics,
        });
      } catch (error) {
        console.error(
          'RepoLens could not finalize static analysis.',
          safeErrorDetails(error, [project.rootPath]),
        );
        throw new ServiceError(
          'INTERNAL_ERROR',
          'RepoLens could not complete static analysis. Run a new scan and try again.',
        );
      }
    } finally {
      if (this.activeAnalysis?.analysisId === analysisId) {
        this.activeAnalysis = null;
      }
      this.startingAnalysis = false;
      this.startingProjectId = null;
      if (worker !== null) {
        await worker.terminate().catch(() => undefined);
      }
    }
  }

  getLatestResult(projectId: string): AnalysisResult | null {
    const result = this.latestResults.get(projectId);
    if (result === undefined) {
      return null;
    }
    const parsed = analysisResultSchema.safeParse(result);
    if (!parsed.success || parsed.data.projectId !== projectId) {
      this.latestResults.delete(projectId);
      this.latestIRs.delete(projectId);
      return null;
    }
    this.latestResults.delete(projectId);
    this.latestResults.set(projectId, parsed.data);
    return parsed.data;
  }

  private retainLatestResult(projectId: string, result: AnalysisResult): void {
    this.latestResults.delete(projectId);
    this.latestResults.set(projectId, result);
    while (this.latestResults.size > MAX_IN_MEMORY_ANALYSES) {
      const oldestProjectId = this.latestResults.keys().next().value;
      if (oldestProjectId === undefined) {
        break;
      }
      this.latestResults.delete(oldestProjectId);
      this.latestIRs.delete(oldestProjectId);
    }
  }

  private retainLatestIR(projectId: string, result: AnalysisIR): void {
    this.latestIRs.delete(projectId);
    this.latestIRs.set(projectId, result);
    while (this.latestIRs.size > MAX_IN_MEMORY_ANALYSES) {
      const oldestProjectId = this.latestIRs.keys().next().value;
      if (oldestProjectId === undefined) break;
      this.latestIRs.delete(oldestProjectId);
    }
  }

  getCurrentResult(projectId: string, scanId: string, analysisId: string): AnalysisResult | null {
    const result = this.getLatestResult(projectId);
    return result?.scanId === scanId && result.analysisId === analysisId ? result : null;
  }

  getCurrentIR(projectId: string, scanId: string, analysisId: string): AnalysisIR | null {
    const result = this.getCurrentResult(projectId, scanId, analysisId);
    if (result === null) return null;
    const ir = this.latestIRs.get(projectId);
    if (ir === undefined) return null;
    const parsed = analysisIRSchema.safeParse(ir);
    if (
      !parsed.success ||
      parsed.data.projectId !== projectId ||
      parsed.data.scanId !== scanId ||
      parsed.data.analysisId !== analysisId
    ) {
      this.latestIRs.delete(projectId);
      return null;
    }
    this.latestIRs.delete(projectId);
    this.latestIRs.set(projectId, parsed.data);
    return parsed.data;
  }

  async cancel(analysisId: string): Promise<{ readonly cancelled: true }> {
    const active = this.activeAnalysis;
    if (active === null || active.analysisId !== analysisId || active.worker.finished) {
      throw new ServiceError('ANALYSIS_NOT_RUNNING', 'That static analysis is no longer running.');
    }
    active.worker.cancel();
    return { cancelled: true };
  }

  async removeProject<T>(projectId: string, removeRegistration: () => Promise<T>): Promise<T> {
    if (
      this.startingProjectId === projectId ||
      this.activeAnalysis?.projectId === projectId ||
      this.removingProjectIds.has(projectId)
    ) {
      throw new ServiceError(
        'ANALYSIS_ALREADY_RUNNING',
        'Cancel static analysis before removing this project.',
      );
    }

    this.removingProjectIds.add(projectId);
    try {
      const result = await removeRegistration();
      this.latestResults.delete(projectId);
      this.latestIRs.delete(projectId);
      this.graphProvider.disposeProject(projectId);
      return result;
    } catch (error) {
      try {
        if ((await this.projects.getById(projectId)) === null) {
          this.latestResults.delete(projectId);
          this.latestIRs.delete(projectId);
          this.graphProvider.disposeProject(projectId);
        }
      } catch {
        // Preserve the graph when registration status cannot be established safely.
      }
      throw error;
    } finally {
      this.removingProjectIds.delete(projectId);
    }
  }
}

function combineAnalysisStatuses(
  legacyStatus: AnalysisResult['status'],
  irStatus: AnalysisIR['status'],
): AnalysisResult['status'] {
  if (legacyStatus === 'failed' || irStatus === 'failed') return 'failed';
  if (legacyStatus === 'cancelled' || irStatus === 'cancelled') return 'cancelled';
  if (legacyStatus === 'partial' || irStatus === 'partial') return 'partial';
  return 'completed';
}
