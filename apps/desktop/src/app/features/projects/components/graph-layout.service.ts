import type { GraphEdge, GraphNode, GraphNodeType } from '@repolens/shared';
import { deriveArchitectureClusterRootByNodeId } from './graph-architecture.service';

export const GRAPH_LAYOUT_MODES = [
  'architecture',
  'clustered',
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

/** Center-based, conservative estimate of a rendered node or compound group's bounds. */
export interface GraphBounds extends GraphPoint {
  readonly width: number;
  readonly height: number;
}

export interface GraphGrouping {
  /** Actual validated containment/source-symbol parentage; never inferred from display names. */
  readonly parentByNodeId: ReadonlyMap<string, string>;
  /** Count of actual graph records below each top-level file/folder root. */
  readonly groupedCountByNodeId: ReadonlyMap<string, number>;
  /** Top-level actual folder/file used to place each node in an architecture cluster. */
  readonly rootByNodeId: ReadonlyMap<string, string>;
}

export interface GraphLayoutPlan extends GraphGrouping {
  readonly positions: ReadonlyMap<string, GraphPoint>;
  readonly boundsByNodeId: ReadonlyMap<string, GraphBounds>;
  readonly compoundAware: boolean;
  readonly strategy: 'preset' | 'breadthfirst' | 'concentric' | 'cose' | 'fcose' | 'grid';
  readonly fallbackReason: string | null;
}

export interface GraphLayoutValidationOptions {
  /** Enforce the complete path-derived project/folder/file/symbol tree on a master snapshot. */
  readonly requireCompleteHierarchy?: boolean;
}

export interface GraphLayoutDiagnostics {
  readonly invalidHierarchy: string | null;
  readonly invalidEdgeEndpoints: readonly string[];
  readonly missingPositions: readonly string[];
  readonly nonFinitePositions: readonly string[];
  readonly compoundBoundsViolations: readonly string[];
  readonly siblingOverlaps: readonly string[];
  readonly labelCollisions: number | null;
  readonly approximateEdgeCrossings: number | null;
  readonly viewportUtilization: number | null;
  readonly notes: readonly string[];
}

const FORCE_LAYOUT_NODE_LIMIT = 2_500;
const ARCHITECTURE_LAYOUT_NODE_LIMIT = 2_500;
const PRESET_LAYOUT_NODE_LIMIT = 8_000;
const MAX_LABEL_WIDTH = 220;
const COMPOUND_PADDING = 42;
const COMPOUND_MIN_WIDTH = 220;
const COMPOUND_MIN_CONTENT_HEIGHT = 48;
const CHILD_GAP_X = 76;
const CHILD_GAP_Y = 64;
const ROOT_GAP_X = 200;
const ROOT_GAP_Y = 168;
const PROJECT_GAP_Y = 190;
const DEPENDENCY_LAYER_GAP_X = 330;
const DEPENDENCY_COMPONENT_GAP_X = 220;
const DEPENDENCY_COMPONENT_GAP_Y = 150;
const DIAGNOSTIC_EDGE_LIMIT = 1_500;
const DIAGNOSTIC_NODE_LIMIT = 3_000;

type TreeParentMap = Map<string, string>;
type ChildOffsetMap = Map<string, GraphPoint>;

interface PackedLayout {
  readonly offsets: ReadonlyMap<string, GraphPoint>;
  readonly width: number;
  readonly height: number;
}

interface PositionedLayout {
  readonly positions: Map<string, GraphPoint>;
  readonly boundsByNodeId: Map<string, GraphBounds>;
}

interface ComponentLayout extends PackedLayout {
  readonly positions: ReadonlyMap<string, GraphPoint>;
  readonly key: string;
}

/**
 * Validates graph-wide containment before any graph is converted into Cytoscape compounds.
 * Imports and other dependency relationships are deliberately not parent relationships.
 */
export function validateGraphHierarchy(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  options: GraphLayoutValidationOptions = {},
): ReadonlyMap<string, string> {
  const nodeById = new Map<string, GraphNode>();
  let projectId: string | undefined;
  const foldersByPath = new Map<string, GraphNode>();
  const filesByPath = new Map<string, GraphNode>();
  const projects: GraphNode[] = [];

  for (const node of nodes) {
    if (nodeById.has(node.id)) {
      throw new Error(`The graph contains duplicate node ${node.id}.`);
    }
    if (projectId !== undefined && node.projectId !== projectId) {
      throw new Error(`Graph node ${node.id} belongs to a different project.`);
    }
    projectId ??= node.projectId;
    nodeById.set(node.id, node);
    if (node.type === 'project') {
      projects.push(node);
    } else if (node.type === 'folder' || node.type === 'file') {
      const pathMap = node.type === 'folder' ? foldersByPath : filesByPath;
      if (node.relativePath === undefined || pathMap.has(node.relativePath)) {
        throw new Error(`The graph contains an invalid or duplicate ${node.type} path.`);
      }
      pathMap.set(node.relativePath, node);
    }
  }

  for (const path of filesByPath.keys()) {
    if (foldersByPath.has(path)) {
      throw new Error(`Graph path ${path} is represented as both a file and a folder.`);
    }
  }

  if (projects.length > 1) {
    throw new Error('A graph may contain at most one project root.');
  }
  const project = projects[0];
  if (project !== undefined && project.id !== `project:${project.projectId}`) {
    throw new Error('The graph project root does not use its project-derived identity.');
  }

  const parentByNodeId: TreeParentMap = new Map();
  const edgeIds = new Set<string>();
  const containmentPairs = new Set<string>();
  for (const edge of edges) {
    if (edgeIds.has(edge.id)) {
      throw new Error(`The graph contains duplicate relationship ${edge.id}.`);
    }
    edgeIds.add(edge.id);
    if (projectId !== undefined && edge.projectId !== projectId) {
      throw new Error(`Graph relationship ${edge.id} belongs to a different project.`);
    }
    const parent = nodeById.get(edge.sourceId);
    const child = nodeById.get(edge.targetId);
    if (parent === undefined || child === undefined) {
      throw new Error(`Graph relationship ${edge.id} refers to a missing endpoint.`);
    }
    if (edge.type !== 'contains') {
      continue;
    }
    if (parent.id === child.id) {
      throw new Error(`Containment relationship ${edge.id} cannot parent a node to itself.`);
    }
    const pair = `${parent.id}\u0000${child.id}`;
    if (containmentPairs.has(pair)) {
      throw new Error(`The graph repeats containment relationship ${parent.id} → ${child.id}.`);
    }
    containmentPairs.add(pair);
    validateContainmentRelationship(parent, child, edge.id);
    const existingParent = parentByNodeId.get(child.id);
    if (existingParent !== undefined) {
      throw new Error(
        `Graph node ${child.id} has multiple containment parents (${existingParent} and ${parent.id}).`,
      );
    }
    parentByNodeId.set(child.id, parent.id);
  }

  assertAcyclicContainment(nodeById, parentByNodeId);
  if (options.requireCompleteHierarchy) {
    validateCompleteHierarchy(
      nodes,
      nodeById,
      parentByNodeId,
      projects,
      foldersByPath,
      filesByPath,
    );
  }
  return parentByNodeId;
}

/**
 * Validates the actual path/symbol tree, then prepares renderer positions without changing graph
 * data. Complete Architecture and Clustered Architecture use deterministic two-stage layouts: path
 * clusters are separated first, then ordered by the real inter-module relationships. Only the
 * optional Hierarchical view uses compounds. Detailed Dependency uses analyzer-emitted import SCCs
 * and layers.
 */
export function prepareGraphLayout(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  mode: GraphLayoutMode,
  validationOptions: GraphLayoutValidationOptions = {},
): GraphLayoutPlan {
  const parentByNodeId = validateGraphHierarchy(nodes, edges, validationOptions);
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const childrenByParentId = buildChildrenIndex(parentByNodeId);
  const project = nodes.find((node) => node.type === 'project');
  const { rootByNodeId, depthByNodeId } = deriveRootsAndDepths(nodes, parentByNodeId, nodeById);
  const groupedCountByNodeId = new Map<string, number>();
  for (const rootId of rootByNodeId.values()) {
    groupedCountByNodeId.set(rootId, (groupedCountByNodeId.get(rootId) ?? 0) + 1);
  }

  const strategy = layoutStrategy(mode, nodes.length);
  const fallbackReason =
    mode === 'force' && nodes.length > FORCE_LAYOUT_NODE_LIMIT
      ? `The graph has ${nodes.length.toLocaleString()} nodes. The optional Force-Directed layout uses deterministic positions above ${FORCE_LAYOUT_NODE_LIMIT.toLocaleString()} nodes; all graph data remains available.`
      : (mode === 'architecture' || mode === 'clustered') &&
          nodes.length > ARCHITECTURE_LAYOUT_NODE_LIMIT
        ? `The graph has ${nodes.length.toLocaleString()} nodes. ${mode === 'architecture' ? 'Complete Architecture' : 'Clustered Architecture'} uses a deterministic hierarchy-aware layout above ${ARCHITECTURE_LAYOUT_NODE_LIMIT.toLocaleString()} nodes; every validated node and relationship remains available.`
        : nodes.length > PRESET_LAYOUT_NODE_LIMIT
          ? `The graph has ${nodes.length.toLocaleString()} nodes. The selected layout uses deterministic positions above ${PRESET_LAYOUT_NODE_LIMIT.toLocaleString()} nodes; all nodes and relationships remain available.`
          : null;

  let positioned: PositionedLayout;
  if (mode === 'dependencies') {
    positioned = dependencyPositions(nodes, edges);
  } else if (mode === 'hierarchical') {
    positioned = hierarchicalPositions(
      nodes,
      parentByNodeId,
      childrenByParentId,
      nodeById,
      rootByNodeId,
      depthByNodeId,
      project?.id,
    );
  } else if (mode === 'architecture' || mode === 'clustered') {
    positioned = clusterAwarePositions(
      nodes,
      edges,
      parentByNodeId,
      nodeById,
      rootByNodeId,
      depthByNodeId,
      project?.id,
    );
  } else {
    positioned = flatGridPositions(nodes);
  }

  if (positioned.positions.size !== nodes.length) {
    const missing = nodes.find((node) => !positioned.positions.has(node.id));
    throw new Error(`The layout did not place graph node ${missing?.id ?? 'unknown'}.`);
  }
  for (const [id, position] of positioned.positions) {
    if (!Number.isFinite(position.x) || !Number.isFinite(position.y)) {
      throw new Error(`Graph node ${id} has a non-finite layout position.`);
    }
  }

  return {
    parentByNodeId,
    groupedCountByNodeId,
    rootByNodeId,
    positions: positioned.positions,
    boundsByNodeId: positioned.boundsByNodeId,
    compoundAware: mode === 'hierarchical',
    strategy,
    fallbackReason,
  };
}

export function layoutStrategy(
  mode: GraphLayoutMode,
  nodeCount: number,
): GraphLayoutPlan['strategy'] {
  if (
    nodeCount > PRESET_LAYOUT_NODE_LIMIT ||
    ((mode === 'architecture' || mode === 'clustered') &&
      nodeCount > ARCHITECTURE_LAYOUT_NODE_LIMIT) ||
    (mode === 'force' && nodeCount > FORCE_LAYOUT_NODE_LIMIT)
  ) {
    return 'preset';
  }
  switch (mode) {
    case 'architecture':
    case 'clustered':
    case 'hierarchical':
    case 'dependencies':
    case 'grid':
      return 'preset';
    case 'application-flow':
      return 'breadthfirst';
    case 'radial':
      return 'concentric';
    case 'force':
      return 'fcose';
  }
}

/**
 * Geometry and relationship diagnostics for tests and development builds. Edge intersections are
 * straight-line estimates, not Cytoscape's rounded taxi/bezier path geometry.
 */
export function diagnoseGraphLayout(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  plan: GraphLayoutPlan,
  viewport?: { readonly width: number; readonly height: number },
): GraphLayoutDiagnostics {
  let invalidHierarchy: string | null = null;
  try {
    validateGraphHierarchy(nodes, edges);
  } catch (error) {
    invalidHierarchy = error instanceof Error ? error.message : 'Invalid graph hierarchy.';
  }

  const nodeIds = new Set(nodes.map((node) => node.id));
  const invalidEdgeEndpoints = edges
    .filter((edge) => !nodeIds.has(edge.sourceId) || !nodeIds.has(edge.targetId))
    .map((edge) => edge.id);
  const missingPositions = nodes
    .filter((node) => !plan.positions.has(node.id))
    .map((node) => node.id);
  const nonFinitePositions = nodes
    .filter((node) => {
      const position = plan.positions.get(node.id);
      return position === undefined || !Number.isFinite(position.x) || !Number.isFinite(position.y);
    })
    .map((node) => node.id);

  const byId = new Map(nodes.map((node) => [node.id, node]));
  const compoundBoundsViolations: string[] = [];
  const siblingOverlaps: string[] = [];
  const childrenByParent = buildChildrenIndex(plan.parentByNodeId);
  if (plan.compoundAware) {
    for (const [parentId, childIds] of childrenByParent) {
      const parent = byId.get(parentId);
      if (parent === undefined || parent.type === 'project') {
        continue;
      }
      const parentBounds = plan.boundsByNodeId.get(parentId);
      if (parentBounds === undefined) {
        compoundBoundsViolations.push(parentId);
        continue;
      }
      for (const childId of childIds) {
        const childBounds = plan.boundsByNodeId.get(childId);
        if (childBounds === undefined || !containsBounds(parentBounds, childBounds)) {
          compoundBoundsViolations.push(`${parentId} → ${childId}`);
        }
      }
      appendSiblingOverlaps(childIds, plan.boundsByNodeId, siblingOverlaps, parentId);
    }
  }

  const topLevelIds = nodes
    .filter((node) => {
      if (node.type === 'project') {
        return false;
      }
      const parentId = plan.parentByNodeId.get(node.id);
      return parentId === undefined || byId.get(parentId)?.type === 'project';
    })
    .map((node) => node.id);
  appendSiblingOverlaps(topLevelIds, plan.boundsByNodeId, siblingOverlaps, 'top-level');

  const notes: string[] = [];
  let labelCollisions: number | null = null;
  if (nodes.length <= DIAGNOSTIC_NODE_LIMIT) {
    labelCollisions = countLabelCollisions(nodes, plan, byId);
  } else {
    notes.push(
      `Label collision estimation skipped above ${DIAGNOSTIC_NODE_LIMIT.toLocaleString()} nodes.`,
    );
  }

  let approximateEdgeCrossings: number | null = null;
  if (edges.length <= DIAGNOSTIC_EDGE_LIMIT) {
    approximateEdgeCrossings = countApproximateEdgeCrossings(edges, plan.positions);
  } else {
    notes.push(
      `Straight-line edge-crossing estimation skipped above ${DIAGNOSTIC_EDGE_LIMIT.toLocaleString()} relationships.`,
    );
  }

  let viewportUtilization: number | null = null;
  if (viewport !== undefined && viewport.width > 0 && viewport.height > 0 && nodes.length > 0) {
    const bounds = boundsForNodes(nodes, plan.boundsByNodeId, plan.positions);
    if (bounds.width > 0 && bounds.height > 0) {
      const fitScale = Math.min(viewport.width / bounds.width, viewport.height / bounds.height);
      viewportUtilization =
        (bounds.width * fitScale * (bounds.height * fitScale)) / (viewport.width * viewport.height);
    }
  }

  return {
    invalidHierarchy,
    invalidEdgeEndpoints,
    missingPositions,
    nonFinitePositions,
    compoundBoundsViolations,
    siblingOverlaps,
    labelCollisions,
    approximateEdgeCrossings,
    viewportUtilization,
    notes,
  };
}

function validateContainmentRelationship(
  parent: GraphNode,
  child: GraphNode,
  edgeId: string,
): void {
  const parentIsPathContainer = parent.type === 'project' || parent.type === 'folder';
  const childIsPathNode = child.type === 'folder' || child.type === 'file';
  if (parentIsPathContainer && childIsPathNode) {
    const parentPath = parent.type === 'folder' ? parent.relativePath : '';
    const childPath = child.relativePath;
    if (
      parentPath === undefined ||
      childPath === undefined ||
      !isDirectPathChild(parentPath, childPath)
    ) {
      throw new Error(
        `Containment relationship ${edgeId} does not match the scanned path hierarchy.`,
      );
    }
    return;
  }

  const parentIsSymbolContainer = parent.type === 'file' || isSymbolNode(parent);
  const parentSourcePath = parent.type === 'file' ? parent.relativePath : parent.filePath;
  if (
    parentIsSymbolContainer &&
    isSymbolNode(child) &&
    parentSourcePath !== undefined &&
    child.filePath !== undefined &&
    parentSourcePath === child.filePath
  ) {
    return;
  }
  throw new Error(
    `Containment relationship ${edgeId} has incompatible parent and child node types or source paths.`,
  );
}

function validateCompleteHierarchy(
  nodes: readonly GraphNode[],
  nodeById: ReadonlyMap<string, GraphNode>,
  parentByNodeId: ReadonlyMap<string, string>,
  projects: readonly GraphNode[],
  foldersByPath: ReadonlyMap<string, GraphNode>,
  filesByPath: ReadonlyMap<string, GraphNode>,
): void {
  const project = projects[0];
  if (project === undefined || projects.length !== 1) {
    throw new Error('A complete graph snapshot must contain exactly one project root.');
  }

  for (const node of nodes) {
    if (node.type === 'project') {
      continue;
    }
    if (node.type === 'folder' || node.type === 'file') {
      const path = node.relativePath;
      if (path === undefined) {
        throw new Error(`Complete graph node ${node.id} is missing its scanned path.`);
      }
      const parentPath = dirname(path);
      const expectedParent = parentPath.length === 0 ? project : foldersByPath.get(parentPath);
      if (expectedParent === undefined) {
        throw new Error(`Complete graph path ${path} is missing folder ${parentPath}.`);
      }
      if (parentByNodeId.get(node.id) !== expectedParent.id) {
        throw new Error(
          `Complete graph path ${path} is not contained by its direct scanned parent.`,
        );
      }
      continue;
    }

    const file = node.filePath === undefined ? undefined : filesByPath.get(node.filePath);
    if (file === undefined) {
      throw new Error(`Complete graph symbol ${node.id} has no scanned source file.`);
    }
    let current: GraphNode | undefined = node;
    const visited = new Set<string>();
    while (current !== undefined && isSymbolNode(current)) {
      if (visited.has(current.id)) {
        throw new Error(`Complete graph symbol parent chain contains a cycle at ${current.id}.`);
      }
      visited.add(current.id);
      const parentId = parentByNodeId.get(current.id);
      current = parentId === undefined ? undefined : nodeById.get(parentId);
    }
    if (current?.id !== file.id) {
      throw new Error(
        `Complete graph symbol ${node.id} is not contained by its analyzed source file.`,
      );
    }
  }
}

function assertAcyclicContainment(
  nodeById: ReadonlyMap<string, GraphNode>,
  parentByNodeId: ReadonlyMap<string, string>,
): void {
  const state = new Map<string, 1 | 2>();
  for (const startId of nodeById.keys()) {
    if (state.get(startId) === 2) {
      continue;
    }
    const chain: string[] = [];
    let currentId: string | undefined = startId;
    while (currentId !== undefined && state.get(currentId) !== 2) {
      if (state.get(currentId) === 1) {
        throw new Error(`Containment relationships contain a cycle at ${currentId}.`);
      }
      state.set(currentId, 1);
      chain.push(currentId);
      currentId = parentByNodeId.get(currentId);
    }
    for (const id of chain) {
      state.set(id, 2);
    }
  }
}

function isDirectPathChild(parentPath: string, childPath: string): boolean {
  const prefix = parentPath.length === 0 ? '' : `${parentPath}/`;
  if (!childPath.startsWith(prefix)) {
    return false;
  }
  const remainder = childPath.slice(prefix.length);
  return remainder.length > 0 && !remainder.includes('/');
}

function dirname(path: string): string {
  const separator = path.lastIndexOf('/');
  return separator < 0 ? '' : path.slice(0, separator);
}

function isSymbolNode(node: GraphNode): boolean {
  return node.type !== 'project' && node.type !== 'folder' && node.type !== 'file';
}

function buildChildrenIndex(parentByNodeId: ReadonlyMap<string, string>): Map<string, string[]> {
  const childrenByParentId = new Map<string, string[]>();
  for (const [childId, parentId] of parentByNodeId) {
    const children = childrenByParentId.get(parentId) ?? [];
    children.push(childId);
    childrenByParentId.set(parentId, children);
  }
  for (const children of childrenByParentId.values()) {
    children.sort(compareText);
  }
  return childrenByParentId;
}

function deriveRootsAndDepths(
  nodes: readonly GraphNode[],
  parentByNodeId: ReadonlyMap<string, string>,
  nodeById: ReadonlyMap<string, GraphNode>,
): { readonly rootByNodeId: Map<string, string>; readonly depthByNodeId: Map<string, number> } {
  const rootByNodeId = new Map<string, string>();
  const depthByNodeId = new Map<string, number>();
  for (const start of nodes) {
    if (rootByNodeId.has(start.id)) {
      continue;
    }
    const chain: string[] = [];
    let currentId = start.id;
    while (!rootByNodeId.has(currentId)) {
      const current = nodeById.get(currentId);
      if (current === undefined) {
        break;
      }
      if (current.type === 'project') {
        rootByNodeId.set(currentId, currentId);
        depthByNodeId.set(currentId, 0);
        break;
      }
      const parentId = parentByNodeId.get(currentId);
      if (parentId === undefined) {
        rootByNodeId.set(currentId, currentId);
        depthByNodeId.set(currentId, 0);
        break;
      }
      if (nodeById.get(parentId)?.type === 'project') {
        rootByNodeId.set(currentId, currentId);
        depthByNodeId.set(currentId, 1);
        break;
      }
      chain.push(currentId);
      currentId = parentId;
    }
    for (let index = chain.length - 1; index >= 0; index -= 1) {
      const nodeId = chain[index];
      if (nodeId === undefined || rootByNodeId.has(nodeId)) {
        continue;
      }
      const parentId = parentByNodeId.get(nodeId);
      const rootId = parentId === undefined ? nodeId : rootByNodeId.get(parentId);
      const parentDepth = parentId === undefined ? -1 : depthByNodeId.get(parentId);
      if (rootId !== undefined && parentDepth !== undefined) {
        rootByNodeId.set(nodeId, rootId);
        depthByNodeId.set(nodeId, parentDepth + 1);
      }
    }
  }
  return { rootByNodeId, depthByNodeId };
}

function hierarchicalPositions(
  nodes: readonly GraphNode[],
  parentByNodeId: ReadonlyMap<string, string>,
  childrenByParentId: ReadonlyMap<string, readonly string[]>,
  nodeById: ReadonlyMap<string, GraphNode>,
  rootByNodeId: ReadonlyMap<string, string>,
  depthByNodeId: ReadonlyMap<string, number>,
  projectId: string | undefined,
): PositionedLayout {
  const positions = new Map<string, GraphPoint>();
  const boundsByNodeId = new Map<string, GraphBounds>();
  const childOffsetsByParentId = new Map<string, ChildOffsetMap>();
  const boxByNodeId = new Map<string, GraphBounds>();
  const descending = [...nodes].sort((left, right) => {
    return (depthByNodeId.get(right.id) ?? 0) - (depthByNodeId.get(left.id) ?? 0);
  });

  for (const node of descending) {
    const children =
      node.type === 'project'
        ? []
        : (childrenByParentId.get(node.id) ?? [])
            .map((id) => nodeById.get(id))
            .filter((child): child is GraphNode => child !== undefined)
            .sort(compareNodes);
    if (children.length === 0) {
      boxByNodeId.set(node.id, estimateLeafBounds(node, 'architecture'));
      continue;
    }
    const packed = packNodes(children, boxByNodeId, CHILD_GAP_X, CHILD_GAP_Y);
    childOffsetsByParentId.set(node.id, new Map(packed.offsets));
    boxByNodeId.set(node.id, {
      x: 0,
      y: 0,
      width: Math.max(COMPOUND_MIN_WIDTH, packed.width) + COMPOUND_PADDING * 2,
      height: Math.max(COMPOUND_MIN_CONTENT_HEIGHT, packed.height) + COMPOUND_PADDING * 2,
    });
  }

  const project = projectId === undefined ? undefined : nodeById.get(projectId);
  const rootNodes = nodes
    .filter((node) => {
      if (node.id === projectId) {
        return false;
      }
      const parentId = parentByNodeId.get(node.id);
      return parentId === undefined || parentId === projectId;
    })
    .sort((left, right) => {
      const leftRoot = rootByNodeId.get(left.id) ?? left.id;
      const rightRoot = rootByNodeId.get(right.id) ?? right.id;
      return (
        compareText(nodePath(nodeById.get(leftRoot)), nodePath(nodeById.get(rightRoot))) ||
        compareNodes(left, right)
      );
    });
  const rootPack = packNodes(rootNodes, boxByNodeId, ROOT_GAP_X, ROOT_GAP_Y);
  if (rootNodes.length > 0) {
    for (const root of rootNodes) {
      const offset = rootPack.offsets.get(root.id);
      if (offset !== undefined) {
        placeSubtree(root.id, offset, childOffsetsByParentId, childrenByParentId, positions);
      }
    }
  }

  if (project !== undefined) {
    const projectBox = boxByNodeId.get(project.id) ?? estimateLeafBounds(project, 'architecture');
    positions.set(project.id, {
      x: 0,
      y:
        rootNodes.length === 0 ? 0 : -(rootPack.height / 2 + PROJECT_GAP_Y + projectBox.height / 2),
    });
  }

  // A valid node list can be empty only for query fragments. Preserve an explicit fallback to zero.
  if (nodes.length === 1 && positions.size === 0) {
    const node = nodes[0];
    if (node !== undefined) {
      positions.set(node.id, { x: 0, y: 0 });
    }
  }
  for (const node of nodes) {
    const position = positions.get(node.id);
    const box = boxByNodeId.get(node.id);
    if (position === undefined || box === undefined) {
      continue;
    }
    boundsByNodeId.set(node.id, { ...position, width: box.width, height: box.height });
  }
  return { positions, boundsByNodeId };
}

function placeSubtree(
  nodeId: string,
  position: GraphPoint,
  childOffsetsByParentId: ReadonlyMap<string, ReadonlyMap<string, GraphPoint>>,
  childrenByParentId: ReadonlyMap<string, readonly string[]>,
  positions: Map<string, GraphPoint>,
): void {
  const pending: Array<{ readonly id: string; readonly position: GraphPoint }> = [
    { id: nodeId, position },
  ];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) {
      continue;
    }
    positions.set(current.id, current.position);
    const offsets = childOffsetsByParentId.get(current.id);
    if (offsets === undefined) {
      continue;
    }
    for (const childId of childrenByParentId.get(current.id) ?? []) {
      const offset = offsets.get(childId);
      if (offset !== undefined) {
        pending.push({
          id: childId,
          position: {
            x: current.position.x + offset.x,
            y: current.position.y + offset.y,
          },
        });
      }
    }
  }
}

