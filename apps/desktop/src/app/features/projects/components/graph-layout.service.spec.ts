import type { GraphEdge, GraphNode } from '@repolens/shared';
import { describe, expect, it } from 'vitest';
import { deriveArchitectureOverview } from './graph-architecture.service';
import { diagnoseGraphLayout, layoutStrategy, prepareGraphLayout } from './graph-layout.service';

const projectId = 'a1b2c3d4-e5f6-47a8-9012-abcdef123456';
const location = {
  filePath: 'src/app.ts',
  startLine: 1,
  startColumn: 1,
  endLine: 1,
  endColumn: 12,
} as const;

const graphNodes: GraphNode[] = [
  { id: `project:${projectId}`, projectId, type: 'project', name: 'fixture' },
  { id: 'folder:src', projectId, type: 'folder', name: 'src', relativePath: 'src' },
  {
    id: 'file:src/app.ts',
    projectId,
    type: 'file',
    name: 'app.ts',
    relativePath: 'src/app.ts',
  },
  {
    id: 'symbol:src/app.ts#service:AppService',
    projectId,
    type: 'service',
    name: 'AppService',
    filePath: 'src/app.ts',
    symbolId: 'src/app.ts#service:AppService',
    symbolKind: 'class',
    location,
  },
];

const graphEdges: GraphEdge[] = [
  {
    id: 'contains:project-folder',
    projectId,
    type: 'contains',
    sourceId: `project:${projectId}`,
    targetId: 'folder:src',
  },
  {
    id: 'contains:folder-file',
    projectId,
    type: 'contains',
    sourceId: 'folder:src',
    targetId: 'file:src/app.ts',
  },
  {
    id: 'contains:file-service',
    projectId,
    type: 'contains',
    sourceId: 'file:src/app.ts',
    targetId: 'symbol:src/app.ts#service:AppService',
    evidenceId: 'src/app.ts#service:AppService',
    sourceLocation: location,
  },
];

function symbolNode(id: string, name: string, filePath = 'src/app.ts'): GraphNode {
  return {
    id,
    projectId,
    type: 'class',
    name,
    filePath,
    symbolId: id.slice('symbol:'.length),
    symbolKind: 'class',
    location: { ...location, filePath },
  };
}

function contains(id: string, sourceId: string, targetId: string): GraphEdge {
  return { id, projectId, type: 'contains', sourceId, targetId };
}

function importEdge(id: string, sourceId: string, targetId: string): GraphEdge {
  return {
    id,
    projectId,
    type: 'imports',
    sourceId,
    targetId,
    evidenceId: `${id}:evidence`,
    sourceLocation: location,
    dependencyKind: 'local',
    specifier: './dependency',
  };
}

function nestedGraph(): { readonly nodes: GraphNode[]; readonly edges: GraphEdge[] } {
  const nodes: GraphNode[] = [
    graphNodes[0]!,
    graphNodes[1]!,
    {
      id: 'folder:src/features',
      projectId,
      type: 'folder',
      name: 'features',
      relativePath: 'src/features',
    },
    {
      id: 'folder:src/features/components',
      projectId,
      type: 'folder',
      name: 'components',
      relativePath: 'src/features/components',
    },
    {
      id: 'file:src/features/components/app.ts',
      projectId,
      type: 'file',
      name: 'app.ts',
      relativePath: 'src/features/components/app.ts',
    },
    symbolNode(
      'symbol:src/features/components/app.ts#component:App',
      'App',
      'src/features/components/app.ts',
    ),
    symbolNode(
      'symbol:src/features/components/app.ts#function:render',
      'render',
      'src/features/components/app.ts',
    ),
    {
      id: 'folder:src/services',
      projectId,
      type: 'folder',
      name: 'services',
      relativePath: 'src/services',
    },
    {
      id: 'file:src/services/api.ts',
      projectId,
      type: 'file',
      name: 'api.ts',
      relativePath: 'src/services/api.ts',
    },
    symbolNode(
      'symbol:src/services/api.ts#service:ApiService',
      'ApiService',
      'src/services/api.ts',
    ),
  ];
  const edges: GraphEdge[] = [
    contains('contains:p-src', `project:${projectId}`, 'folder:src'),
    contains('contains:src-features', 'folder:src', 'folder:src/features'),
    contains(
      'contains:features-components',
      'folder:src/features',
      'folder:src/features/components',
    ),
    contains(
      'contains:components-app',
      'folder:src/features/components',
      'file:src/features/components/app.ts',
    ),
    contains(
      'contains:app-component',
      'file:src/features/components/app.ts',
      'symbol:src/features/components/app.ts#component:App',
    ),
    contains(
      'contains:component-render',
      'symbol:src/features/components/app.ts#component:App',
      'symbol:src/features/components/app.ts#function:render',
    ),
    contains('contains:src-services', 'folder:src', 'folder:src/services'),
    contains('contains:services-api', 'folder:src/services', 'file:src/services/api.ts'),
    contains(
      'contains:api-service',
      'file:src/services/api.ts',
      'symbol:src/services/api.ts#service:ApiService',
    ),
    importEdge(
      'imports:app-api',
      'file:src/features/components/app.ts',
      'file:src/services/api.ts',
    ),
    importEdge(
      'imports:api-app',
      'file:src/services/api.ts',
      'file:src/features/components/app.ts',
    ),
  ];
  return { nodes, edges };
}

