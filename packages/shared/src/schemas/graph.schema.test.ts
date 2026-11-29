import { describe, expect, it } from 'vitest';
import {
  graphBuildProgressSchema,
  graphExportSchema,
  graphGenerationReportSchema,
  graphNeighborhoodResultSchema,
  graphNodeQueryResultSchema,
  graphNodeQuerySchema,
  graphSnapshotPageSchema,
  graphSnapshotQuerySchema,
  graphNodeSchema,
  type GraphExport,
} from './graph.schema.js';

const projectId = 'a1b2c3d4-e5f6-47a8-9012-abcdef123456';
const analysisId = '7d707ca0-312b-4a6f-8950-8df3441d973a';
const scanId = '92370c1b-8755-4057-ae23-0d885ad4d94b';
const sourceLocation = {
  filePath: 'src/index.ts',
  startLine: 1,
  startColumn: 1,
  endLine: 1,
  endColumn: 8,
};

function makeExport(): GraphExport {
  return {
    schemaVersion: '1.0.0',
    projectId,
    analysisId,
    scanId,
    analysisStatus: 'completed',
    metrics: {
      nodeCount: 2,
      edgeCount: 0,
      nodesByType: [
        { type: 'project', count: 1 },
        { type: 'folder', count: 0 },
        { type: 'file', count: 1 },
        { type: 'component', count: 0 },
        { type: 'service', count: 0 },
        { type: 'class', count: 0 },
        { type: 'function', count: 0 },
        { type: 'interface', count: 0 },
        { type: 'api-route', count: 0 },
        { type: 'database-model', count: 0 },
      ],
      edgesByType: [
        { type: 'contains', count: 0 },
        { type: 'imports', count: 0 },
        { type: 'exports', count: 0 },
        { type: 'calls', count: 0 },
        { type: 'implements', count: 0 },
        { type: 'extends', count: 0 },
        { type: 'api-call', count: 0 },
        { type: 'uses-model', count: 0 },
      ],
      fileCount: 1,
      folderCount: 0,
      symbolCount: 0,
      analysisFilesAnalyzed: 1,
      dependencyEdgeCount: 0,
      uniqueDependencyPairCount: 0,
      externalDependencyCount: 0,
      unresolvedDependencyCount: 0,
      isolatedFileCount: 1,
      averageDependenciesPerFile: 0,
      maxDependenciesPerFile: 0,
      stronglyConnectedComponentCount: 1,
      cyclicComponentCount: 0,
      selfLoopCount: 0,
    },
    nodes: [
      { id: `project:${projectId}`, projectId, type: 'project', name: 'fixture' },
      {
        id: 'file:src/index.ts',
        projectId,
        type: 'file',
        name: 'index.ts',
        relativePath: 'src/index.ts',
      },
    ],
    edges: [],
    dependencies: [],
  };
}

function makeSelfDependencyExport(): GraphExport {
  const graph = makeExport();
  return {
    ...graph,
    metrics: {
      ...graph.metrics,
      edgeCount: 1,
      edgesByType: graph.metrics.edgesByType.map((entry) =>
        entry.type === 'imports' ? { ...entry, count: 1 } : entry,
      ),
      dependencyEdgeCount: 1,
      uniqueDependencyPairCount: 1,
      isolatedFileCount: 0,
      averageDependenciesPerFile: 1,
      maxDependenciesPerFile: 1,
      cyclicComponentCount: 1,
      selfLoopCount: 1,
    },
    edges: [
      {
        id: 'edge:import:dep-self',
        projectId,
        type: 'imports',
        sourceId: 'file:src/index.ts',
        targetId: 'file:src/index.ts',
        evidenceId: 'dep-self',
        sourceLocation,
        dependencyKind: 'local',
        specifier: './index',
        isTypeOnly: false,
      },
    ],
    dependencies: [
      {
        id: 'dependency:dep-self',
        fromNodeId: 'file:src/index.ts',
        toNodeId: 'file:src/index.ts',
        importId: 'src/index.ts#import:static:1:1',
        specifier: './index',
        kind: 'local',
        sourceLocation,
      },
    ],
  };
}

