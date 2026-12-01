import type { GraphEdge, GraphNode, GraphNodeType } from '@repolens/shared';
import { describe, expect, it } from 'vitest';
import {
  countVisibleArchitectureEdges,
  deriveArchitectureOverview,
} from './graph-architecture.service';
import { prepareGraphLayout } from './graph-layout.service';
import { createCytoscapeElements } from './graph-visualization.component';

const projectId = 'a1b2c3d4-e5f6-47a8-9012-abcdef123456';

interface FixtureSymbol {
  readonly filePath: string;
  readonly name: string;
  readonly type: Extract<
    GraphNodeType,
    'component' | 'service' | 'class' | 'function' | 'interface'
  >;
}

interface FixtureImport {
  readonly sourcePath: string;
  readonly targetPath: string;
}

function projectGraph(
  filePaths: readonly string[],
  symbols: readonly FixtureSymbol[] = [],
  imports: readonly FixtureImport[] = [],
): { readonly nodes: GraphNode[]; readonly edges: GraphEdge[] } {
  const nodes: GraphNode[] = [
    { id: `project:${projectId}`, projectId, type: 'project', name: 'fixture-project' },
  ];
  const edges: GraphEdge[] = [];
  const folderPaths = new Set<string>();
  for (const filePath of filePaths) {
    const segments = filePath.split('/');
    for (let index = 1; index < segments.length; index += 1) {
      folderPaths.add(segments.slice(0, index).join('/'));
    }
  }
  for (const folderPath of [...folderPaths].sort((left, right) => {
    const depth = left.split('/').length - right.split('/').length;
    return depth || left.localeCompare(right, 'en-US');
  })) {
    const parentPath = folderPath.includes('/')
      ? folderPath.slice(0, folderPath.lastIndexOf('/'))
      : '';
    const id = `folder:${folderPath}`;
    nodes.push({
      id,
      projectId,
      type: 'folder',
      name: folderPath.split('/').at(-1) ?? folderPath,
      relativePath: folderPath,
    });
    edges.push({
      id: `contains:${parentPath || 'project'}->${folderPath}`,
      projectId,
      type: 'contains',
      sourceId: parentPath.length === 0 ? `project:${projectId}` : `folder:${parentPath}`,
      targetId: id,
    });
  }
  for (const filePath of [...filePaths].sort((left, right) => left.localeCompare(right, 'en-US'))) {
    const parentPath = filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/')) : '';
    const id = `file:${filePath}`;
    nodes.push({
      id,
      projectId,
      type: 'file',
      name: filePath.split('/').at(-1) ?? filePath,
      relativePath: filePath,
    });
    edges.push({
      id: `contains:${parentPath || 'project'}->${filePath}`,
      projectId,
      type: 'contains',
      sourceId: parentPath.length === 0 ? `project:${projectId}` : `folder:${parentPath}`,
      targetId: id,
    });
  }
  for (const [index, symbol] of symbols.entries()) {
    const symbolId = `${symbol.filePath}#${symbol.type}:${symbol.name}`;
    const location = {
      filePath: symbol.filePath,
      startLine: index + 1,
      startColumn: 1,
      endLine: index + 1,
      endColumn: 20,
    };
    const id = `symbol:${symbolId}`;
    nodes.push({
      id,
      projectId,
      type: symbol.type,
      name: symbol.name,
      filePath: symbol.filePath,
      symbolId,
      symbolKind:
        symbol.type === 'component' || symbol.type === 'service' || symbol.type === 'class'
          ? 'class'
          : symbol.type,
      location,
    });
    edges.push({
      id: `contains:${symbol.filePath}->${symbolId}`,
      projectId,
      type: 'contains',
      sourceId: `file:${symbol.filePath}`,
      targetId: id,
      evidenceId: symbolId,
      sourceLocation: location,
    });
  }
  for (const [index, relation] of imports.entries()) {
    const sourceLocation = {
      filePath: relation.sourcePath,
      startLine: index + 1,
      startColumn: 1,
      endLine: index + 1,
      endColumn: 8,
    };
    edges.push({
      id: `imports:${index}:${relation.sourcePath}->${relation.targetPath}`,
      projectId,
      type: 'imports',
      sourceId: `file:${relation.sourcePath}`,
      targetId: `file:${relation.targetPath}`,
      evidenceId: `${relation.sourcePath}#import:${index}`,
      sourceLocation,
      dependencyKind: 'local',
      specifier: `./${relation.targetPath.split('/').at(-1)}`,
    });
  }
  return { nodes, edges };
}