describe('architecture network grouping and layout preparation', () => {
  it('packs evidence-backed module groups without dropping or overlapping graph records', () => {
    const graph = nestedGraph();
    const plan = prepareGraphLayout(graph.nodes, graph.edges, 'clustered', {
      requireCompleteHierarchy: true,
    });
    const overview = deriveArchitectureOverview(
      graph.nodes,
      graph.edges,
      plan.parentByNodeId,
      plan.rootByNodeId,
    );
    const moduleBounds = overview.clusters.map((cluster) => {
      let minX = Number.POSITIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let maxX = Number.NEGATIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      for (const id of cluster.nodeIds) {
        const position = plan.positions.get(id);
        const bounds = plan.boundsByNodeId.get(id);
        expect(position).toBeDefined();
        if (position === undefined || bounds === undefined) {
          continue;
        }
        minX = Math.min(minX, position.x - bounds.width / 2);
        minY = Math.min(minY, position.y - bounds.height / 2);
        maxX = Math.max(maxX, position.x + bounds.width / 2);
        maxY = Math.max(maxY, position.y + bounds.height / 2);
      }
      return { cluster, minX, minY, maxX, maxY };
    });

    expect(plan.positions.size).toBe(graph.nodes.length);
    expect(overview.clusterIdByNodeId.size).toBe(graph.nodes.length - 1);
    expect(plan.strategy).toBe('preset');
    expect(plan.compoundAware).toBe(false);
    expect(moduleBounds.length).toBeGreaterThan(1);
    for (let leftIndex = 0; leftIndex < moduleBounds.length; leftIndex += 1) {
      for (let rightIndex = leftIndex + 1; rightIndex < moduleBounds.length; rightIndex += 1) {
        const left = moduleBounds[leftIndex]!;
        const right = moduleBounds[rightIndex]!;
        expect(
          left.maxX <= right.minX ||
            right.maxX <= left.minX ||
            left.maxY <= right.minY ||
            right.maxY <= left.minY,
        ).toBe(true);
      }
    }
  });
  it('uses validated containment paths for clusters without making Complete Architecture compound', () => {
    const plan = prepareGraphLayout(graphNodes, graphEdges, 'architecture');

    expect(plan.strategy).toBe('preset');
    expect([...plan.positions.keys()].sort()).toEqual(graphNodes.map((node) => node.id).sort());
    expect(plan.parentByNodeId.get('folder:src')).toBe(`project:${projectId}`);
    expect(plan.parentByNodeId.get('file:src/app.ts')).toBe('folder:src');
    expect(plan.parentByNodeId.get('symbol:src/app.ts#service:AppService')).toBe('file:src/app.ts');
    expect(plan.rootByNodeId.get('symbol:src/app.ts#service:AppService')).toBe('folder:src');
    expect(plan.groupedCountByNodeId.get('folder:src')).toBe(3);
    expect(plan.compoundAware).toBe(false);
    expect(new Set([...plan.positions.values()].map(({ x, y }) => `${x},${y}`)).size).toBe(
      graphNodes.length,
    );
    expect(graphEdges).toHaveLength(3);

    const withoutSymbolContainment = prepareGraphLayout(
      graphNodes,
      graphEdges.slice(0, 2),
      'architecture',
    );
    expect(
      withoutSymbolContainment.parentByNodeId.has('symbol:src/app.ts#service:AppService'),
    ).toBe(false);
    expect(withoutSymbolContainment.rootByNodeId.get('symbol:src/app.ts#service:AppService')).toBe(
      'symbol:src/app.ts#service:AppService',
    );
  });

  it('validates nested folder, file, and symbol parents and keeps compound bounds disjoint', () => {
    const graph = nestedGraph();
    const plan = prepareGraphLayout(graph.nodes, graph.edges, 'hierarchical', {
      requireCompleteHierarchy: true,
    });
    const diagnostics = diagnoseGraphLayout(graph.nodes, graph.edges, plan, {
      width: 1440,
      height: 900,
    });

    expect(plan.parentByNodeId.get('folder:src/features')).toBe('folder:src');
    expect(plan.parentByNodeId.get('folder:src/features/components')).toBe('folder:src/features');
    expect(plan.parentByNodeId.get('file:src/features/components/app.ts')).toBe(
      'folder:src/features/components',
    );
    expect(plan.parentByNodeId.get('symbol:src/features/components/app.ts#function:render')).toBe(
      'symbol:src/features/components/app.ts#component:App',
    );
    expect(plan.compoundAware).toBe(true);
    expect(diagnostics.invalidHierarchy).toBeNull();
    expect(diagnostics.invalidEdgeEndpoints).toEqual([]);
    expect(diagnostics.missingPositions).toEqual([]);
    expect(diagnostics.nonFinitePositions).toEqual([]);
    expect(diagnostics.compoundBoundsViolations).toEqual([]);
    expect(diagnostics.siblingOverlaps).toEqual([]);
    expect(diagnostics.viewportUtilization).toBeGreaterThan(0);
    expect(diagnostics.viewportUtilization).toBeLessThanOrEqual(1);
  });

  it('rejects multiple parents, self-parenting, cycles, and path-inconsistent containment', () => {
    const file = { ...graphNodes[2]!, relativePath: 'src/app.ts' };
    const parentA = symbolNode('symbol:src/app.ts#class:A', 'A');
    const parentB = symbolNode('symbol:src/app.ts#class:B', 'B');
    const child = symbolNode('symbol:src/app.ts#class:Child', 'Child');
    const samePathNodes = [graphNodes[0]!, graphNodes[1]!, file, parentA, parentB, child];
    const duplicateParents = [
      ...graphEdges.slice(0, 2),
      contains('contains:file-a', file.id, parentA.id),
      contains('contains:file-b', file.id, parentB.id),
      contains('contains:a-child', parentA.id, child.id),
      contains('contains:b-child', parentB.id, child.id),
    ];
    expect(() => prepareGraphLayout(samePathNodes, duplicateParents, 'architecture')).toThrow(
      /multiple containment parents/,
    );

    expect(() =>
      prepareGraphLayout(
        [graphNodes[0]!, graphNodes[1]!, file, parentA],
        [
          ...graphEdges.slice(0, 2),
          contains('contains:file-a', file.id, parentA.id),
          contains('contains:a-self', parentA.id, parentA.id),
        ],
        'architecture',
      ),
    ).toThrow(/cannot parent a node to itself/);

    const cycleA = symbolNode('symbol:src/app.ts#class:CycleA', 'CycleA');
    const cycleB = symbolNode('symbol:src/app.ts#class:CycleB', 'CycleB');
    expect(() =>
      prepareGraphLayout(
        [graphNodes[0]!, graphNodes[1]!, file, cycleA, cycleB],
        [
          ...graphEdges.slice(0, 2),
          contains('contains:cycle-a-b', cycleA.id, cycleB.id),
          contains('contains:cycle-b-a', cycleB.id, cycleA.id),
        ],
        'architecture',
      ),
    ).toThrow(/cycle/);

    const nestedFolder: GraphNode = {
      id: 'folder:src/nested',
      projectId,
      type: 'folder',
      name: 'nested',
      relativePath: 'src/nested',
    };
    expect(() =>
      prepareGraphLayout(
        [graphNodes[0]!, graphNodes[1]!, nestedFolder],
        [contains('contains:wrong-parent', graphNodes[0]!.id, nestedFolder.id)],
        'architecture',
      ),
    ).toThrow(/scanned path hierarchy/);
  });

  it('selects deterministic clustered architecture layouts and analyzer-backed network strategies', () => {
    expect(layoutStrategy('architecture', 10)).toBe('preset');
    expect(layoutStrategy('clustered', 10)).toBe('preset');
    expect(layoutStrategy('hierarchical', 10)).toBe('preset');
    expect(layoutStrategy('application-flow', 10)).toBe('breadthfirst');
    expect(layoutStrategy('radial', 10)).toBe('concentric');
    expect(layoutStrategy('force', 10)).toBe('fcose');
    expect(layoutStrategy('dependencies', 10)).toBe('preset');
    expect(layoutStrategy('dependencies', 3_000)).toBe('preset');
    expect(layoutStrategy('architecture', 2_500)).toBe('preset');
    expect(layoutStrategy('clustered', 2_500)).toBe('preset');
    expect(layoutStrategy('architecture', 2_501)).toBe('preset');
    expect(layoutStrategy('clustered', 2_501)).toBe('preset');
    expect(layoutStrategy('architecture', 8_001)).toBe('preset');
    expect(layoutStrategy('force', 2_500)).toBe('fcose');
    expect(layoutStrategy('force', 2_501)).toBe('preset');
    expect(layoutStrategy('force', 8_001)).toBe('preset');
    expect(layoutStrategy('application-flow', 8_001)).toBe('preset');

    const dependencyNodes: GraphNode[] = [
      {
        id: 'file:src/a.ts',
        projectId,
        type: 'file',
        name: 'a.ts',
        relativePath: 'src/a.ts',
      },
      {
        id: 'file:src/b.ts',
        projectId,
        type: 'file',
        name: 'b.ts',
        relativePath: 'src/b.ts',
      },
      {
        id: 'file:src/c.ts',
        projectId,
        type: 'file',
        name: 'c.ts',
        relativePath: 'src/c.ts',
      },
      {
        id: 'file:other/isolated.ts',
        projectId,
        type: 'file',
        name: 'isolated.ts',
        relativePath: 'other/isolated.ts',
      },
    ];
    const dependencyEdges = [
      importEdge('imports:a-b', 'file:src/a.ts', 'file:src/b.ts'),
      importEdge('imports:b-a', 'file:src/b.ts', 'file:src/a.ts'),
      importEdge('imports:b-c', 'file:src/b.ts', 'file:src/c.ts'),
    ];
    const dependencyPlan = prepareGraphLayout(dependencyNodes, dependencyEdges, 'dependencies');
    expect(dependencyPlan.strategy).toBe('preset');
    expect(dependencyPlan.positions.size).toBe(dependencyNodes.length);
    expect(
      new Set([...dependencyPlan.positions.values()].map(({ x, y }) => `${x},${y}`)).size,
    ).toBe(dependencyNodes.length);
    expect(dependencyEdges).toHaveLength(3);
    expect(dependencyPlan.parentByNodeId.size).toBe(0);
  });

  it('lays out thousands of actual dependency records without dropping cycles or disconnected files', () => {
    const fileCount = 400;
    const edgeCount = 10_000;
    const nodes: GraphNode[] = Array.from({ length: fileCount }, (_, index) => ({
      id: `file:src/module-${index}.ts`,
      projectId,
      type: 'file',
      name: `module-${index}.ts`,
      relativePath: `src/module-${index}.ts`,
    }));
    const edges: GraphEdge[] = Array.from({ length: edgeCount }, (_, index) => {
      const sourceIndex = index % fileCount;
      const targetIndex = (sourceIndex + 1 + (index % (fileCount - 1))) % fileCount;
      return importEdge(`imports:${index}`, nodes[sourceIndex]!.id, nodes[targetIndex]!.id);
    });
    const plan = prepareGraphLayout(nodes, edges, 'dependencies');

    expect(plan.strategy).toBe('preset');
    expect(plan.positions.size).toBe(fileCount);
    expect(new Set([...plan.positions.values()].map(({ x, y }) => `${x},${y}`)).size).toBe(
      fileCount,
    );
    expect(edges).toHaveLength(edgeCount);
    expect(
      edges.every((edge) => plan.positions.has(edge.sourceId) && plan.positions.has(edge.targetId)),
    ).toBe(true);
    expect(plan.fallbackReason).toBeNull();
  });

  it('uses deterministic fallbacks for very large graphs and places every node once in flat grids', () => {
    const largeNodes: GraphNode[] = Array.from({ length: 8_001 }, (_, index) => ({
      id: `file:src/${index}.ts`,
      projectId,
      type: 'file',
      name: `${index}.ts`,
      relativePath: `src/${index}.ts`,
    }));
    const largePlan = prepareGraphLayout(largeNodes, [], 'architecture');
    expect(largePlan.strategy).toBe('preset');
    expect(largePlan.fallbackReason).toContain('2,500 nodes');
    expect(largePlan.positions.size).toBe(largeNodes.length);
    expect([...largePlan.positions.keys()].sort()).toEqual(
      largeNodes.map((node) => node.id).sort(),
    );

    const gridPlan = prepareGraphLayout(graphNodes, graphEdges, 'grid');
    expect(gridPlan.strategy).toBe('preset');
    expect(gridPlan.positions.size).toBe(graphNodes.length);
    expect(new Set([...gridPlan.positions.values()].map(({ x, y }) => `${x},${y}`)).size).toBe(
      graphNodes.length,
    );
  });
});