function packNodes(
  nodes: readonly GraphNode[],
  boxByNodeId: ReadonlyMap<string, GraphBounds>,
  gapX: number,
  gapY: number,
): PackedLayout {
  if (nodes.length === 0) {
    return { offsets: new Map(), width: 0, height: 0 };
  }
  const columns = Math.max(1, Math.ceil(Math.sqrt(nodes.length)));
  const rows = Math.ceil(nodes.length / columns);
  const columnWidths = Array.from({ length: columns }, () => 0);
  const rowHeights = Array.from({ length: rows }, () => 0);
  nodes.forEach((node, index) => {
    const box = boxByNodeId.get(node.id) ?? estimateLeafBounds(node, 'architecture');
    const column = index % columns;
    const row = Math.floor(index / columns);
    columnWidths[column] = Math.max(columnWidths[column] ?? 0, box.width);
    rowHeights[row] = Math.max(rowHeights[row] ?? 0, box.height);
  });
  const width =
    columnWidths.reduce((total, value) => total + value, 0) + Math.max(0, columns - 1) * gapX;
  const height =
    rowHeights.reduce((total, value) => total + value, 0) + Math.max(0, rows - 1) * gapY;
  const columnStarts: number[] = [];
  const rowStarts: number[] = [];
  let cursor = -width / 2;
  for (const columnWidth of columnWidths) {
    columnStarts.push(cursor);
    cursor += columnWidth + gapX;
  }
  cursor = -height / 2;
  for (const rowHeight of rowHeights) {
    rowStarts.push(cursor);
    cursor += rowHeight + gapY;
  }
  const offsets = new Map<string, GraphPoint>();
  nodes.forEach((node, index) => {
    const box = boxByNodeId.get(node.id) ?? estimateLeafBounds(node, 'architecture');
    const column = index % columns;
    const row = Math.floor(index / columns);
    const columnWidth = columnWidths[column] ?? box.width;
    const rowHeight = rowHeights[row] ?? box.height;
    offsets.set(node.id, {
      x: (columnStarts[column] ?? 0) + columnWidth / 2,
      y: (rowStarts[row] ?? 0) + rowHeight / 2,
    });
  });
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const node of nodes) {
    const point = offsets.get(node.id);
    const box = boxByNodeId.get(node.id) ?? estimateLeafBounds(node, 'architecture');
    if (point === undefined) {
      continue;
    }
    minX = Math.min(minX, point.x - box.width / 2);
    maxX = Math.max(maxX, point.x + box.width / 2);
    minY = Math.min(minY, point.y - box.height / 2);
    maxY = Math.max(maxY, point.y + box.height / 2);
  }
  const centerX = Number.isFinite(minX) ? (minX + maxX) / 2 : 0;
  const centerY = Number.isFinite(minY) ? (minY + maxY) / 2 : 0;
  for (const [nodeId, point] of offsets) {
    offsets.set(nodeId, { x: point.x - centerX, y: point.y - centerY });
  }
  return { offsets, width, height };
}

