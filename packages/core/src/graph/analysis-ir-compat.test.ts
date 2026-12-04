import { analysisIRSchema, analysisResultSchema } from '@repolens/shared';
import type { AnalysisIR } from '@repolens/shared';
import { describe, expect, it } from 'vitest';
import { buildProjectGraph } from './graph-engine.js';
import { projectAnalysisIRToGraphInput } from './analysis-ir-compat.js';

const analysisIR: AnalysisIR = analysisIRSchema.parse({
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
      id: 'file:src/a.py',
      projectRelativePath: 'src/a.py',
      language: 'python',
      extension: '.py',
      fileType: 'source',
      parserName: 'tree-sitter-python',
      parserVersion: '0.3.1',
      analysisStatus: 'analyzed',
      analysisMode: 'syntax',
    },
    {
      id: 'file:src/b.py',
      projectRelativePath: 'src/b.py',
      language: 'python',
      extension: '.py',
      fileType: 'source',
      parserName: 'tree-sitter-python',
      parserVersion: '0.3.1',
      analysisStatus: 'analyzed',
      analysisMode: 'syntax',
    },
  ],
  symbols: [
    {
      id: 'symbol:src/a.py#class:A',
      name: 'A',
      kind: 'class',
      language: 'python',
      sourceFileId: 'file:src/a.py',
      startLine: 1,
      startColumn: 1,
      endLine: 2,
      endColumn: 1,
      exported: null,
      visibility: 'unknown',
    },
    {
      id: 'symbol:src/b.py#class:B',
      name: 'B',
      kind: 'class',
      language: 'python',
      sourceFileId: 'file:src/b.py',
      startLine: 1,
      startColumn: 1,
      endLine: 2,
      endColumn: 1,
      exported: true,
      visibility: 'public',
    },
  ],
  relationships: [
    {
      id: 'relationship:contains:A',
      sourceId: 'file:src/a.py',
      targetId: 'symbol:src/a.py#class:A',
      relationshipType: 'CONTAINS',
      language: 'python',
      sourceLocation: {
        filePath: 'src/a.py',
        startLine: 1,
        startColumn: 1,
        endLine: 2,
        endColumn: 1,
      },
      evidence: ['tree-sitter-python:declaration'],
      confidence: 1,
      resolutionStatus: 'resolved-local',
    },
    {
      id: 'relationship:import:a-b',
      sourceId: 'file:src/a.py',
      targetId: 'file:src/b.py',
      relationshipType: 'IMPORTS',
      language: 'python',
      sourceLocation: {
        filePath: 'src/a.py',
        startLine: 1,
        startColumn: 1,
        endLine: 1,
        endColumn: 18,
      },
      evidence: ['tree-sitter-python:from-import', 'specifier=./b'],
      confidence: 1,
      resolutionStatus: 'resolved-local',
      metadata: { specifier: './b', importKind: 'from-import' },
    },
    {
      id: 'relationship:export:B',
      sourceId: 'file:src/b.py',
      targetId: 'symbol:src/b.py#class:B',
      relationshipType: 'EXPORTS',
      language: 'python',
      sourceLocation: {
        filePath: 'src/b.py',
        startLine: 1,
        startColumn: 1,
        endLine: 2,
        endColumn: 1,
      },
      evidence: ['tree-sitter-python:export'],
      confidence: 1,
      resolutionStatus: 'resolved-local',
      metadata: { name: 'B', kind: 'named' },
    },
    {
      id: 'relationship:implements:A-B',
      sourceId: 'symbol:src/a.py#class:A',
      targetId: 'symbol:src/b.py#class:B',
      relationshipType: 'IMPLEMENTS',
      language: 'python',
      sourceLocation: {
        filePath: 'src/a.py',
        startLine: 1,
        startColumn: 1,
        endLine: 2,
        endColumn: 1,
      },
      evidence: ['syntax:explicit-implementation'],
      confidence: 1,
      resolutionStatus: 'resolved-local',
    },
  ],
  coverage: [
    {
      language: 'python',
      detectedFiles: 2,
      parsedFiles: 2,
      failedFiles: 0,
      unsupportedFiles: 0,
      skippedFiles: 0,
      symbols: 2,
      resolvedLocalImports: 1,
      resolvedExternalImports: 0,
      unresolvedImports: 0,
      dynamicImports: 0,
      extractedRelationships: 4,
      capabilities: [],
    },
  ],
  diagnostics: [],
});

