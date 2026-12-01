import { describe, expect, it } from 'vitest';
import {
  analysisIRSchema,
  analysisResultWithCoverageSchema,
  analysisWorkerResultSchema,
  type AnalysisIR,
} from './analysis-ir.schema.js';

const minimalIr: AnalysisIR = {
  schemaVersion: '1.0.0',
  analysisId: 'a1b2c3d4-e5f6-47a8-9012-abcdef123456',
  scanId: '92370c1b-8755-4057-ae23-0d885ad4d94b',
  projectId: '0f7646ae-7d22-4d27-92ba-3759b7f645c9',
  status: 'completed',
  startedAt: '2026-11-27T00:00:00.000Z',
  completedAt: '2026-11-27T00:00:01.000Z',
  durationMs: 1_000,
  sourceFiles: [
    {
      id: 'file:src/app.py',
      projectRelativePath: 'src/app.py',
      language: 'python',
      extension: '.py',
      fileType: 'source',
      parserName: 'tree-sitter-python',
      parserVersion: '0.25.0',
      analysisStatus: 'analyzed',
      analysisMode: 'syntax',
    },
  ],
  symbols: [
    {
      id: 'symbol:src/app.py#class:App',
      name: 'App',
      qualifiedName: 'App',
      kind: 'class',
      language: 'python',
      sourceFileId: 'file:src/app.py',
      startLine: 1,
      startColumn: 1,
      endLine: 2,
      endColumn: 1,
      exported: true,
      visibility: 'public',
      metadata: { nativeKind: 'class_definition' },
    },
  ],
  relationships: [
    {
      id: 'relationship:src/app.py:contains:App',
      sourceId: 'file:src/app.py',
      targetId: 'symbol:src/app.py#class:App',
      relationshipType: 'CONTAINS',
      language: 'python',
      sourceLocation: {
        filePath: 'src/app.py',
        startLine: 1,
        startColumn: 1,
        endLine: 2,
        endColumn: 1,
      },
      evidence: ['tree-sitter-python:class_definition'],
      confidence: 1,
      resolutionStatus: 'resolved-local',
    },
  ],
  coverage: [
    {
      language: 'python',
      detectedFiles: 1,
      parsedFiles: 1,
      failedFiles: 0,
      unsupportedFiles: 0,
      skippedFiles: 0,
      symbols: 1,
      resolvedLocalImports: 0,
      resolvedExternalImports: 0,
      unresolvedImports: 0,
      dynamicImports: 0,
      extractedRelationships: 1,
      capabilities: [
        {
          capability: 'syntaxParsing',
          status: 'supported',
          evidenceLevel: 'syntax',
        },
        {
          capability: 'functionCallDiscovery',
          status: 'unsupported',
          evidenceLevel: 'none',
          note: 'The adapter does not resolve call targets.',
        },
      ],
    },
  ],
  diagnostics: [],
};

const legacyResult = {
  analysisId: minimalIr.analysisId,
  scanId: minimalIr.scanId,
  projectId: minimalIr.projectId,
  status: 'completed' as const,
  startedAt: minimalIr.startedAt,
  completedAt: minimalIr.completedAt,
  durationMs: minimalIr.durationMs,
  filesSelected: 1,
  filesAnalyzed: 1,
  filesSkipped: 0,
  analyzedFiles: ['src/app.py'],
  symbols: [],
  imports: [],
  exports: [],
  dependencies: [],
  diagnostics: [],
};

describe('versioned common analysis IR schema', () => {
  it('validates language-neutral records with bounded language-specific metadata', () => {
    expect(analysisIRSchema.parse(minimalIr)).toEqual(minimalIr);
  });

  it('rejects non-normalized source paths and IDs that do not derive from their source paths', () => {
    expect(() =>
      analysisIRSchema.parse({
        ...minimalIr,
        sourceFiles: [
          {
            ...minimalIr.sourceFiles[0],
            id: 'file:../outside.py',
            projectRelativePath: '../outside.py',
          },
        ],
      }),
    ).toThrow();
  });

  it('rejects unresolved relationships that claim a missing target is local and resolved', () => {
    expect(() =>
      analysisIRSchema.parse({
        ...minimalIr,
        relationships: [
          {
            ...minimalIr.relationships[0],
            targetId: undefined,
            resolutionStatus: 'resolved-local',
          },
        ],
      }),
    ).toThrow();
  });

  it('rejects symbols that refer to files of a different language', () => {
    expect(() =>
      analysisIRSchema.parse({
        ...minimalIr,
        symbols: [{ ...minimalIr.symbols[0], language: 'java' }],
      }),
    ).toThrow();
  });

  it('does not allow unknown top-level fields or unbounded metadata values', () => {
    expect(() => analysisIRSchema.parse({ ...minimalIr, guessedUniversalSupport: true })).toThrow();
    expect(() =>
      analysisIRSchema.parse({
        ...minimalIr,
        symbols: [
          {
            ...minimalIr.symbols[0],
            metadata: { unserializable: new Date() },
          },
        ],
      }),
    ).toThrow();
  });

  it('validates the worker envelope and keeps the renderer-facing coverage boundary explicit', () => {
    const workerResult = { ...legacyResult, analysisIR: minimalIr };
    expect(analysisWorkerResultSchema.parse(workerResult)).toEqual(workerResult);
    expect(() =>
      analysisWorkerResultSchema.parse({
        ...workerResult,
        analysisIR: { ...minimalIr, projectId: 'a8f3ae28-318c-45ec-a2e5-3e8e3cb91be4' },
      }),
    ).toThrow();

    const rendererResult = {
      ...legacyResult,
      languageCoverage: minimalIr.coverage,
      languageDiagnostics: minimalIr.diagnostics,
    };
    expect(analysisResultWithCoverageSchema.parse(rendererResult)).toEqual(rendererResult);
    expect(() => analysisResultWithCoverageSchema.parse(legacyResult)).toThrow();
  });
});