function clusterAwarePositions(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  parentByNodeId: ReadonlyMap<string, string>,
  nodeById: ReadonlyMap<string, GraphNode>,
  rootByNodeId: ReadonlyMap<string, string>,
  depthByNodeId: ReadonlyMap<string, number>,
  projectId: string | undefined,
): PositionedLayout {
  const moduleRootByNodeId = deriveArchitectureClusterRootByNodeId(
    nodes,
    parentByNodeId,
    rootByNodeId,
  );
  const base = clusterGridPositions(nodes, moduleRootByNodeId, depthByNodeId, projectId);
  const membersByRoot = new Map<string, GraphNode[]>();
  for (const node of nodes) {
    if (node.type === 'project') {
      continue;
    }
    const rootId = moduleRootByNodeId.get(node.id) ?? node.id;
    const members = membersByRoot.get(rootId) ?? [];
    members.push(node);
    membersByRoot.set(rootId, members);
  }
  const roots = [...membersByRoot.keys()]
    .map((id) => nodeById.get(id))
    .filter((node): node is GraphNode => node !== undefined)
    .sort(compareNodes);
  if (roots.length === 0) {
    return base;
  }

  const groupBounds = new Map<string, GraphBounds>();
  for (const [rootId, members] of membersByRoot) {
    groupBounds.set(rootId, boundsForNodes(members, base.boundsByNodeId, base.positions));
  }
  const edgeWeights = new Map<string, Map<string, number>>();
  for (const edge of edges) {
    if (edge.type === 'contains') {
      continue;
    }
    const sourceRoot = moduleRootByNodeId.get(edge.sourceId);
    const targetRoot = moduleRootByNodeId.get(edge.targetId);
    if (
      sourceRoot === undefined ||
      targetRoot === undefined ||
      sourceRoot === targetRoot ||
      !membersByRoot.has(sourceRoot) ||
      !membersByRoot.has(targetRoot)
    ) {
      continue;
    }
    const sourceNeighbors = edgeWeights.get(sourceRoot) ?? new Map<string, number>();
    sourceNeighbors.set(targetRoot, (sourceNeighbors.get(targetRoot) ?? 0) + 1);
    edgeWeights.set(sourceRoot, sourceNeighbors);
    const targetNeighbors = edgeWeights.get(targetRoot) ?? new Map<string, number>();
    targetNeighbors.set(sourceRoot, (targetNeighbors.get(sourceRoot) ?? 0) + 1);
    edgeWeights.set(targetRoot, targetNeighbors);
  }

  const orderedRoots = orderClustersByDependencies(roots, edgeWeights);
  const packedRoots = packNodes(orderedRoots, groupBounds, ROOT_GAP_X + 140, ROOT_GAP_Y + 120);
  const positions = new Map(base.positions);
  const boundsByNodeId = new Map(base.boundsByNodeId);
  for (const root of orderedRoots) {
    const previousCenter = groupBounds.get(root.id);
    const nextCenter = packedRoots.offsets.get(root.id);
    if (previousCenter === undefined || nextCenter === undefined) {
      continue;
    }
    const dx = nextCenter.x - previousCenter.x;
    const dy = nextCenter.y - previousCenter.y;
    for (const node of membersByRoot.get(root.id) ?? []) {
      const point = base.positions.get(node.id);
      if (point !== undefined) {
        positions.set(node.id, { x: point.x + dx, y: point.y + dy });
      }
      const bounds = base.boundsByNodeId.get(node.id);
      if (bounds !== undefined) {
        boundsByNodeId.set(node.id, { ...bounds, x: bounds.x + dx, y: bounds.y + dy });
      }
    }
  }

  const project = projectId === undefined ? undefined : nodeById.get(projectId);
  if (project !== undefined) {
    const projectBounds =
      base.boundsByNodeId.get(project.id) ?? estimateLeafBounds(project, 'architecture');
    positions.set(project.id, {
      x: 0,
      y: -(packedRoots.height / 2 + PROJECT_GAP_Y + projectBounds.height / 2),
    });
  }
  return { positions, boundsByNodeId };
}