describe('Analysis IR graph compatibility boundary', () => {
  it('projects evidenced file, symbol, import, and export records to the existing graph schema', async () => {
    const projection = projectAnalysisIRToGraphInput(analysisIR);

    expect(projection.analysis.status).toBe('partial');
    expect(projection.analysis.analyzedFiles).toEqual(['src/a.py', 'src/b.py']);
    expect(projection.analysis.symbols).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'symbol:src/a.py#class:A', exported: false }),
        expect.objectContaining({ id: 'symbol:src/b.py#class:B', exported: true }),
      ]),
    );
    expect(projection.analysis.dependencies).toEqual([
      expect.objectContaining({
        fromPath: 'src/a.py',
        resolvedPath: 'src/b.py',
        specifier: './b',
        kind: 'local',
      }),
    ]);
    expect(projection.analysis.exports).toEqual([
      expect.objectContaining({
        filePath: 'src/b.py',
        name: 'B',
        symbolIds: ['symbol:src/b.py#class:B'],
      }),
    ]);
    expect(projection.omittedRelationshipTypes).toEqual(['IMPLEMENTS']);

    const graph = await buildProjectGraph(projection.analysis);
    expect(graph.getSummary().metrics.fileCount).toBe(2);
    expect(graph.getSummary().metrics.dependencyEdgeCount).toBe(1);
    expect(graph.getSummary().metrics.nodesByType).toContainEqual({ type: 'class', count: 2 });
    expect(
      graph.queryNeighborhood({ nodeId: 'file:src/a.py', direction: 'outgoing', depth: 1 }),
    ).toMatchObject({
      edges: expect.arrayContaining([
        expect.objectContaining({ type: 'imports', specifier: './b' }),
      ]),
    });
  });

  it('preserves the valid constructor kind without an Object prototype collision', async () => {
    const constructorSymbol = {
      id: 'symbol:src/a.py#constructor:A',
      name: 'A',
      kind: 'constructor',
      language: 'python',
      sourceFileId: 'file:src/a.py',
      startLine: 3,
      startColumn: 1,
      endLine: 3,
      endColumn: 10,
      exported: null,
      visibility: 'unknown',
    };
    const ir = analysisIRSchema.parse({
      ...analysisIR,
      symbols: [...analysisIR.symbols, constructorSymbol],
    });

    const projection = projectAnalysisIRToGraphInput(ir);
    expect(projection.analysis.symbols).toContainEqual(
      expect.objectContaining({ id: constructorSymbol.id, kind: 'constructor' }),
    );

    const graph = await buildProjectGraph(projection.analysis);
    expect(
      graph.toExport().nodes.find((node) => node.symbolId === constructorSymbol.id),
    ).toMatchObject({ type: 'function', symbolKind: 'constructor' });
  });

  it('preserves a unique TypeScript path-alias resolution from the validated legacy pass', async () => {
    const aliasImportId = 'legacy:alias-import';
    const aliasIR = analysisIRSchema.parse({
      ...analysisIR,
      relationships: [
        ...analysisIR.relationships.filter(
          (relationship) => relationship.relationshipType !== 'IMPORTS',
        ),
        {
          id: 'relationship:import:a-alias',
          sourceId: 'file:src/a.py',
          relationshipType: 'IMPORTS',
          language: 'python',
          sourceLocation: {
            filePath: 'src/a.py',
            startLine: 1,
            startColumn: 1,
            endLine: 1,
            endColumn: 18,
          },
          evidence: ['typescript-config:unique-path-alias'],
          confidence: 0.5,
          resolutionStatus: 'unresolved',
          metadata: { specifier: '@/b', importKind: 'from-import' },
        },
        {
          id: 'relationship:export:a-alias',
          sourceId: 'file:src/a.py',
          relationshipType: 'EXPORTS',
          language: 'python',
          sourceLocation: {
            filePath: 'src/a.py',
            startLine: 1,
            startColumn: 1,
            endLine: 1,
            endColumn: 18,
          },
          evidence: ['syntax:re-export'],
          confidence: 0.5,
          resolutionStatus: 'unresolved',
          metadata: { name: 'B', kind: 'star', sourceSpecifier: '@/b' },
        },
      ],
    });
    const legacyResolutionEvidence = analysisResultSchema.parse({
      analysisId: analysisIR.analysisId,
      scanId: analysisIR.scanId,
      projectId: analysisIR.projectId,
      status: 'completed',
      startedAt: analysisIR.startedAt,
      completedAt: analysisIR.completedAt,
      durationMs: analysisIR.durationMs,
      filesSelected: 2,
      filesAnalyzed: 2,
      filesSkipped: 0,
      analyzedFiles: ['src/a.py', 'src/b.py'],
      symbols: [],
      imports: [
        {
          id: aliasImportId,
          filePath: 'src/a.py',
          specifier: '@/b',
          kind: 'static',
          bindings: [],
          isTypeOnly: false,
          location: {
            filePath: 'src/a.py',
            startLine: 1,
            startColumn: 1,
            endLine: 1,
            endColumn: 18,
          },
        },
      ],
      exports: [],
      dependencies: [
        {
          id: 'legacy:alias-dependency',
          importId: aliasImportId,
          fromPath: 'src/a.py',
          specifier: '@/b',
          kind: 'alias',
          resolvedPath: 'src/b.py',
        },
      ],
      diagnostics: [],
    });
    const projection = projectAnalysisIRToGraphInput(aliasIR, { legacyResolutionEvidence });

    expect(projection.analysis.dependencies).toEqual([
      expect.objectContaining({ kind: 'alias', resolvedPath: 'src/b.py', specifier: '@/b' }),
    ]);
    expect(projection.analysis.exports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          dependencyId: 'relationship:import:a-alias',
          source: '@/b',
        }),
      ]),
    );
    const graph = await buildProjectGraph(projection.analysis);
    expect(graph.getSummary().metrics.dependencyEdgeCount).toBe(1);
    expect(
      graph.queryNeighborhood({ nodeId: 'file:src/a.py', direction: 'outgoing', depth: 1 })?.edges,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'imports', dependencyKind: 'alias' }),
      ]),
    );
  });

  it('does not claim an unresolved or dynamic import is a local edge', async () => {
    const unresolvedIR = analysisIRSchema.parse({
      ...analysisIR,
      status: 'partial',
      relationships: [
        ...analysisIR.relationships.filter(
          (relationship) => relationship.relationshipType !== 'IMPORTS',
        ),
        {
          id: 'relationship:import:dynamic',
          sourceId: 'file:src/a.py',
          relationshipType: 'IMPORTS',
          language: 'python',
          sourceLocation: {
            filePath: 'src/a.py',
            startLine: 1,
            startColumn: 1,
            endLine: 1,
            endColumn: 18,
          },
          evidence: ['syntax:dynamic-import'],
          confidence: 0.5,
          resolutionStatus: 'dynamic',
          metadata: { specifier: 'computed.module', importKind: 'import' },
        },
      ],
    });
    const projection = projectAnalysisIRToGraphInput(unresolvedIR);

    expect(projection.analysis.dependencies).toEqual([
      expect.objectContaining({
        kind: 'unresolved',
        specifier: 'computed.module',
        reason: expect.stringContaining('Dynamic import'),
      }),
    ]);
    const graph = await buildProjectGraph(projection.analysis);
    expect(graph.getSummary().metrics.dependencyEdgeCount).toBe(0);
    expect(graph.getSummary().metrics.unresolvedDependencyCount).toBe(1);
  });

  it('does not promote an explicitly unresolved export to a local re-export edge', async () => {
    const unresolvedExportIR = analysisIRSchema.parse({
      ...analysisIR,
      relationships: [
        ...analysisIR.relationships,
        {
          id: 'relationship:export:unresolved-reexport',
          sourceId: 'file:src/a.py',
          relationshipType: 'EXPORTS',
          language: 'python',
          sourceLocation: {
            filePath: 'src/a.py',
            startLine: 2,
            startColumn: 1,
            endLine: 2,
            endColumn: 10,
          },
          evidence: ['syntax:re-export'],
          confidence: 0.5,
          resolutionStatus: 'unresolved',
          metadata: { name: 'B', kind: 'star', sourceSpecifier: './b' },
        },
      ],
    });
    const projection = projectAnalysisIRToGraphInput(unresolvedExportIR);
    const unresolvedExport = projection.analysis.exports.find(
      (item) => item.id === 'relationship:export:unresolved-reexport',
    );

    expect(unresolvedExport).toMatchObject({ source: './b', symbolIds: [] });
    expect(unresolvedExport?.dependencyId).toBeUndefined();
    const graph = await buildProjectGraph(projection.analysis);
    expect(
      graph.queryNeighborhood({ nodeId: 'file:src/a.py', direction: 'outgoing', depth: 1 })?.edges,
    ).not.toEqual(expect.arrayContaining([expect.objectContaining({ type: 'exports' })]));
  });

  it('reports import/export IR records that lack the fields required by the graph schema', () => {
    const incompleteIR = analysisIRSchema.parse({
      ...analysisIR,
      relationships: [
        {
          id: 'relationship:import:without-specifier',
          sourceId: 'file:src/a.py',
          relationshipType: 'IMPORTS',
          language: 'python',
          sourceLocation: {
            filePath: 'src/a.py',
            startLine: 1,
            startColumn: 1,
            endLine: 1,
            endColumn: 18,
          },
          evidence: ['syntax:import'],
          confidence: 0.5,
          resolutionStatus: 'unresolved',
        },
        {
          id: 'relationship:export:without-name',
          sourceId: 'file:src/b.py',
          targetId: 'symbol:src/b.py#class:B',
          relationshipType: 'EXPORTS',
          language: 'python',
          sourceLocation: {
            filePath: 'src/b.py',
            startLine: 1,
            startColumn: 1,
            endLine: 2,
            endColumn: 1,
          },
          evidence: ['syntax:export'],
          confidence: 0.5,
          resolutionStatus: 'resolved-local',
        },
      ],
    });
    const projection = projectAnalysisIRToGraphInput(incompleteIR);

    expect(projection.analysis.status).toBe('partial');
    expect(projection.omittedImports).toBe(1);
    expect(projection.omittedExports).toBe(1);
    expect(projection.analysis.imports).toEqual([]);
    expect(projection.analysis.exports).toEqual([]);
  });
});
