import { describe, expect, it } from 'vitest';
import { calculateGraphLayout } from './graph-layout.worker-core';
import type {
  GraphLayoutWorkerEdge,
  GraphLayoutWorkerNode,
  GraphLayoutWorkerPosition,
  GraphLayoutWorkerRequest,
} from './graph-layout.worker.types';

const request: GraphLayoutWorkerRequest = {
  requestId: 7,
  layout: 'fcose',
  nodes: [
    { id: 'folder-a', type: 'folder', width: 128, height: 58 },
    { id: 'file-a', type: 'file', width: 176, height: 50 },
    { id: 'symbol-a', type: 'service', width: 190, height: 54 },
    { id: 'folder-b', type: 'folder', width: 128, height: 58 },
    { id: 'file-b', type: 'file', width: 164, height: 50 },
    { id: 'symbol-b', type: 'function', width: 182, height: 54 },
  ],
  edges: [
    { id: 'contains-folder-a-file-a', source: 'folder-a', target: 'file-a', type: 'contains' },
    { id: 'contains-file-a-symbol-a', source: 'file-a', target: 'symbol-a', type: 'contains' },
    { id: 'contains-folder-b-file-b', source: 'folder-b', target: 'file-b', type: 'contains' },
    { id: 'contains-file-b-symbol-b', source: 'file-b', target: 'symbol-b', type: 'contains' },
  ],
};

function bounds(
  ids: readonly string[],
  positions: ReadonlyMap<string, GraphLayoutWorkerPosition>,
): {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
} {
  const nodeById = new Map(request.nodes.map((node) => [node.id, node]));
  const points = ids.map((id) => {
    const position = positions.get(id);
    const node = nodeById.get(id);
    if (position === undefined || node === undefined) {
      throw new Error(`Missing layout test position for ${id}.`);
    }
    return { position, node };
  });
  return {
    left: Math.min(...points.map(({ position, node }) => position.x - node.width / 2)),
    right: Math.max(...points.map(({ position, node }) => position.x + node.width / 2)),
    top: Math.min(...points.map(({ position, node }) => position.y - node.height / 2)),
    bottom: Math.max(...points.map(({ position, node }) => position.y + node.height / 2)),
  };
}

function largeArchitectureRequest(nodeCount: number): GraphLayoutWorkerRequest {
  const folderCount = 50;
  const fileCount = nodeCount - folderCount - 1 - 949;
  const symbolCount = 949;
  const nodes: GraphLayoutWorkerNode[] = [
    { id: 'project', type: 'project', width: 160, height: 72 },
  ];
  const edges: GraphLayoutWorkerEdge[] = [];

  for (let index = 0; index < folderCount; index += 1) {
    const id = `folder-${index}`;
    nodes.push({ id, type: 'folder', width: 140, height: 62 });
    edges.push({
      id: `contains-project-${id}`,
      source: 'project',
      target: id,
      type: 'contains',
    });
  }
  for (let index = 0; index < fileCount; index += 1) {
    const id = `file-${index}`;
    nodes.push({ id, type: 'file', width: 170, height: 56 });
    edges.push({
      id: `contains-folder-${index}`,
      source: `folder-${index % folderCount}`,
      target: id,
      type: 'contains',
    });
    if (index + 13 < fileCount && index % 5 === 0) {
      edges.push({
        id: `imports-${index}`,
        source: id,
        target: `file-${index + 13}`,
        type: 'imports',
      });
    }
  }
  for (let index = 0; index < symbolCount; index += 1) {
    const id = `symbol-${index}`;
    nodes.push({ id, type: index % 2 === 0 ? 'service' : 'function', width: 180, height: 58 });
    edges.push({
      id: `contains-file-symbol-${index}`,
      source: `file-${index % fileCount}`,
      target: id,
      type: 'contains',
    });
  }
  return { requestId: 8, layout: 'fcose', nodes, edges };
}

describe('background fCoSE graph layout', () => {
  it('lays out every node and packs disconnected real relationship clusters apart', () => {
    const response = calculateGraphLayout(request);
    if ('error' in response) {
      throw new Error(response.error);
    }
    const positions = new Map(response.positions.map((position) => [position.id, position]));

    expect(response.requestId).toBe(request.requestId);
    expect(response.positions).toHaveLength(request.nodes.length);
    expect([...positions.keys()].sort()).toEqual(request.nodes.map((node) => node.id).sort());
    expect(
      response.positions.every(
        (position) => Number.isFinite(position.x) && Number.isFinite(position.y),
      ),
    ).toBe(true);

    const clusterA = bounds(['folder-a', 'file-a', 'symbol-a'], positions);
    const clusterB = bounds(['folder-b', 'file-b', 'symbol-b'], positions);
    const separated =
      clusterA.right < clusterB.left ||
      clusterB.right < clusterA.left ||
      clusterA.bottom < clusterB.top ||
      clusterB.bottom < clusterA.top;
    expect(separated).toBe(true);
  });

  it('lays out a connected two-thousand-node project without dropping nodes', () => {
    const largeRequest = largeArchitectureRequest(2_000);
    const response = calculateGraphLayout(largeRequest);

    if ('error' in response) {
      throw new Error(response.error);
    }
    expect(response.positions).toHaveLength(2_000);
    expect(new Set(response.positions.map((position) => position.id)).size).toBe(2_000);
    expect(
      response.positions.every(
        (position) => Number.isFinite(position.x) && Number.isFinite(position.y),
      ),
    ).toBe(true);
  });

  it('rejects a force-layout request with an edge endpoint outside its visible graph', () => {
    expect(() =>
      calculateGraphLayout({
        ...request,
        edges: [
          { id: 'invalid-edge', source: 'folder-a', target: 'missing-node', type: 'imports' },
        ],
      }),
    ).toThrow(/invalid endpoint/);
  });
});
