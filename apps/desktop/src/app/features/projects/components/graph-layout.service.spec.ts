import type { GraphEdge, GraphNode } from '@repolens/shared';
import { describe, expect, it } from 'vitest';
import { layoutStrategy, prepareGraphLayout } from './graph-layout.service';

const projectId = 'a1b2c3d4-e5f6-47a8-9012-abcdef123456';

const graphNodes: GraphNode[] = [
  { id: `project:${projectId}`, projectId, type: 'project', name: 'fixture' },
  {
    id: 'folder:src',
    projectId,
    type: 'folder',
    name: 'src',
    relativePath: 'src',
  },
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
    location: {
      filePath: 'src/app.ts',
      startLine: 1,
      startColumn: 1,
      endLine: 1,
      endColumn: 12,
    },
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
];

describe('architecture grouping and layout preparation', () => {
  it('groups only by actual containment and analyzed source locations without adding graph records', () => {
    const plan = prepareGraphLayout(graphNodes, graphEdges, 'architecture');

    expect(plan.strategy).toBe('preset');
    expect([...plan.positions.keys()].sort()).toEqual(graphNodes.map((node) => node.id).sort());
    expect(plan.parentByNodeId.get('folder:src')).toBe(`project:${projectId}`);
    expect(plan.parentByNodeId.get('file:src/app.ts')).toBe('folder:src');
    expect(plan.parentByNodeId.get('symbol:src/app.ts#service:AppService')).toBe('file:src/app.ts');
    expect(plan.rootByNodeId.get('symbol:src/app.ts#service:AppService')).toBe('folder:src');
    expect(plan.groupedCountByNodeId.get('folder:src')).toBe(3);
    expect(graphEdges).toHaveLength(2);
  });

  it('uses distinct layout strategies and a deterministic fallback for very large graphs', () => {
    expect(layoutStrategy('hierarchical', 10)).toBe('breadthfirst');
    expect(layoutStrategy('application-flow', 10)).toBe('breadthfirst');
    expect(layoutStrategy('radial', 10)).toBe('concentric');
    expect(layoutStrategy('force', 10)).toBe('cose');
    expect(layoutStrategy('dependencies', 3_000)).toBe('preset');
    expect(layoutStrategy('force', 8_001)).toBe('preset');
    expect(layoutStrategy('application-flow', 8_001)).toBe('preset');

    const largeNodes: GraphNode[] = Array.from({ length: 8_001 }, (_, index) => ({
      id: `file:src/${index}.ts`,
      projectId,
      type: 'file',
      name: `${index}.ts`,
      relativePath: `src/${index}.ts`,
    }));
    const largePlan = prepareGraphLayout(largeNodes, [], 'application-flow');
    expect(largePlan.strategy).toBe('preset');
    expect(largePlan.fallbackReason).toContain('8,000 nodes');
    expect(largePlan.positions.size).toBe(largeNodes.length);
    expect([...largePlan.positions.keys()].sort()).toEqual(
      largeNodes.map((node) => node.id).sort(),
    );

    const plan = prepareGraphLayout(graphNodes, graphEdges, 'force');
    expect(plan.strategy).toBe('cose');
    expect(plan.fallbackReason).toBeNull();
  });

  it('assigns a stable grid position to every input graph node', () => {
    const plan = prepareGraphLayout(graphNodes, graphEdges, 'grid');
    expect(plan.strategy).toBe('preset');
    expect(plan.positions.size).toBe(graphNodes.length);
    expect(new Set([...plan.positions.values()].map(({ x, y }) => `${x},${y}`)).size).toBe(
      graphNodes.length,
    );
  });
});