function clusterGridPositions(
  nodes: readonly GraphNode[],
  rootByNodeId: ReadonlyMap<string, string>,
  depthByNodeId: ReadonlyMap<string, number>,
  projectId: string | undefined,
): PositionedLayout {
  const groups = new Map<string, GraphNode[]>();
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  for (const node of nodes) {
    if (node.type === 'project') {
      continue;
    }
    const rootId = rootByNodeId.get(node.id) ?? node.id;
    const group = groups.get(rootId) ?? [];
    group.push(node);
    groups.set(rootId, group);
  }

  const positions = new Map<string, GraphPoint>();
  const boundsByNodeId = new Map<string, GraphBounds>();
  for (const members of groups.values()) {
    const byDepth = new Map<number, GraphNode[]>();
    for (const node of members) {
      const depth = depthByNodeId.get(node.id) ?? 0;
      const layer = byDepth.get(depth) ?? [];
      layer.push(node);
      byDepth.set(depth, layer);
    }
    for (const [depth, layer] of [...byDepth.entries()].sort(([left], [right]) => left - right)) {
      layer.sort(compareNodes);
      const columns = Math.max(1, Math.ceil(Math.sqrt(layer.length)));
      const rows = Math.ceil(layer.length / columns);
      const layerWidth = Math.max(0, columns - 1) * CHILD_GAP_X;
      const layerHeight = Math.max(0, rows - 1) * CHILD_GAP_Y;
      layer.forEach((node, index) => {
        const column = index % columns;
        const row = Math.floor(index / columns);
        const point = {
          x: depth * (CHILD_GAP_X + 250) + column * CHILD_GAP_X - layerWidth / 2,
          y: row * CHILD_GAP_Y - layerHeight / 2,
        };
        positions.set(node.id, point);
        boundsByNodeId.set(node.id, {
          ...estimateLeafBounds(node, 'architecture'),
          x: point.x,
          y: point.y,
        });
      });
    }

    const clusterBounds = boundsForNodes(members, boundsByNodeId, positions);
    for (const node of members) {
      const point = positions.get(node.id);
      const bounds = boundsByNodeId.get(node.id);
      if (point !== undefined) {
        positions.set(node.id, { x: point.x - clusterBounds.x, y: point.y - clusterBounds.y });
      }
      if (bounds !== undefined) {
        boundsByNodeId.set(node.id, {
          ...bounds,
          x: bounds.x - clusterBounds.x,
          y: bounds.y - clusterBounds.y,
        });
      }
    }
  }

  if (projectId !== undefined) {
    const project = nodeById.get(projectId);
    if (project !== undefined) {
      positions.set(project.id, { x: 0, y: 0 });
      boundsByNodeId.set(project.id, estimateLeafBounds(project, 'architecture'));
    }
  }
  return { positions, boundsByNodeId };
}

