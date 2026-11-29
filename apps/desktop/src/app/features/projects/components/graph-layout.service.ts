import type { GraphEdge, GraphNode, GraphNodeType } from '@repolens/shared';

export const GRAPH_LAYOUT_MODES = [
  'architecture',
  'hierarchical',
  'dependencies',
  'application-flow',
  'radial',
  'force',
  'grid',
] as const;

export type GraphLayoutMode = (typeof GRAPH_LAYOUT_MODES)[number];

export interface GraphPoint {
  readonly x: number;
  readonly y: number;
}

export interface GraphGrouping {
  /** Actual containment/source-file parentage used only for Cytoscape compound rendering. */
  readonly parentByNodeId: ReadonlyMap<string, string>;
  /** Count of actual master-graph records below each folder/file root. */
  readonly groupedCountByNodeId: ReadonlyMap<string, number>;
  /** Top-level actual folder/file used to place each element in an architecture cluster. */
  readonly rootByNodeId: ReadonlyMap<string, string>;
}

export interface GraphLayoutPlan extends GraphGrouping {
  readonly positions: ReadonlyMap<string, GraphPoint>;
  readonly strategy: 'preset' | 'breadthfirst' | 'concentric' | 'cose' | 'grid';
  readonly fallbackReason: string | null;
}

const FORCE_LAYOUT_NODE_LIMIT = 2_500;
const GRAPH_LAYOUT_NODE_GAP_X = 230;
const GRAPH_LAYOUT_NODE_GAP_Y = 150;

/**
 * Prepares a deterministic, evidence-grounded layout without changing the source graph.
 * Containment edges and source file paths define visual groups; no architecture nodes or edges
 * are invented. All input IDs remain the keys of the returned positions and parent maps.
 */
export function prepareGraphLayout(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  mode: GraphLayoutMode,
): GraphLayoutPlan {
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const parentByNodeId = new Map<string, string>();

  for (const edge of edges) {
    if (edge.type !== 'contains') {
      continue;
    }
    const parent = nodeById.get(edge.sourceId);
    const child = nodeById.get(edge.targetId);
    if (
      parent !== undefined &&
      child !== undefined &&
      (parent.type === 'project' || parent.type === 'folder') &&
      (child.type === 'folder' || child.type === 'file')
    ) {
      parentByNodeId.set(child.id, parent.id);
    }
  }

  const fileIdByPath = new Map<string, string>();
  for (const node of nodes) {
    if (node.type === 'file' && node.relativePath !== undefined) {
      fileIdByPath.set(node.relativePath, node.id);
    }
  }
  for (const node of nodes) {
    if (node.type === 'project' || node.type === 'folder' || node.type === 'file') {
      continue;
    }
    const fileId = node.filePath === undefined ? undefined : fileIdByPath.get(node.filePath);
    if (fileId !== undefined) {
      parentByNodeId.set(node.id, fileId);
    }
  }

  const project = nodes.find((node) => node.type === 'project');
  const rootByNodeId = new Map<string, string>();
  const depthByNodeId = new Map<string, number>();
  for (const node of nodes) {
    let currentId = node.id;
    let parentId = parentByNodeId.get(currentId);
    let depth = 0;
    const visited = new Set<string>([currentId]);
    while (parentId !== undefined && parentId !== project?.id && !visited.has(parentId)) {
      visited.add(parentId);
      currentId = parentId;
      parentId = parentByNodeId.get(currentId);
      depth += 1;
    }
    if (parentId === project?.id) {
      depth += 1;
    }
    depthByNodeId.set(node.id, depth);
    rootByNodeId.set(
      node.id,
      project !== undefined && node.id === project.id ? project.id : currentId,
    );
  }

  const groupedCountByNodeId = new Map<string, number>();
  for (const rootId of rootByNodeId.values()) {
    groupedCountByNodeId.set(rootId, (groupedCountByNodeId.get(rootId) ?? 0) + 1);
  }

  const grouping: GraphGrouping = { parentByNodeId, groupedCountByNodeId, rootByNodeId };
  const strategy = layoutStrategy(mode, nodes.length);
  const fallbackReason =
    nodes.length > 8_000
      ? `The graph has ${nodes.length.toLocaleString()} nodes. A deterministic evidence-based layout is used above 8,000 nodes to keep the renderer responsive.`
      : (mode === 'force' || mode === 'dependencies') && nodes.length > FORCE_LAYOUT_NODE_LIMIT
        ? `The graph has ${nodes.length.toLocaleString()} nodes. A deterministic grouped layout is used above ${FORCE_LAYOUT_NODE_LIMIT.toLocaleString()} nodes to keep the renderer responsive.`
        : null;
  const positions =
    strategy === 'preset'
      ? mode === 'grid'
        ? gridPositions(nodes)
        : architecturePositions(nodes, rootByNodeId, depthByNodeId, project?.id)
      : new Map<string, GraphPoint>();

  return { ...grouping, positions, strategy, fallbackReason };
}

export function layoutStrategy(
  mode: GraphLayoutMode,
  nodeCount: number,
): GraphLayoutPlan['strategy'] {
  if (
    nodeCount > 8_000 ||
    ((mode === 'force' || mode === 'dependencies') && nodeCount > FORCE_LAYOUT_NODE_LIMIT)
  ) {
    return 'preset';
  }
  switch (mode) {
    case 'architecture':
    case 'grid':
      return 'preset';
    case 'hierarchical':
    case 'application-flow':
      return 'breadthfirst';
    case 'radial':
      return 'concentric';
    case 'dependencies':
    case 'force':
      return 'cose';
  }
}

