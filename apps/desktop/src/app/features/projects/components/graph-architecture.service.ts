import type { GraphEdge, GraphEdgeType, GraphNode, GraphNodeType } from '@repolens/shared';

export interface ArchitectureClusterTypeCount {
  readonly type: GraphNodeType;
  readonly count: number;
}

/** A cluster is rooted at an actual top-level module/folder or a real root file. */
export interface ArchitectureCluster {
  readonly rootNodeId: string;
  readonly label: string;
  readonly path: string;
  readonly nodeIds: readonly string[];
  readonly totalCount: number;
  readonly typeCounts: readonly ArchitectureClusterTypeCount[];
  readonly relationshipCount: number;
}

/** A visual summary of actual cross-cluster edges; it is never inserted into the master graph. */
export interface ArchitectureClusterLink {
  readonly sourceClusterId: string;
  readonly targetClusterId: string;
  readonly count: number;
  readonly countsByType: Readonly<Partial<Record<GraphEdgeType, number>>>;
}

export interface ArchitectureOverview {
  readonly clusters: readonly ArchitectureCluster[];
  readonly clusterIdByNodeId: ReadonlyMap<string, string>;
  readonly links: readonly ArchitectureClusterLink[];
}

export interface VisibleArchitectureEdgeCountOptions {
  readonly edges: readonly GraphEdge[];
  readonly nodeById: ReadonlyMap<string, Pick<GraphNode, 'type'>>;
  readonly visibleNodeTypes: ReadonlySet<GraphNodeType>;
  readonly visibleNodeIds: ReadonlySet<string>;
  readonly visibleClusterIds: ReadonlySet<string>;
  readonly clusterIdByNodeId: ReadonlyMap<string, string>;
  readonly collapsedClusterIds: ReadonlySet<string>;
  readonly visibleEdgeTypes: ReadonlySet<GraphEdgeType>;
  readonly dependencyNetwork?: boolean;
  readonly neighborhoodOnly?: boolean;
  readonly selectedNodeId?: string;
  readonly selectedEdgeId?: string;
}

/** Counts real edges, counting collapsed cross-module edges once as their aggregate link. */
export function countVisibleArchitectureEdges(
  options: VisibleArchitectureEdgeCountOptions,
): number {
  const {
    edges,
    nodeById,
    visibleNodeTypes,
    visibleNodeIds,
    visibleClusterIds,
    clusterIdByNodeId,
    collapsedClusterIds,
    visibleEdgeTypes,
    dependencyNetwork = false,
    neighborhoodOnly = false,
    selectedNodeId,
    selectedEdgeId,
  } = options;
  let count = 0;
  for (const edge of edges) {
    const source = nodeById.get(edge.sourceId);
    const target = nodeById.get(edge.targetId);
    if (
      source === undefined ||
      target === undefined ||
      !visibleNodeTypes.has(source.type) ||
      !visibleNodeTypes.has(target.type) ||
      !visibleEdgeTypes.has(edge.type) ||
      (dependencyNetwork && edge.type !== 'imports') ||
      (selectedNodeId !== undefined &&
        edge.sourceId !== selectedNodeId &&
        edge.targetId !== selectedNodeId) ||
      (selectedNodeId === undefined && selectedEdgeId !== undefined && edge.id !== selectedEdgeId)
    ) {
      continue;
    }
    const sourceClusterId = clusterIdByNodeId.get(edge.sourceId);
    const targetClusterId = clusterIdByNodeId.get(edge.targetId);
    const representedByClusterLink =
      !neighborhoodOnly &&
      edge.type !== 'contains' &&
      sourceClusterId !== undefined &&
      targetClusterId !== undefined &&
      sourceClusterId !== targetClusterId &&
      (collapsedClusterIds.has(sourceClusterId) || collapsedClusterIds.has(targetClusterId));
    if (representedByClusterLink) {
      if (visibleClusterIds.has(sourceClusterId) && visibleClusterIds.has(targetClusterId)) {
        count += 1;
      }
      continue;
    }
    if (visibleNodeIds.has(edge.sourceId) && visibleNodeIds.has(edge.targetId)) {
      count += 1;
    }
  }
  return count;
}

const TRANSPARENT_CONTAINERS = new Set([
  'src',
  'app',
  'apps',
  'packages',
  'package',
  'lib',
  'libs',
  'modules',
  'features',
  'feature',
  'frontend',
  'backend',
]);

/**
 * Chooses module roots from real folders. Generic containers such as src/apps/packages are opened
 * only when their actual children exist; named application/package/feature directories remain
 * clusters. Every returned ID belongs to a validated folder/file in the same graph.
 */