function orderClustersByDependencies(
  roots: readonly GraphNode[],
  edgeWeights: ReadonlyMap<string, ReadonlyMap<string, number>>,
): GraphNode[] {
  const rootById = new Map(roots.map((root) => [root.id, root]));
  const remaining = new Set(rootById.keys());
  const scores = new Map<string, number>();
  for (const root of roots) {
    scores.set(
      root.id,
      [...(edgeWeights.get(root.id)?.values() ?? [])].reduce((total, weight) => total + weight, 0),
    );
  }
  const seeds = [...rootById.keys()].sort(
    (leftId, rightId) =>
      (scores.get(rightId) ?? 0) - (scores.get(leftId) ?? 0) ||
      compareNodes(rootById.get(leftId)!, rootById.get(rightId)!),
  );
  const order: GraphNode[] = [];
  for (const seedId of seeds) {
    if (!remaining.has(seedId)) {
      continue;
    }
    let currentId: string | undefined = seedId;
    while (currentId !== undefined && remaining.has(currentId)) {
      const root = rootById.get(currentId);
      if (root !== undefined) {
        order.push(root);
      }
      remaining.delete(currentId);
      const neighbors = [...(edgeWeights.get(currentId) ?? [])]
        .filter(([neighborId]) => remaining.has(neighborId))
        .sort(
          ([leftId, leftWeight], [rightId, rightWeight]) =>
            rightWeight - leftWeight ||
            (scores.get(rightId) ?? 0) - (scores.get(leftId) ?? 0) ||
            compareNodes(rootById.get(leftId)!, rootById.get(rightId)!),
        );
      currentId = neighbors[0]?.[0];
    }
  }
  return order;
}