function architecturePositions(
  nodes: readonly GraphNode[],
  rootByNodeId: ReadonlyMap<string, string>,
  depthByNodeId: ReadonlyMap<string, number>,
  projectId: string | undefined,
): Map<string, GraphPoint> {
  const positions = new Map<string, GraphPoint>();
  if (nodes.length === 0) {
    return positions;
  }

  const groups = new Map<string, GraphNode[]>();
  for (const node of nodes) {
    if (node.id === projectId) {
      continue;
    }
    const rootId = rootByNodeId.get(node.id) ?? node.id;
    const group = groups.get(rootId) ?? [];
    group.push(node);
    groups.set(rootId, group);
  }
  const orderedGroups = [...groups.entries()].sort(([leftId, left], [rightId, right]) => {
    const leftRoot = left.find((node) => node.id === leftId) ?? left[0];
    const rightRoot = right.find((node) => node.id === rightId) ?? right[0];
    return compareText(nodePath(leftRoot), nodePath(rightRoot)) || compareText(leftId, rightId);
  });

  const preparedGroups = orderedGroups.map(([rootId, groupNodes]) => {
    const layers = new Map<number, GraphNode[]>();
    for (const node of groupNodes) {
      const depth = depthByNodeId.get(node.id) ?? 1;
      const layer = layers.get(depth) ?? [];
      layer.push(node);
      layers.set(depth, layer);
    }
    for (const layer of layers.values()) {
      layer.sort(compareNodes);
    }
    const maxColumns = Math.max(
      1,
      ...[...layers.values()].map((layer) => Math.ceil(Math.sqrt(layer.length))),
    );
    const maxRows = Math.max(
      1,
      ...[...layers.values()].map((layer) => Math.ceil(layer.length / maxColumns)),
    );
    return {
      rootId,
      layers: [...layers.entries()].sort(([left], [right]) => left - right),
      width: maxColumns * GRAPH_LAYOUT_NODE_GAP_X + 120,
      height: Math.max(1, layers.size) * maxRows * GRAPH_LAYOUT_NODE_GAP_Y + 180,
    };
  });

  const columnCount = Math.max(1, Math.ceil(Math.sqrt(preparedGroups.length)));
  const cellWidth = Math.max(620, ...preparedGroups.map((group) => group.width)) + 180;
  const cellHeight = Math.max(480, ...preparedGroups.map((group) => group.height)) + 180;
  const totalRows = Math.max(1, Math.ceil(preparedGroups.length / columnCount));
  if (projectId !== undefined) {
    positions.set(projectId, {
      x: ((columnCount - 1) * cellWidth) / 2,
      y: -240,
    });
  }

  preparedGroups.forEach((group, groupIndex) => {
    const column = groupIndex % columnCount;
    const row = Math.floor(groupIndex / columnCount);
    const groupCenterX = column * cellWidth;
    const groupTopY = row * cellHeight;
    const width = Math.max(1, group.width - 120);
    positions.set(group.rootId, {
      x: groupCenterX,
      y: groupTopY + 50,
    });
    group.layers.forEach(([, layer], layerIndex) => {
      const columns = Math.max(1, Math.ceil(Math.sqrt(layer.length)));
      layer.forEach((node, index) => {
        if (node.id === group.rootId) {
          return;
        }
        const localColumn = index % columns;
        const localRow = Math.floor(index / columns);
        positions.set(node.id, {
          x: groupCenterX - width / 2 + 110 + localColumn * GRAPH_LAYOUT_NODE_GAP_X,
          y: groupTopY + 150 + layerIndex * GRAPH_LAYOUT_NODE_GAP_Y + localRow * 32,
        });
      });
    });
  });

  if (preparedGroups.length === 0 && projectId === undefined) {
    positions.set(nodes[0]!.id, { x: 0, y: 0 });
  }
  void totalRows;
  return positions;
}

function gridPositions(nodes: readonly GraphNode[]): Map<string, GraphPoint> {
  const positions = new Map<string, GraphPoint>();
  const groups = new Map<GraphNodeType, GraphNode[]>();
  for (const node of nodes) {
    const group = groups.get(node.type) ?? [];
    group.push(node);
    groups.set(node.type, group);
  }

  let y = 0;
  for (const type of [...groups.keys()].sort(compareText)) {
    const group = groups.get(type) ?? [];
    group.sort(compareNodes);
    const columns = Math.max(1, Math.ceil(Math.sqrt(group.length)));
    group.forEach((node, index) => {
      positions.set(node.id, {
        x: (index % columns) * GRAPH_LAYOUT_NODE_GAP_X,
        y: y + Math.floor(index / columns) * GRAPH_LAYOUT_NODE_GAP_Y,
      });
    });
    y += Math.max(1, Math.ceil(group.length / columns)) * GRAPH_LAYOUT_NODE_GAP_Y + 180;
  }
  return positions;
}

function compareNodes(left: GraphNode, right: GraphNode): number {
  return (
    compareText(nodePath(left), nodePath(right)) ||
    compareText(left.type, right.type) ||
    compareText(left.name, right.name) ||
    compareText(left.id, right.id)
  );
}

function nodePath(node: GraphNode | undefined): string {
  return node?.relativePath ?? node?.filePath ?? node?.name ?? '';
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