export function deriveArchitectureClusterRootByNodeId(
  nodes: readonly GraphNode[],
  parentByNodeId: ReadonlyMap<string, string>,
  fallbackRootByNodeId: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const folderChildrenByParent = new Map<string, GraphNode[]>();
  const rootFolders: GraphNode[] = [];
  const rootFiles: GraphNode[] = [];
  for (const node of nodes) {
    if (node.type !== 'folder' && node.type !== 'file') {
      continue;
    }
    const parentId = parentByNodeId.get(node.id);
    if (parentId === undefined || nodeById.get(parentId)?.type === 'project') {
      if (node.type === 'folder') {
        rootFolders.push(node);
      } else {
        rootFiles.push(node);
      }
      continue;
    }
    if (node.type === 'folder') {
      const children = folderChildrenByParent.get(parentId) ?? [];
      children.push(node);
      folderChildrenByParent.set(parentId, children);
    }
  }

  const clusterRoots = new Set<string>();
  const pending = [...rootFolders].sort(compareNodes).reverse();
  while (pending.length > 0) {
    const folder = pending.pop();
    if (folder === undefined) {
      continue;
    }
    const children = (folderChildrenByParent.get(folder.id) ?? []).sort(compareNodes);
    const directoryName = lastPathSegment(folder.relativePath ?? folder.name).toLocaleLowerCase(
      'en-US',
    );
    if (TRANSPARENT_CONTAINERS.has(directoryName) && children.length > 0) {
      pending.push(...children.reverse());
    } else {
      clusterRoots.add(folder.id);
    }
  }
  for (const file of rootFiles) {
    clusterRoots.add(file.id);
  }

  const result = new Map<string, string>();
  for (const node of nodes) {
    if (node.type === 'project') {
      continue;
    }
    let currentId = node.id;
    let clusterRoot: string | undefined;
    while (clusterRoot === undefined) {
      if (clusterRoots.has(currentId)) {
        clusterRoot = currentId;
        break;
      }
      const parentId = parentByNodeId.get(currentId);
      if (parentId === undefined || nodeById.get(parentId)?.type === 'project') {
        break;
      }
      currentId = parentId;
    }
    clusterRoot ??= fallbackRootByNodeId.get(node.id);
    if (clusterRoot !== undefined && nodeById.get(clusterRoot)?.type !== 'project') {
      result.set(node.id, clusterRoot);
    }
  }
  return result;
}

/**
 * Derives overview regions from actual directory/symbol containment and analyzer-backed edges.
 * No cluster or link is added to the project Graphology graph or exported as master data.
 */
export function deriveArchitectureOverview(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  parentByNodeId: ReadonlyMap<string, string>,
  rootByNodeId: ReadonlyMap<string, string>,
): ArchitectureOverview {
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const clusterIdByNodeId = deriveArchitectureClusterRootByNodeId(
    nodes,
    parentByNodeId,
    rootByNodeId,
  );
  const clusterMembers = new Map<string, GraphNode[]>();
  for (const node of nodes) {
    const rootId = clusterIdByNodeId.get(node.id);
    if (rootId === undefined) {
      continue;
    }
    const members = clusterMembers.get(rootId) ?? [];
    members.push(node);
    clusterMembers.set(rootId, members);
  }

  const relationshipCountByCluster = new Map<string, number>();
  const linkCounts = new Map<string, Map<GraphEdgeType, number>>();
  for (const edge of edges) {
    if (edge.type === 'contains') {
      continue;
    }
    const sourceClusterId = clusterIdByNodeId.get(edge.sourceId);
    const targetClusterId = clusterIdByNodeId.get(edge.targetId);
    if (sourceClusterId === undefined || targetClusterId === undefined) {
      continue;
    }
    if (sourceClusterId === targetClusterId) {
      relationshipCountByCluster.set(
        sourceClusterId,
        (relationshipCountByCluster.get(sourceClusterId) ?? 0) + 1,
      );
      continue;
    }
    const linkKey = `${sourceClusterId}\u0000${targetClusterId}`;
    const byType = linkCounts.get(linkKey) ?? new Map<GraphEdgeType, number>();
    byType.set(edge.type, (byType.get(edge.type) ?? 0) + 1);
    linkCounts.set(linkKey, byType);
  }

  const typeOrder: readonly GraphNodeType[] = [
    'folder',
    'file',
    'component',
    'service',
    'interface',
    'class',
    'function',
    'api-route',
    'database-model',
    'project',
  ];
  const clusters = [...clusterMembers.entries()]
    .map(([rootNodeId, members]): ArchitectureCluster => {
      const root = nodeById.get(rootNodeId);
      const counts = new Map<GraphNodeType, number>();
      for (const member of members) {
        counts.set(member.type, (counts.get(member.type) ?? 0) + 1);
      }
      return {
        rootNodeId,
        label: root === undefined ? rootNodeId : architectureClusterLabel(root),
        path: root === undefined ? '' : nodeProjectPath(root),
        nodeIds: members.map((member) => member.id),
        totalCount: members.length,
        typeCounts: typeOrder
          .filter((type) => (counts.get(type) ?? 0) > 0)
          .map((type) => ({ type, count: counts.get(type) ?? 0 })),
        relationshipCount: relationshipCountByCluster.get(rootNodeId) ?? 0,
      };
    })
    .sort((left, right) => compareText(left.path || left.label, right.path || right.label));

  const links = [...linkCounts.entries()]
    .map(([key, countsByType]): ArchitectureClusterLink | null => {
      const separator = key.indexOf('\u0000');
      const sourceClusterId = key.slice(0, separator);
      const targetClusterId = key.slice(separator + 1);
      if (!clusterMembers.has(sourceClusterId) || !clusterMembers.has(targetClusterId)) {
        return null;
      }
      return {
        sourceClusterId,
        targetClusterId,
        count: [...countsByType.values()].reduce((total, count) => total + count, 0),
        countsByType: Object.fromEntries(countsByType),
      };
    })
    .filter((link): link is ArchitectureClusterLink => link !== null)
    .sort(
      (left, right) =>
        compareText(left.sourceClusterId, right.sourceClusterId) ||
        compareText(left.targetClusterId, right.targetClusterId),
    );

  return { clusters, clusterIdByNodeId, links };
}

function architectureClusterLabel(node: GraphNode): string {
  return nodeProjectPath(node) || node.name || node.type;
}

function nodeProjectPath(node: GraphNode): string {
  return node.relativePath ?? node.filePath ?? node.location?.filePath ?? '';
}

function lastPathSegment(path: string): string {
  return path.split('/').at(-1) ?? path;
}

function compareNodes(left: GraphNode, right: GraphNode): number {
  return compareText(
    nodeProjectPath(left) || left.name || left.id,
    nodeProjectPath(right) || right.name || right.id,
  );
}

function compareText(left: string, right: string): number {
  return left.localeCompare(right, 'en-US');
}