function flatGridPositions(nodes: readonly GraphNode[]): PositionedLayout {
  const positions = new Map<string, GraphPoint>();
  const boundsByNodeId = new Map<string, GraphBounds>();
  const groups = new Map<GraphNodeType, GraphNode[]>();
  for (const node of nodes) {
    const group = groups.get(node.type) ?? [];
    group.push(node);
    groups.set(node.type, group);
  }

  let top = 0;
  for (const type of [...groups.keys()].sort(compareText)) {
    const group = (groups.get(type) ?? []).sort(compareNodes);
    const columns = Math.max(1, Math.ceil(Math.sqrt(group.length)));
    const rows = Math.ceil(group.length / columns);
    const columnWidths = Array.from({ length: columns }, () => 0);
    const rowHeights = Array.from({ length: rows }, () => 0);
    group.forEach((node, index) => {
      const box = estimateLeafBounds(node, 'architecture');
      const column = index % columns;
      const row = Math.floor(index / columns);
      columnWidths[column] = Math.max(columnWidths[column] ?? 0, box.width);
      rowHeights[row] = Math.max(rowHeights[row] ?? 0, box.height);
    });
    const width =
      columnWidths.reduce((total, value) => total + value, 0) + Math.max(0, columns - 1) * 110;
    const height =
      rowHeights.reduce((total, value) => total + value, 0) + Math.max(0, rows - 1) * 86;
    const columnStarts: number[] = [];
    const rowStarts: number[] = [];
    let cursorX = -width / 2;
    for (const columnWidth of columnWidths) {
      columnStarts.push(cursorX);
      cursorX += columnWidth + 110;
    }
    let cursorY = top;
    for (const rowHeight of rowHeights) {
      rowStarts.push(cursorY);
      cursorY += rowHeight + 86;
    }
    group.forEach((node, index) => {
      const box = estimateLeafBounds(node, 'architecture');
      const column = index % columns;
      const row = Math.floor(index / columns);
      const point = {
        x: (columnStarts[column] ?? 0) + (columnWidths[column] ?? box.width) / 2,
        y: (rowStarts[row] ?? top) + (rowHeights[row] ?? box.height) / 2,
      };
      positions.set(node.id, point);
      boundsByNodeId.set(node.id, { ...point, width: box.width, height: box.height });
    });
    top += height + 150;
  }
  return { positions, boundsByNodeId };
}

function dependencyPositions(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
): PositionedLayout {
  const files = nodes.filter((node) => node.type === 'file').sort(compareNodes);
  if (files.length === 0) {
    return flatGridPositions(nodes);
  }
  const fileById = new Map(files.map((node) => [node.id, node]));
  const fileIds = new Set(files.map((node) => node.id));
  const adjacency = new Map<string, Set<string>>(files.map((node) => [node.id, new Set()]));
  const reverseAdjacency = new Map<string, Set<string>>(files.map((node) => [node.id, new Set()]));
  for (const edge of edges) {
    if (edge.type !== 'imports' || !fileIds.has(edge.sourceId) || !fileIds.has(edge.targetId)) {
      continue;
    }
    adjacency.get(edge.sourceId)?.add(edge.targetId);
    reverseAdjacency.get(edge.targetId)?.add(edge.sourceId);
  }

  const finishOrder = iterativeFinishOrder(files, adjacency);
  const componentByNodeId = new Map<string, number>();
  const components: GraphNode[][] = [];
  for (let index = finishOrder.length - 1; index >= 0; index -= 1) {
    const startId = finishOrder[index];
    if (startId === undefined || componentByNodeId.has(startId)) {
      continue;
    }
    const componentIndex = components.length;
    const members: GraphNode[] = [];
    const stack = [startId];
    componentByNodeId.set(startId, componentIndex);
    while (stack.length > 0) {
      const currentId = stack.pop();
      if (currentId === undefined) {
        continue;
      }
      const current = fileById.get(currentId);
      if (current !== undefined) {
        members.push(current);
      }
      const neighbors = [...(reverseAdjacency.get(currentId) ?? [])].sort(compareText).reverse();
      for (const neighborId of neighbors) {
        if (!componentByNodeId.has(neighborId)) {
          componentByNodeId.set(neighborId, componentIndex);
          stack.push(neighborId);
        }
      }
    }
    members.sort(compareNodes);
    components.push(members);
  }

  const dag = components.map(() => new Set<number>());
  const indegree = components.map(() => 0);
  for (const [sourceId, targets] of adjacency) {
    const sourceComponent = componentByNodeId.get(sourceId);
    if (sourceComponent === undefined) {
      continue;
    }
    for (const targetId of targets) {
      const targetComponent = componentByNodeId.get(targetId);
      if (
        targetComponent === undefined ||
        targetComponent === sourceComponent ||
        dag[sourceComponent]?.has(targetComponent)
      ) {
        continue;
      }
      dag[sourceComponent]?.add(targetComponent);
      indegree[targetComponent] = (indegree[targetComponent] ?? 0) + 1;
    }
  }

  const componentKeys = components.map((component) => component[0]?.id ?? '');
  const queue = components
    .map((_, index) => index)
    .filter((index) => indegree[index] === 0)
    .sort((left, right) => compareText(componentKeys[left] ?? '', componentKeys[right] ?? ''));
  const depth = components.map(() => 0);
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const source = queue[cursor];
    if (source === undefined) {
      continue;
    }
    const targets = [...(dag[source] ?? [])].sort((left, right) =>
      compareText(componentKeys[left] ?? '', componentKeys[right] ?? ''),
    );
    for (const target of targets) {
      depth[target] = Math.max(depth[target] ?? 0, (depth[source] ?? 0) + 1);
      indegree[target] = (indegree[target] ?? 0) - 1;
      if (indegree[target] === 0) {
        queue.push(target);
      }
    }
  }

  const weakAdjacency = components.map(() => new Set<number>());
  for (let source = 0; source < dag.length; source += 1) {
    for (const target of dag[source] ?? []) {
      weakAdjacency[source]?.add(target);
      weakAdjacency[target]?.add(source);
    }
  }
  const weakComponents: number[][] = [];
  const visitedComponents = new Set<number>();
  const orderedComponentIds = components
    .map((_, index) => index)
    .sort((left, right) => compareText(componentKeys[left] ?? '', componentKeys[right] ?? ''));
  for (const start of orderedComponentIds) {
    if (visitedComponents.has(start)) {
      continue;
    }
    const group: number[] = [];
    const stack = [start];
    visitedComponents.add(start);
    while (stack.length > 0) {
      const current = stack.pop();
      if (current === undefined) {
        continue;
      }
      group.push(current);
      const neighbors = [...(weakAdjacency[current] ?? [])]
        .sort((left, right) => compareText(componentKeys[left] ?? '', componentKeys[right] ?? ''))
        .reverse();
      for (const neighbor of neighbors) {
        if (!visitedComponents.has(neighbor)) {
          visitedComponents.add(neighbor);
          stack.push(neighbor);
        }
      }
    }
    group.sort((left, right) => {
      return (
        (depth[left] ?? 0) - (depth[right] ?? 0) ||
        compareText(componentKeys[left] ?? '', componentKeys[right] ?? '')
      );
    });
    weakComponents.push(group);
  }

  const componentLayouts = weakComponents
    .map((componentIds) => layoutDependencyComponent(componentIds, components, depth, fileById))
    .sort((left, right) => compareText(left.key, right.key));
  const componentPack = packComponentLayouts(
    componentLayouts,
    DEPENDENCY_COMPONENT_GAP_X,
    DEPENDENCY_COMPONENT_GAP_Y,
  );
  const positions = new Map<string, GraphPoint>();
  const boundsByNodeId = new Map<string, GraphBounds>();
  for (const component of componentLayouts) {
    const origin = componentPack.offsets.get(component.key);
    if (origin === undefined) {
      continue;
    }
    for (const [nodeId, offset] of component.positions) {
      const point = { x: origin.x + offset.x, y: origin.y + offset.y };
      positions.set(nodeId, point);
      const node = fileById.get(nodeId);
      if (node !== undefined) {
        const box = estimateLeafBounds(node, 'dependencies');
        boundsByNodeId.set(nodeId, { ...point, width: box.width, height: box.height });
      }
    }
  }

  const otherNodes = nodes.filter((node) => node.type !== 'file');
  if (otherNodes.length > 0) {
    const otherLayout = flatGridPositions(otherNodes);
    const bottom = boundsForNodes(files, boundsByNodeId, positions);
    for (const [id, point] of otherLayout.positions) {
      const moved = { x: point.x, y: point.y + bottom.y + bottom.height / 2 + 220 };
      positions.set(id, moved);
      const box = otherLayout.boundsByNodeId.get(id);
      if (box !== undefined) {
        boundsByNodeId.set(id, { ...moved, width: box.width, height: box.height });
      }
    }
  }

  return { positions, boundsByNodeId };
}