function getOverview(graph: {
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
}) {
  const plan = prepareGraphLayout(graph.nodes, graph.edges, 'architecture', {
    requireCompleteHierarchy: true,
  });
  return deriveArchitectureOverview(
    graph.nodes,
    graph.edges,
    plan.parentByNodeId,
    plan.rootByNodeId,
  );
}

describe('analysis-backed architecture modules', () => {
  it('derives Angular-style feature modules and cross-module links from real project paths', () => {
    const graph = projectGraph(
      [
        'src/app/core/auth.service.ts',
        'src/app/features/orders/orders.component.ts',
        'src/app/shared/order.model.ts',
        'src/main.ts',
      ],
      [
        {
          filePath: 'src/app/features/orders/orders.component.ts',
          name: 'OrdersComponent',
          type: 'component',
        },
        {
          filePath: 'src/app/core/auth.service.ts',
          name: 'AuthService',
          type: 'service',
        },
        {
          filePath: 'src/app/shared/order.model.ts',
          name: 'Order',
          type: 'interface',
        },
      ],
      [
        {
          sourcePath: 'src/app/features/orders/orders.component.ts',
          targetPath: 'src/app/core/auth.service.ts',
        },
        {
          sourcePath: 'src/app/features/orders/orders.component.ts',
          targetPath: 'src/app/shared/order.model.ts',
        },
      ],
    );
    const overview = getOverview(graph);
    const clusterPaths = overview.clusters.map((cluster) => cluster.path);

    expect(clusterPaths).toContain('src/app/features/orders');
    expect(clusterPaths).toContain('src/app/core');
    expect(clusterPaths).toContain('src/app/shared');
    expect(overview.clusterIdByNodeId.size).toBe(graph.nodes.length - 1);
    expect(overview.clusters.reduce((total, cluster) => total + cluster.totalCount, 0)).toBe(
      graph.nodes.length - 1,
    );
    expect(
      overview.links.map(({ count, countsByType }) => ({ count, imports: countsByType.imports })),
    ).toEqual([
      { count: 1, imports: 1 },
      { count: 1, imports: 1 },
    ]);
    expect(graph.nodes).toHaveLength(new Set(graph.nodes.map((node) => node.id)).size);
  });

  it('groups Node/Express route, controller, service, and model directories without inventing layers', () => {
    const graph = projectGraph(
      [
        'src/app.ts',
        'src/routes/users.routes.ts',
        'src/controllers/users.controller.ts',
        'src/services/users.service.ts',
        'src/models/user.model.ts',
      ],
      [
        {
          filePath: 'src/controllers/users.controller.ts',
          name: 'UsersController',
          type: 'class',
        },
        {
          filePath: 'src/services/users.service.ts',
          name: 'UsersService',
          type: 'service',
        },
      ],
      [
        {
          sourcePath: 'src/routes/users.routes.ts',
          targetPath: 'src/controllers/users.controller.ts',
        },
        {
          sourcePath: 'src/controllers/users.controller.ts',
          targetPath: 'src/services/users.service.ts',
        },
        {
          sourcePath: 'src/services/users.service.ts',
          targetPath: 'src/models/user.model.ts',
        },
      ],
    );
    const overview = getOverview(graph);
    const paths = new Set(overview.clusters.map((cluster) => cluster.path));

    expect(paths).toEqual(
      new Set(['src', 'src/controllers', 'src/models', 'src/routes', 'src/services']),
    );
    expect(overview.links).toHaveLength(3);
    expect(overview.links.every((link) => link.count === 1)).toBe(true);
    expect(overview.clusters.some((cluster) => cluster.label === 'Controller layer')).toBe(false);
    expect(overview.clusters.some((cluster) => cluster.label === 'Service layer')).toBe(false);
  });

  it('recognizes MEAN-style client, server, and shared roots with analyzer-emitted dependencies', () => {
    const graph = projectGraph(
      [
        'client/src/app/features/users/users.component.ts',
        'server/src/routes/users.ts',
        'server/src/models/user.ts',
        'shared/contracts/user.ts',
      ],
      [
        {
          filePath: 'client/src/app/features/users/users.component.ts',
          name: 'UsersComponent',
          type: 'component',
        },
      ],
      [
        {
          sourcePath: 'client/src/app/features/users/users.component.ts',
          targetPath: 'shared/contracts/user.ts',
        },
        { sourcePath: 'server/src/routes/users.ts', targetPath: 'server/src/models/user.ts' },
      ],
    );
    const overview = getOverview(graph);
    const paths = overview.clusters.map((cluster) => cluster.path);

    expect(paths).toContain('client');
    expect(paths).toContain('server');
    expect(paths).toContain('shared');
    expect(overview.links).toHaveLength(1);
    expect(overview.links[0]).toMatchObject({ count: 1, countsByType: { imports: 1 } });
    expect(overview.clusters.reduce((total, cluster) => total + cluster.totalCount, 0)).toBe(
      graph.nodes.length - 1,
    );
  });

  it('retains and lays out an 8,000-file, 100-module graph with real relationship summaries', () => {
    const moduleCount = 100;
    const filesPerModule = 80;
    const filePaths = Array.from({ length: moduleCount }, (_, moduleIndex) =>
      Array.from({ length: filesPerModule }, (_, fileIndex) => {
        const moduleName = `module-${String(moduleIndex).padStart(3, '0')}`;
        return `src/modules/${moduleName}/file-${String(fileIndex).padStart(3, '0')}.ts`;
      }),
    ).flat();
    const imports: FixtureImport[] = [];
    for (let moduleIndex = 0; moduleIndex < moduleCount; moduleIndex += 1) {
      const start = moduleIndex * filesPerModule;
      for (let fileIndex = 0; fileIndex < filesPerModule - 1; fileIndex += 1) {
        imports.push({
          sourcePath: filePaths[start + fileIndex]!,
          targetPath: filePaths[start + fileIndex + 1]!,
        });
      }
      imports.push({
        sourcePath: filePaths[start + filesPerModule - 1]!,
        targetPath: filePaths[((moduleIndex + 1) % moduleCount) * filesPerModule]!,
      });
    }
    const graph = projectGraph(filePaths, [], imports);
    const startedAt = performance.now();
    const plan = prepareGraphLayout(graph.nodes, graph.edges, 'architecture', {
      requireCompleteHierarchy: true,
    });
    const overview = deriveArchitectureOverview(
      graph.nodes,
      graph.edges,
      plan.parentByNodeId,
      plan.rootByNodeId,
    );
    const elapsedMs = performance.now() - startedAt;

    expect(graph.nodes).toHaveLength(8_103);
    expect(graph.edges).toHaveLength(16_102);
    expect(plan.strategy).toBe('preset');
    expect(plan.fallbackReason).toContain('2,500 nodes');
    expect(plan.positions.size).toBe(graph.nodes.length);
    expect(
      [...plan.positions.values()].every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y)),
    ).toBe(true);
    expect(overview.clusters).toHaveLength(moduleCount + 1);
    expect(overview.links).toHaveLength(moduleCount);
    expect(overview.links.reduce((total, link) => total + link.count, 0)).toBe(moduleCount);
    expect(
      overview.clusters.find((cluster) => cluster.path === 'src/modules/module-000')
        ?.relationshipCount,
    ).toBe(filesPerModule - 1);
    expect(elapsedMs).toBeLessThan(30_000);
  });

  it('keeps repeated basenames distinct with path-based labels and leaves full relative paths inspectable', () => {
    const graph = projectGraph(['src/api/index.ts', 'src/admin/index.ts']);
    const plan = prepareGraphLayout(graph.nodes, graph.edges, 'clustered', {
      requireCompleteHierarchy: true,
    });
    const bundle = createCytoscapeElements(graph.nodes, graph.edges, plan);
    const labels = graph.nodes
      .filter((node) => node.type === 'file')
      .map((node) => {
        const element = bundle.elements.find((entry) => entry.data.graphId === node.id);
        return { path: node.relativePath, label: element?.data.shortLabel };
      });

    expect(labels).toEqual([
      { path: 'src/admin/index.ts', label: 'admin/index.ts' },
      { path: 'src/api/index.ts', label: 'api/index.ts' },
    ]);
    expect(
      graph.nodes.filter((node) => node.type === 'file').map((node) => node.relativePath),
    ).toEqual(['src/admin/index.ts', 'src/api/index.ts']);
    expect(graph.nodes).toHaveLength(6);
    expect(graph.edges).toHaveLength(5);
    expect(plan.positions.size).toBe(graph.nodes.length);
  });

  it('counts collapsed cross-module relationships once and respects view filters', () => {
    const graph = projectGraph(
      ['src/features/a.ts', 'src/services/b.ts'],
      [],
      [{ sourcePath: 'src/features/a.ts', targetPath: 'src/services/b.ts' }],
    );
    const overview = getOverview(graph);
    const sourceCluster = overview.clusters.find((cluster) => cluster.path === 'src/features');
    const targetCluster = overview.clusters.find((cluster) => cluster.path === 'src/services');
    if (sourceCluster === undefined || targetCluster === undefined) {
      throw new Error('The test graph should derive both source and target modules.');
    }
    const collapsedNodeIds = new Set([
      `project:${projectId}`,
      sourceCluster.rootNodeId,
      targetCluster.rootNodeId,
    ]);
    const visibleClusterIds = new Set([sourceCluster.rootNodeId, targetCluster.rootNodeId]);
    const sharedOptions = {
      edges: graph.edges,
      nodeById: new Map(graph.nodes.map((node) => [node.id, node])),
      visibleNodeTypes: new Set(['project', 'folder', 'file'] as const),
      visibleNodeIds: collapsedNodeIds,
      visibleClusterIds,
      clusterIdByNodeId: overview.clusterIdByNodeId,
      collapsedClusterIds: new Set([sourceCluster.rootNodeId]),
      visibleEdgeTypes: new Set(['imports'] as const),
    };

    expect(countVisibleArchitectureEdges(sharedOptions)).toBe(1);
    expect(
      countVisibleArchitectureEdges({
        ...sharedOptions,
        visibleClusterIds: new Set([sourceCluster.rootNodeId]),
      }),
    ).toBe(0);
    expect(
      countVisibleArchitectureEdges({
        ...sharedOptions,
        visibleEdgeTypes: new Set(['contains'] as const),
      }),
    ).toBe(0);
    expect(
      countVisibleArchitectureEdges({
        ...sharedOptions,
        visibleNodeTypes: new Set(['project', 'folder'] as const),
      }),
    ).toBe(0);
    expect(countVisibleArchitectureEdges({ ...sharedOptions, neighborhoodOnly: true })).toBe(0);
    expect(
      countVisibleArchitectureEdges({
        ...sharedOptions,
        visibleNodeIds: new Set(graph.nodes.map((node) => node.id)),
        collapsedClusterIds: new Set(),
      }),
    ).toBe(1);
  });

  it('derives cluster summaries without modifying the validated master records', () => {
    const graph = projectGraph(
      ['src/features/a.ts', 'src/services/b.ts'],
      [],
      [{ sourcePath: 'src/features/a.ts', targetPath: 'src/services/b.ts' }],
    );
    const before = JSON.stringify(graph);
    const overview = getOverview(graph);

    expect(JSON.stringify(graph)).toBe(before);
    expect(overview.clusters.flatMap((cluster) => cluster.nodeIds).sort()).toEqual(
      graph.nodes
        .filter((node) => node.type !== 'project')
        .map((node) => node.id)
        .sort(),
    );
    expect(overview.links).toHaveLength(1);
    expect(overview.links[0]?.sourceClusterId).not.toBe(overview.links[0]?.targetClusterId);
    expect(
      graph.nodes.some(
        (node) => node.type === 'project' && node.id === overview.clusters[0]?.rootNodeId,
      ),
    ).toBe(false);
  });
});