describe('graph shared schemas', () => {
  it('validates progress counters and terminal cancellation events', () => {
    const progress = {
      analysisId,
      scanId,
      projectId,
      phase: 'nodes' as const,
      processed: 4,
      total: 8,
      percentage: 50,
    };

    expect(graphBuildProgressSchema.parse(progress)).toEqual(progress);
    expect(graphBuildProgressSchema.safeParse({ ...progress, processed: 9 }).success).toBe(false);
    expect(
      graphBuildProgressSchema.safeParse({
        ...progress,
        phase: 'cancelled',
        processed: 0,
        total: 0,
        percentage: 0,
      }).success,
    ).toBe(true);
    expect(graphBuildProgressSchema.safeParse({ ...progress, percentage: 99 }).success).toBe(false);
  });

  it('validates graph-generation failures and consistent node/edge count summaries', () => {
    const failure = {
      projectId,
      analysisId: null,
      analysisStatus: null,
      status: 'failed',
      totalNodes: 0,
      totalEdges: 0,
      nodesByType: {},
      edgesByType: {},
      resolvedDependencies: 0,
      unresolvedDependencies: 0,
      externalDependencies: 0,
      cycleCount: 0,
      cyclesTruncated: false,
      warnings: [],
      failureCode: 'ANALYSIS_REQUIRED',
      errorMessage: 'Run static analysis first.',
    };
    expect(graphGenerationReportSchema.parse(failure)).toEqual(failure);
    expect(
      graphGenerationReportSchema.safeParse({ ...failure, nodesByType: { file: 1 } }).success,
    ).toBe(false);
    expect(
      graphGenerationReportSchema.safeParse({ ...failure, nodesByType: { unknown: 0 } }).success,
    ).toBe(false);
  });

  it('validates independent, complete-coverage snapshot pages for nodes and edges', () => {
    const graph = makeExport();
    const query = graphSnapshotQuerySchema.parse({
      nodesOffset: 0,
      edgesOffset: 0,
      nodesLimit: 1,
      edgesLimit: 2,
    });
    const firstPage = graphSnapshotPageSchema.parse({
      projectId,
      analysisId,
      scanId,
      analysisStatus: 'completed',
      metrics: graph.metrics,
      ...query,
      nodes: graph.nodes.slice(0, 1),
      edges: [],
    });
    const secondPage = graphSnapshotPageSchema.parse({
      projectId,
      analysisId,
      scanId,
      analysisStatus: 'completed',
      metrics: graph.metrics,
      ...query,
      nodesOffset: 1,
      nodes: graph.nodes.slice(1),
      edges: [],
    });

    expect(firstPage.nodes).toHaveLength(1);
    expect(secondPage.nodes).toHaveLength(1);
    expect(
      graphSnapshotPageSchema.safeParse({
        projectId,
        analysisId,
        scanId,
        analysisStatus: 'completed',
        metrics: graph.metrics,
        ...query,
        nodes: [],
        edges: [],
      }).success,
    ).toBe(false);
    expect(
      graphSnapshotQuerySchema.safeParse({
        nodesOffset: 0,
        edgesOffset: 0,
        nodesLimit: 5_001,
        edgesLimit: 2,
      }).success,
    ).toBe(false);
  });

  it('rejects path-derived and symbol-derived node identity mismatches', () => {
    const fileNode = makeExport().nodes[1]!;
    expect(fileNode).toBeDefined();
    expect(graphNodeSchema.safeParse({ ...fileNode, id: 'file:src/other.ts' }).success).toBe(false);
    expect(
      graphNodeSchema.safeParse({
        ...fileNode,
        id: 'file:C:/src/index.ts',
        relativePath: 'C:/src/index.ts',
      }).success,
    ).toBe(false);

    const symbolNode = {
      id: 'symbol:src/index.ts#function:main',
      projectId,
      type: 'function',
      name: 'main',
      filePath: 'src/index.ts',
      symbolId: 'src/index.ts#function:main',
      symbolKind: 'function',
      location: sourceLocation,
    };
    expect(graphNodeSchema.safeParse(symbolNode).success).toBe(true);
    expect(graphNodeSchema.safeParse({ ...symbolNode, id: 'symbol:other' }).success).toBe(false);
  });

  it('validates and trims bounded project-wide search terms', () => {
    expect(graphNodeQuerySchema.parse({ search: '  src/COMPONENT  ' })).toMatchObject({
      search: 'src/COMPONENT',
      limit: 100,
      offset: 0,
    });
    expect(graphNodeQuerySchema.safeParse({ search: '   ' }).success).toBe(false);
    expect(graphNodeQuerySchema.safeParse({ search: 'x'.repeat(257) }).success).toBe(false);
  });

  it('validates bounded graph pages and requires every returned edge endpoint on the page', () => {
    const nodes = makeExport().nodes;
    const edge = {
      id: 'edge:contains:project:file',
      projectId,
      type: 'contains' as const,
      sourceId: nodes[0]!.id,
      targetId: nodes[1]!.id,
    };
    const page = {
      nodes,
      edges: [edge],
      edgesTruncated: false,
      total: 2,
      offset: 0,
      limit: 100,
    };

    expect(graphNodeQueryResultSchema.parse(page)).toEqual(page);
    expect(
      graphNodeQueryResultSchema.safeParse({
        ...page,
        edges: [{ ...edge, targetId: 'file:src/missing.ts' }],
      }).success,
    ).toBe(false);
    expect(graphNodeQueryResultSchema.safeParse({ ...page, edgesTruncated: true }).success).toBe(
      false,
    );
    expect(
      graphNodeQueryResultSchema.safeParse({ ...page, nodes: [nodes[0], nodes[0]] }).success,
    ).toBe(false);
  });

  it('validates bounded neighborhoods and keeps anchors and edge endpoints in the returned view', () => {
    const [projectNode, fileNode] = makeExport().nodes;
    expect(projectNode).toBeDefined();
    expect(fileNode).toBeDefined();
    const edge = {
      id: 'edge:contains:project:file',
      projectId,
      type: 'contains' as const,
      sourceId: projectNode!.id,
      targetId: fileNode!.id,
    };
    const neighborhood = {
      anchorNodeId: projectNode!.id,
      depth: 2,
      limit: 2,
      nodes: [projectNode!, fileNode!],
      edges: [edge],
      nodesTruncated: false,
      edgesTruncated: false,
    };

    expect(graphNeighborhoodResultSchema.parse(neighborhood)).toEqual(neighborhood);
    expect(
      graphNeighborhoodResultSchema.safeParse({
        ...neighborhood,
        anchorNodeId: 'file:src/missing.ts',
      }).success,
    ).toBe(false);
    expect(
      graphNeighborhoodResultSchema.safeParse({
        ...neighborhood,
        limit: 3,
        nodesTruncated: true,
      }).success,
    ).toBe(false);
    expect(
      graphNeighborhoodResultSchema.safeParse({
        ...neighborhood,
        edges: [{ ...edge, targetId: 'file:src/missing.ts' }],
      }).success,
    ).toBe(false);
  });

  it('validates exported references and cross-checks relationship metrics', () => {
    const graph = makeExport();
    expect(graphExportSchema.parse(graph)).toEqual(graph);

    const resolvedGraph = makeSelfDependencyExport();
    expect(graphExportSchema.parse(resolvedGraph)).toEqual(resolvedGraph);

    const invalidDependencyGraph: GraphExport = {
      ...resolvedGraph,
      dependencies: resolvedGraph.dependencies.map((dependency) => ({
        ...dependency,
        toNodeId: 'file:src/missing.ts',
      })),
    };
    expect(graphExportSchema.safeParse(invalidDependencyGraph).success).toBe(false);

    const mismatchedEvidenceGraph: GraphExport = {
      ...resolvedGraph,
      edges: resolvedGraph.edges.map((edge) => ({ ...edge, evidenceId: 'another-dependency' })),
    };
    expect(graphExportSchema.safeParse(mismatchedEvidenceGraph).success).toBe(false);

    const inconsistentMetricsGraph: GraphExport = {
      ...resolvedGraph,
      metrics: { ...resolvedGraph.metrics, fileCount: 0 },
    };
    expect(graphExportSchema.safeParse(inconsistentMetricsGraph).success).toBe(false);
  });
});