function iterativeFinishOrder(
  nodes: readonly GraphNode[],
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  const visited = new Set<string>();
  const finishOrder: string[] = [];
  for (const node of nodes) {
    if (visited.has(node.id)) {
      continue;
    }
    visited.add(node.id);
    const stack: Array<{
      readonly id: string;
      readonly neighbors: readonly string[];
      index: number;
    }> = [
      {
        id: node.id,
        neighbors: [...(adjacency.get(node.id) ?? [])].sort(compareText),
        index: 0,
      },
    ];
    while (stack.length > 0) {
      const frame = stack.at(-1);
      if (frame === undefined) {
        break;
      }
      const neighborId = frame.neighbors[frame.index];
      if (neighborId !== undefined) {
        frame.index += 1;
        if (!visited.has(neighborId)) {
          visited.add(neighborId);
          stack.push({
            id: neighborId,
            neighbors: [...(adjacency.get(neighborId) ?? [])].sort(compareText),
            index: 0,
          });
        }
        continue;
      }
      finishOrder.push(frame.id);
      stack.pop();
    }
  }
  return finishOrder;
}

function layoutDependencyComponent(
  componentIds: readonly number[],
  stronglyConnected: readonly (readonly GraphNode[])[],
  depthByComponent: readonly number[],
  nodeById: ReadonlyMap<string, GraphNode>,
): ComponentLayout {
  const layers = new Map<number, number[]>();
  for (const componentId of componentIds) {
    const level = depthByComponent[componentId] ?? 0;
    const layer = layers.get(level) ?? [];
    layer.push(componentId);
    layers.set(level, layer);
  }
  const orderedLayers = [...layers.entries()].sort(([left], [right]) => left - right);
  const layerLayouts = orderedLayers.map(([level, ids]) => {
    const sccLayouts = ids
      .map((id) => layoutStrongComponent(stronglyConnected[id] ?? [], nodeById))
      .sort((left, right) => compareText(left.key, right.key));
    const width = Math.max(1, ...sccLayouts.map((layout) => layout.width));
    const height =
      sccLayouts.reduce((total, layout) => total + layout.height, 0) +
      Math.max(0, sccLayouts.length - 1) * 90;
    return { level, layouts: sccLayouts, width, height };
  });
  const totalWidth =
    layerLayouts.reduce((total, layer) => total + layer.width, 0) +
    Math.max(0, layerLayouts.length - 1) * DEPENDENCY_LAYER_GAP_X;
  const totalHeight = Math.max(1, ...layerLayouts.map((layer) => layer.height));
  const positions = new Map<string, GraphPoint>();
  let layerX = -totalWidth / 2;
  for (const layer of layerLayouts) {
    const layerCenterX = layerX + layer.width / 2;
    let sccY = -layer.height / 2;
    for (const layout of layer.layouts) {
      const centerY = sccY + layout.height / 2;
      for (const [nodeId, offset] of layout.positions) {
        positions.set(nodeId, { x: layerCenterX + offset.x, y: centerY + offset.y });
      }
      sccY += layout.height + 90;
    }
    layerX += layer.width + DEPENDENCY_LAYER_GAP_X;
  }
  const firstNodeId = componentIds
    .map((id) => stronglyConnected[id]?.[0]?.id)
    .filter((id): id is string => id !== undefined)
    .sort(compareText)[0];
  const firstNode = firstNodeId === undefined ? undefined : nodeById.get(firstNodeId);
  return {
    positions,
    offsets: positions,
    width: totalWidth,
    height: totalHeight,
    key: firstNode === undefined ? '' : nodePath(firstNode),
  };
}

function layoutStrongComponent(
  members: readonly GraphNode[],
  nodeById: ReadonlyMap<string, GraphNode>,
): ComponentLayout {
  const ordered = [...members].sort(compareNodes);
  const boxes = new Map<string, GraphBounds>();
  for (const node of ordered) {
    boxes.set(node.id, estimateLeafBounds(node, 'dependencies'));
  }
  const packed = packNodes(ordered, boxes, 48, 42);
  const padding = ordered.length > 1 ? 32 : 0;
  const positions = new Map<string, GraphPoint>();
  for (const node of ordered) {
    const point = packed.offsets.get(node.id);
    if (point !== undefined) {
      positions.set(node.id, point);
    }
  }
  const firstNode = ordered[0] ?? nodeById.get('');
  return {
    positions,
    offsets: positions,
    width: packed.width + padding * 2,
    height: packed.height + padding * 2,
    key: firstNode === undefined ? '' : nodePath(firstNode),
  };
}

function packComponentLayouts(
  components: readonly ComponentLayout[],
  gapX: number,
  gapY: number,
): PackedLayout {
  if (components.length === 0) {
    return { offsets: new Map(), width: 0, height: 0 };
  }
  const columns = Math.max(1, Math.ceil(Math.sqrt(components.length)));
  const rows = Math.ceil(components.length / columns);
  const columnWidths = Array.from({ length: columns }, () => 0);
  const rowHeights = Array.from({ length: rows }, () => 0);
  components.forEach((component, index) => {
    const column = index % columns;
    const row = Math.floor(index / columns);
    columnWidths[column] = Math.max(columnWidths[column] ?? 0, component.width);
    rowHeights[row] = Math.max(rowHeights[row] ?? 0, component.height);
  });
  const width = columnWidths.reduce((total, value) => total + value, 0) + (columns - 1) * gapX;
  const height = rowHeights.reduce((total, value) => total + value, 0) + (rows - 1) * gapY;
  const columnStarts: number[] = [];
  const rowStarts: number[] = [];
  let x = -width / 2;
  for (const columnWidth of columnWidths) {
    columnStarts.push(x);
    x += columnWidth + gapX;
  }
  let y = -height / 2;
  for (const rowHeight of rowHeights) {
    rowStarts.push(y);
    y += rowHeight + gapY;
  }
  const offsets = new Map<string, GraphPoint>();
  components.forEach((component, index) => {
    const column = index % columns;
    const row = Math.floor(index / columns);
    offsets.set(component.key, {
      x: (columnStarts[column] ?? 0) + (columnWidths[column] ?? component.width) / 2,
      y: (rowStarts[row] ?? 0) + (rowHeights[row] ?? component.height) / 2,
    });
  });
  return { offsets, width, height };
}

function estimateLeafBounds(
  node: GraphNode,
  labelMode: 'architecture' | 'dependencies',
): GraphBounds {
  const size = nodeSize(node.type);
  const name =
    labelMode === 'dependencies' && node.type === 'file'
      ? (node.relativePath ?? node.name)
      : node.name;
  const labelWidth = Math.min(MAX_LABEL_WIDTH, Math.max(30, name.length * 7.2));
  const width = Math.max(size, labelWidth) + 16;
  const height = size + 34;
  return { x: 0, y: 0, width, height };
}

function nodeSize(type: GraphNodeType): number {
  switch (type) {
    case 'project':
      return 48;
    case 'folder':
      return 38;
    case 'file':
      return 30;
    default:
      return 26;
  }
}

function boundsForNodes(
  nodes: readonly GraphNode[],
  boundsByNodeId: ReadonlyMap<string, GraphBounds>,
  positions: ReadonlyMap<string, GraphPoint>,
): GraphBounds {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const node of nodes) {
    const position = positions.get(node.id);
    const bounds = boundsByNodeId.get(node.id);
    if (position === undefined) {
      continue;
    }
    const width = bounds?.width ?? estimateLeafBounds(node, 'architecture').width;
    const height = bounds?.height ?? estimateLeafBounds(node, 'architecture').height;
    minX = Math.min(minX, position.x - width / 2);
    minY = Math.min(minY, position.y - height / 2);
    maxX = Math.max(maxX, position.x + width / 2);
    maxY = Math.max(maxY, position.y + height / 2);
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  return { x: (minX + maxX) / 2, y: (minY + maxY) / 2, width: maxX - minX, height: maxY - minY };
}

function appendSiblingOverlaps(
  ids: readonly string[],
  boundsByNodeId: ReadonlyMap<string, GraphBounds>,
  output: string[],
  groupId: string,
): void {
  if (ids.length > DIAGNOSTIC_NODE_LIMIT) {
    return;
  }
  const ordered = ids
    .map((id) => ({ id, bounds: boundsByNodeId.get(id) }))
    .filter(
      (item): item is { readonly id: string; readonly bounds: GraphBounds } =>
        item.bounds !== undefined,
    )
    .sort(
      (left, right) =>
        left.bounds.x - left.bounds.width / 2 - (right.bounds.x - right.bounds.width / 2),
    );
  const active: typeof ordered = [];
  for (const item of ordered) {
    const minX = item.bounds.x - item.bounds.width / 2;
    for (let index = active.length - 1; index >= 0; index -= 1) {
      const candidate = active[index];
      if (candidate === undefined || candidate.bounds.x + candidate.bounds.width / 2 <= minX) {
        active.splice(index, 1);
      }
    }
    for (const candidate of active) {
      if (boundsOverlap(item.bounds, candidate.bounds)) {
        output.push(`${groupId}: ${candidate.id} overlaps ${item.id}`);
      }
    }
    active.push(item);
  }
}

function countLabelCollisions(
  nodes: readonly GraphNode[],
  plan: GraphLayoutPlan,
  nodeById: ReadonlyMap<string, GraphNode>,
): number {
  const labelRects = nodes
    .map((node) => {
      const point = plan.positions.get(node.id);
      const nodeBounds = plan.boundsByNodeId.get(node.id);
      if (point === undefined) {
        return null;
      }
      const width = Math.min(MAX_LABEL_WIDTH, Math.max(30, node.name.length * 7.2));
      const isCompound = plan.parentByNodeId.get(node.id) !== undefined && node.type !== 'project';
      const centerY =
        isCompound && nodeBounds !== undefined
          ? nodeBounds.y - nodeBounds.height / 2 + 22
          : point.y + nodeSize(node.type) / 2 + 15;
      return {
        nodeId: node.id,
        parentId: plan.parentByNodeId.get(node.id) ?? '',
        bounds: { x: point.x, y: centerY, width, height: 18 },
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .sort(
      (left, right) =>
        left.bounds.x - left.bounds.width / 2 - (right.bounds.x - right.bounds.width / 2),
    );
  let collisions = 0;
  const active: typeof labelRects = [];
  for (const item of labelRects) {
    const minX = item.bounds.x - item.bounds.width / 2;
    for (let index = active.length - 1; index >= 0; index -= 1) {
      const candidate = active[index];
      if (candidate === undefined || candidate.bounds.x + candidate.bounds.width / 2 <= minX) {
        active.splice(index, 1);
      }
    }
    for (const candidate of active) {
      if (
        !isAncestor(candidate.nodeId, item.nodeId, plan.parentByNodeId) &&
        !isAncestor(item.nodeId, candidate.nodeId, plan.parentByNodeId) &&
        boundsOverlap(item.bounds, candidate.bounds)
      ) {
        collisions += 1;
      }
    }
    active.push(item);
  }
  void nodeById;
  return collisions;
}

function isAncestor(
  possibleAncestorId: string,
  nodeId: string,
  parentByNodeId: ReadonlyMap<string, string>,
): boolean {
  let parentId = parentByNodeId.get(nodeId);
  while (parentId !== undefined) {
    if (parentId === possibleAncestorId) {
      return true;
    }
    parentId = parentByNodeId.get(parentId);
  }
  return false;
}

function countApproximateEdgeCrossings(
  edges: readonly GraphEdge[],
  positions: ReadonlyMap<string, GraphPoint>,
): number {
  let crossings = 0;
  for (let firstIndex = 0; firstIndex < edges.length; firstIndex += 1) {
    const first = edges[firstIndex];
    if (first === undefined || first.sourceId === first.targetId) {
      continue;
    }
    const firstStart = positions.get(first.sourceId);
    const firstEnd = positions.get(first.targetId);
    if (firstStart === undefined || firstEnd === undefined) {
      continue;
    }
    for (let secondIndex = firstIndex + 1; secondIndex < edges.length; secondIndex += 1) {
      const second = edges[secondIndex];
      if (
        second === undefined ||
        second.sourceId === second.targetId ||
        first.sourceId === second.sourceId ||
        first.sourceId === second.targetId ||
        first.targetId === second.sourceId ||
        first.targetId === second.targetId
      ) {
        continue;
      }
      const secondStart = positions.get(second.sourceId);
      const secondEnd = positions.get(second.targetId);
      if (
        secondStart !== undefined &&
        secondEnd !== undefined &&
        segmentsIntersect(firstStart, firstEnd, secondStart, secondEnd)
      ) {
        crossings += 1;
      }
    }
  }
  return crossings;
}

function segmentsIntersect(a: GraphPoint, b: GraphPoint, c: GraphPoint, d: GraphPoint): boolean {
  const orientation = (p: GraphPoint, q: GraphPoint, r: GraphPoint): number =>
    (q.y - p.y) * (r.x - q.x) - (q.x - p.x) * (r.y - q.y);
  const onSegment = (p: GraphPoint, q: GraphPoint, r: GraphPoint): boolean =>
    q.x <= Math.max(p.x, r.x) &&
    q.x >= Math.min(p.x, r.x) &&
    q.y <= Math.max(p.y, r.y) &&
    q.y >= Math.min(p.y, r.y);
  const o1 = orientation(a, b, c);
  const o2 = orientation(a, b, d);
  const o3 = orientation(c, d, a);
  const o4 = orientation(c, d, b);
  if (o1 !== o2 && o3 !== o4) {
    return true;
  }
  return (
    (o1 === 0 && onSegment(a, c, b)) ||
    (o2 === 0 && onSegment(a, d, b)) ||
    (o3 === 0 && onSegment(c, a, d)) ||
    (o4 === 0 && onSegment(c, b, d))
  );
}

function boundsOverlap(left: GraphBounds, right: GraphBounds): boolean {
  return (
    Math.abs(left.x - right.x) * 2 < left.width + right.width - 0.5 &&
    Math.abs(left.y - right.y) * 2 < left.height + right.height - 0.5
  );
}

function containsBounds(parent: GraphBounds, child: GraphBounds): boolean {
  const epsilon = 1;
  return (
    parent.x - parent.width / 2 <= child.x - child.width / 2 + epsilon &&
    parent.x + parent.width / 2 >= child.x + child.width / 2 - epsilon &&
    parent.y - parent.height / 2 <= child.y - child.height / 2 + epsilon &&
    parent.y + parent.height / 2 >= child.y + child.height / 2 - epsilon
  );
}

function nodePath(node: GraphNode | undefined): string {
  return node?.relativePath ?? node?.filePath ?? node?.name ?? '';
}

function compareNodes(left: GraphNode, right: GraphNode): number {
  return (
    compareText(nodePath(left), nodePath(right)) ||
    compareText(left.type, right.type) ||
    compareText(left.name, right.name) ||
    compareText(left.id, right.id)
  );
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
