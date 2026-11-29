import {
  Component,
  computed,
  ElementRef,
  InjectionToken,
  NgZone,
  ViewChild,
  inject,
  input,
  signal,
} from '@angular/core';
import type { AfterViewInit, OnDestroy } from '@angular/core';
import cytoscape from 'cytoscape';
import {
  GRAPH_MAX_NEIGHBORHOOD_DEPTH,
  GRAPH_MAX_NEIGHBORHOOD_NODES,
  graphNodeQuerySchema,
  type GraphEdge,
  type GraphEdgeType,
  type GraphNeighborhoodQuery,
  type GraphNeighborhoodResult,
  type GraphNode,
  type GraphNodeQuery,
  type GraphNodeType,
  type GraphSummary,
} from '@repolens/shared';
import { GraphService } from '../services/graph.service';
import { ProjectService, RendererServiceError } from '../services/project.service';

export const GRAPH_NODE_TYPES: readonly GraphNodeType[] = [
  'project',
  'folder',
  'file',
  'component',
  'service',
  'class',
  'function',
  'interface',
  'api-route',
  'database-model',
];

export const GRAPH_EDGE_TYPES: readonly GraphEdgeType[] = [
  'contains',
  'imports',
  'exports',
  'calls',
  'implements',
  'extends',
  'api-call',
  'uses-model',
];

export const GRAPH_LAYOUTS = [
  'architecture',
  'dependencies',
  'services',
  'components',
  'supported-flow',
] as const;

const SEARCH_PAGE_SIZE = 100;
const MAX_SEARCH_SCENE_NODES = 600;
const MAX_VIEW_HISTORY = 10;
const INITIAL_NEIGHBORHOOD_LIMIT = 180;
const DEFAULT_NEIGHBORHOOD_DEPTH = 2;
const SEARCH_DEBOUNCE_MS = 260;

export type CytoscapeFactory = (options: cytoscape.CytoscapeOptions) => cytoscape.Core;
type ExplorerStatus = 'loading' | 'success' | 'empty' | 'error';
type ExplorerMode = 'overview' | 'neighborhood' | 'search' | 'category';
type NeighborhoodDirection = NonNullable<GraphNeighborhoodQuery['direction']>;
type GraphLayout = (typeof GRAPH_LAYOUTS)[number];
type ResultMode = Extract<ExplorerMode, 'search' | 'category'>;

export const CYTOSCAPE_FACTORY = new InjectionToken<CytoscapeFactory>(
  'RepoLens Cytoscape factory',
  {
    factory: () => cytoscape,
  },
);

export interface CytoscapeElementBundle {
  readonly elements: cytoscape.ElementDefinition[];
  readonly nodeElementIdByGraphId: ReadonlyMap<string, string>;
  readonly edgeElementIdByGraphId: ReadonlyMap<string, string>;
}

interface GraphViewSnapshot {
  readonly mode: ExplorerMode;
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
  readonly selectedNodeId: string | null;
  readonly selectedEdgeId: string | null;
  readonly searchResults: readonly GraphNode[];
  readonly searchTotal: number;
  readonly searchLoaded: number;
  readonly searchHasMore: boolean;
  readonly activeSearchQuery: GraphNodeQuery | null;
  readonly activeCategory: GraphNodeType | null;
  readonly neighborhoodNodesTruncated: boolean;
  readonly neighborhoodEdgesTruncated: boolean;
}

interface RelationshipDetail {
  readonly edge: GraphEdge;
  readonly direction: 'outgoing' | 'incoming';
  readonly otherNode: GraphNode;
}

/**
 * Bounded Cytoscape view of validated Graphology DTOs. The main process remains authoritative;
 * this renderer never receives a Graphology object or creates graph entities from filenames.
 */
@Component({
  selector: 'app-graph-visualization',
  standalone: true,
  templateUrl: './graph-visualization.component.html',
  styleUrl: './graph-visualization.component.scss',
})
export class GraphVisualizationComponent implements AfterViewInit, OnDestroy {
  readonly projectId = input.required<string>();
  readonly summary = input.required<GraphSummary>();

  readonly nodeTypes = GRAPH_NODE_TYPES;
  readonly edgeTypes = GRAPH_EDGE_TYPES;
  readonly layouts = GRAPH_LAYOUTS;
  readonly semanticExplorerTypes = ['service', 'component', 'interface'] as const;
  readonly neighborhoodNodeLimit = GRAPH_MAX_NEIGHBORHOOD_NODES;
  readonly neighborhoodDepthLimit = GRAPH_MAX_NEIGHBORHOOD_DEPTH;
  readonly status = signal<ExplorerStatus>('loading');
  readonly mode = signal<ExplorerMode>('overview');
  readonly nodes = signal<readonly GraphNode[]>([]);
  readonly edges = signal<readonly GraphEdge[]>([]);
  readonly searchResults = signal<readonly GraphNode[]>([]);
  readonly selectedNode = signal<GraphNode | null>(null);
  readonly selectedEdge = signal<GraphEdge | null>(null);
  readonly hoveredNode = signal<GraphNode | null>(null);
  readonly queryError = signal('');
  readonly neighborhoodLoading = signal(false);
  readonly searchLoading = signal(false);
  readonly searchText = signal('');
  readonly searchPath = signal('');
  readonly categorySearch = signal('');
  readonly activeCategory = signal<GraphNodeType | null>(null);
  readonly searchTotal = signal(0);
  readonly searchLoaded = signal(0);
  readonly searchHasMore = signal(false);
  readonly nodeTypeFilters = signal<readonly GraphNodeType[]>([...GRAPH_NODE_TYPES]);
  readonly edgeTypeFilters = signal<readonly GraphEdgeType[]>([...GRAPH_EDGE_TYPES]);
  readonly neighborhoodDepth = signal(DEFAULT_NEIGHBORHOOD_DEPTH);
  readonly neighborhoodDirection = signal<NeighborhoodDirection>('both');
  readonly neighborhoodNodesTruncated = signal(false);
  readonly neighborhoodEdgesTruncated = signal(false);
  readonly showAllLabels = signal(false);
  readonly neighborhoodOnly = signal(false);
  readonly layoutMode = signal<GraphLayout>('architecture');
  readonly viewHistory = signal<readonly GraphViewSnapshot[]>([]);
  readonly canCollapse = computed(() => this.viewHistory().length > 0);
  readonly inspectorNodes = signal<readonly GraphNode[]>([]);
  readonly inspectorEdges = signal<readonly GraphEdge[]>([]);
  readonly inspectorLoading = signal(false);
  readonly inspectorError = signal('');
  readonly inspectorRelationshipsTruncated = signal(false);
  readonly sourceFileLoading = signal(false);
  readonly sourceFileError = signal('');
  readonly nodeCategoryCounts = computed(() => {
    const counts = new Map(
      this.summary().metrics.nodesByType.map(({ type, count }) => [type, count]),
    );
    return GRAPH_NODE_TYPES.map((type) => ({ type, count: counts.get(type) ?? 0 }));
  });
  readonly filteredNodeCategoryCounts = computed(() => {
    const term = this.categorySearch().trim().toLocaleLowerCase('en-US');
    return this.nodeCategoryCounts().filter(
      ({ type }) => term.length === 0 || type.replaceAll('-', ' ').includes(term),
    );
  });
  readonly relationshipCounts = computed(() => {
    const counts = new Map(
      this.summary().metrics.edgesByType.map(({ type, count }) => [type, count]),
    );
    return GRAPH_EDGE_TYPES.map((type) => ({ type, count: counts.get(type) ?? 0 }));
  });

  @ViewChild('graphCanvas', { static: true })
  private graphCanvas!: ElementRef<HTMLDivElement>;

  private readonly graphService = inject(GraphService);
  private readonly projectService = inject(ProjectService);
  private readonly cytoscapeFactory = inject(CYTOSCAPE_FACTORY);
  private readonly zone = inject(NgZone);
  private cy: cytoscape.Core | null = null;
  private nodeElementIdByGraphId = new Map<string, string>();
  private edgeElementIdByGraphId = new Map<string, string>();
  private resizeObserver: ResizeObserver | null = null;
  private layoutTimer: number | null = null;
  private searchTimer: number | null = null;
  private destroyed = false;
  private searchRevision = 0;
  private neighborhoodRevision = 0;
  private inspectionRevision = 0;
  private activeSearchQuery: GraphNodeQuery | null = null;

  ngAfterViewInit(): void {
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.cy?.resize());
      this.resizeObserver.observe(this.graphCanvas.nativeElement);
    }
    void this.loadOverview();
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.searchRevision += 1;
    this.neighborhoodRevision += 1;
    this.inspectionRevision += 1;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.clearScheduledSearch();
    if (this.layoutTimer !== null) {
      window.clearTimeout(this.layoutTimer);
      this.layoutTimer = null;
    }
    this.destroyCytoscape();
  }

  async loadOverview(): Promise<void> {
    this.clearScheduledSearch();
    const projectId = this.projectId();
    if (projectId.length === 0) {
      this.setError('A project ID is required to load its architecture graph.');
      return;
    }
    this.viewHistory.set([]);
    this.searchResults.set([]);
    this.activeCategory.set(null);
    this.activeSearchQuery = null;
    await this.loadNeighborhood(`project:${projectId}`, 'overview', {
      depth: DEFAULT_NEIGHBORHOOD_DEPTH,
      direction: 'both',
      limit: INITIAL_NEIGHBORHOOD_LIMIT,
    });
  }

  async returnToOverview(): Promise<void> {
    this.viewHistory.set([]);
    this.searchResults.set([]);
    this.activeCategory.set(null);
    this.activeSearchQuery = null;
    await this.loadOverview();
  }

  async retryLoad(): Promise<void> {
    if (this.mode() === 'search') {
      await this.searchGraph();
      return;
    }
    if (this.mode() === 'category' && this.activeCategory() !== null) {
      await this.exploreCategory(this.activeCategory()!);
      return;
    }
    if (this.mode() === 'neighborhood' && this.selectedNode() !== null) {
      await this.exploreSelectedNode();
      return;
    }
    await this.loadOverview();
  }

  scheduleSearch(): void {
    this.clearScheduledSearch();
    this.searchTimer = window.setTimeout(() => {
      this.searchTimer = null;
      void this.searchGraph();
    }, SEARCH_DEBOUNCE_MS);
  }

  private clearScheduledSearch(): void {
    if (this.searchTimer !== null) {
      window.clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
  }

  async searchGraph(event?: Event): Promise<void> {
    event?.preventDefault();
    const search = this.searchText().trim();
    const pathPrefix = this.searchPath().trim();
    await this.loadResultQuery(
      {
        types: [...this.nodeTypeFilters()],
        ...(search.length === 0 ? {} : { search }),
        ...(pathPrefix.length === 0 ? {} : { pathPrefix }),
        limit: SEARCH_PAGE_SIZE,
        offset: 0,
      },
      'search',
    );
  }

  async exploreCategory(type: GraphNodeType): Promise<void> {
    if (this.nodeTypeCount(type) === 0) {
      return;
    }
    if (!this.nodeTypeFilters().includes(type)) {
      this.nodeTypeFilters.update((current) =>
        GRAPH_NODE_TYPES.filter((item) => item === type || current.includes(item)),
      );
    }
    await this.loadResultQuery(
      { types: [type], limit: SEARCH_PAGE_SIZE, offset: 0 },
      'category',
      type,
    );
  }

  async loadMoreSearchResults(): Promise<void> {
    this.neighborhoodRevision += 1;
    this.neighborhoodLoading.set(false);
    const offset = this.searchLoaded();
    const remainingCapacity = MAX_SEARCH_SCENE_NODES - offset;
    const activeQuery = this.activeSearchQuery;
    if (
      !this.searchHasMore() ||
      remainingCapacity <= 0 ||
      this.searchLoading() ||
      activeQuery === null
    ) {
      return;
    }

    const revision = ++this.searchRevision;
    this.searchLoading.set(true);
    this.queryError.set('');
    const parsedQuery = graphNodeQuerySchema.safeParse({
      ...activeQuery,
      limit: Math.min(SEARCH_PAGE_SIZE, remainingCapacity),
      offset,
    });
    if (!parsedQuery.success) {
      this.queryError.set('The current graph filters are invalid. Update them and search again.');
      this.searchLoading.set(false);
      return;
    }

    try {
      const page = await this.graphService.query(this.projectId(), parsedQuery.data);
      if (revision !== this.searchRevision || this.destroyed) {
        return;
      }
      if (page === null) {
        throw new Error('Graph data is no longer available in memory. Generate the graph again.');
      }
      this.validateGraphData(page.nodes, page.edges);
      const mergedScene = this.mergeGraphData(this.nodes(), this.edges(), page.nodes, page.edges);
      const resultNodesById = new Map(this.searchResults().map((node) => [node.id, node]));
      for (const node of page.nodes) {
        resultNodesById.set(node.id, node);
      }
      this.searchResults.set([...resultNodesById.values()]);
      this.searchLoaded.set(offset + page.nodes.length);
      this.searchTotal.set(page.total);
      this.searchHasMore.set(offset + page.nodes.length < page.total);
      this.neighborhoodEdgesTruncated.set(this.neighborhoodEdgesTruncated() || page.edgesTruncated);
      const selectedNodeId = this.selectedNode()?.id ?? null;
      const selectedEdgeId = this.selectedEdge()?.id ?? null;
      this.replaceGraphData(
        mergedScene.nodes,
        mergedScene.edges,
        mergedScene.nodes.length > 0 ? 'success' : 'empty',
      );
      if (selectedNodeId !== null) {
        this.selectNodeById(selectedNodeId);
      } else if (selectedEdgeId !== null) {
        this.selectEdgeById(selectedEdgeId);
      }
    } catch (error) {
      if (revision === this.searchRevision && !this.destroyed) {
        this.queryError.set(
          error instanceof Error ? error.message : 'RepoLens could not load more graph matches.',
        );
      }
    } finally {
      if (revision === this.searchRevision && !this.destroyed) {
        this.searchLoading.set(false);
      }
    }
  }

  async exploreSelectedNode(): Promise<void> {
    const selected = this.selectedNode();
    if (selected === null) {
      return;
    }
    const snapshot = this.captureView();
    const edgeTypes = this.edgeTypeFilters();
    const query: Omit<GraphNeighborhoodQuery, 'nodeId'> = {
      direction: this.neighborhoodDirection(),
      depth: this.neighborhoodDepth(),
      limit: GRAPH_MAX_NEIGHBORHOOD_NODES,
      ...(edgeTypes.length === GRAPH_EDGE_TYPES.length ? {} : { edgeTypes: [...edgeTypes] }),
    };
    await this.loadNeighborhood(selected.id, 'neighborhood', query);
    if (this.mode() === 'neighborhood' && this.selectedNode()?.id === selected.id) {
      this.pushViewSnapshot(snapshot);
    }
  }

  async navigateToSourceFile(node: GraphNode): Promise<void> {
    this.clearScheduledSearch();
    const filePath = this.sourcePathForNode(node);
    if (filePath === null) {
      return;
    }
    const fileNodeId = `file:${filePath}`;
    if (this.nodes().some((candidate) => candidate.id === fileNodeId)) {
      this.selectNodeById(fileNodeId);
      this.focusNode(fileNodeId);
      return;
    }

    const snapshot = this.captureView();
    await this.loadNeighborhood(fileNodeId, 'neighborhood', {
      direction: 'both',
      depth: DEFAULT_NEIGHBORHOOD_DEPTH,
      limit: GRAPH_MAX_NEIGHBORHOOD_NODES,
    });
    if (this.mode() === 'neighborhood' && this.selectedNode()?.id === fileNodeId) {
      this.pushViewSnapshot(snapshot);
    }
  }

  async setNeighborhoodDepth(value: string): Promise<void> {
    const depth = Number(value);
    if (Number.isInteger(depth) && depth >= 1 && depth <= GRAPH_MAX_NEIGHBORHOOD_DEPTH) {
      this.neighborhoodDepth.set(depth);
      if (this.mode() === 'neighborhood' && this.selectedNode() !== null) {
        await this.exploreSelectedNode();
      }
    }
  }

  async setNeighborhoodDirection(value: string): Promise<void> {
    if (value === 'both' || value === 'outgoing' || value === 'incoming') {
      this.neighborhoodDirection.set(value);
      if (this.mode() === 'neighborhood' && this.selectedNode() !== null) {
        await this.exploreSelectedNode();
      }
    }
  }

  toggleNodeType(type: GraphNodeType, checked: boolean): void {
    this.nodeTypeFilters.update((current) => {
      const selected = new Set(current);
      if (checked) {
        selected.add(type);
      } else {
        selected.delete(type);
      }
      return GRAPH_NODE_TYPES.filter((nodeType) => selected.has(nodeType));
    });
    this.applyFilters();
    const activeCategory = this.activeCategory();
    if (
      this.mode() === 'search' ||
      (this.mode() === 'category' &&
        activeCategory !== null &&
        !this.nodeTypeFilters().includes(activeCategory))
    ) {
      void this.searchGraph();
    }
  }

  toggleEdgeType(type: GraphEdgeType, checked: boolean): void {
    this.edgeTypeFilters.update((current) => {
      const selected = new Set(current);
      if (checked) {
        selected.add(type);
      } else {
        selected.delete(type);
      }
      return GRAPH_EDGE_TYPES.filter((edgeType) => selected.has(edgeType));
    });
    this.applyFilters();
  }

  isNodeTypeVisible(type: GraphNodeType): boolean {
    return this.nodeTypeFilters().includes(type);
  }

  isEdgeTypeVisible(type: GraphEdgeType): boolean {
    return this.edgeTypeFilters().includes(type);
  }

  nodeTypeCount(type: GraphNodeType): number {
    return this.summary().metrics.nodesByType.find((entry) => entry.type === type)?.count ?? 0;
  }

  edgeTypeCount(type: GraphEdgeType): number {
    return this.summary().metrics.edgesByType.find((entry) => entry.type === type)?.count ?? 0;
  }

  resetFilters(): void {
    this.nodeTypeFilters.set([...GRAPH_NODE_TYPES]);
    this.edgeTypeFilters.set([...GRAPH_EDGE_TYPES]);
    this.applyFilters();
    if (this.mode() === 'search') {
      void this.searchGraph();
    }
  }

  selectNodeById(graphId: string): void {
    const node = this.findLoadedNode(graphId);
    if (node === null) {
      return;
    }
    this.selectedNode.set(node);
    this.selectedEdge.set(null);
    this.sourceFileError.set('');
    this.highlightNode(graphId);
    this.loadInspectorContext(node);
  }

  selectSearchResult(node: GraphNode): void {
    this.selectNodeById(node.id);
    this.focusNode(node.id);
  }

  selectEdgeById(graphId: string): void {
    const edge = this.edges().find((candidate) => candidate.id === graphId) ?? null;
    if (edge === null) {
      return;
    }
    this.inspectionRevision += 1;
    this.inspectorLoading.set(false);
    this.inspectorError.set('');
    this.inspectorRelationshipsTruncated.set(false);
    this.inspectorNodes.set(this.nodes());
    this.inspectorEdges.set(this.edges().filter((candidate) => candidate.id === graphId));
    this.selectedEdge.set(edge);
    this.selectedNode.set(null);
    this.sourceFileError.set('');
    this.highlightEdge(graphId);
  }

  clearSelection(): void {
    this.inspectionRevision += 1;
    this.inspectorLoading.set(false);
    this.inspectorError.set('');
    this.inspectorNodes.set([]);
    this.inspectorEdges.set([]);
    this.inspectorRelationshipsTruncated.set(false);
    this.selectedNode.set(null);
    this.selectedEdge.set(null);
    this.hoveredNode.set(null);
    this.sourceFileError.set('');
    this.cy?.elements().removeClass('selected neighbor-highlight dimmed outside-neighborhood');
  }

  focusSelected(): void {
    const node = this.selectedNode();
    if (node !== null) {
      this.focusNode(node.id);
      return;
    }
    const edge = this.selectedEdge();
    if (edge !== null) {
      this.focusEdge(edge.id);
    }
  }

  fitGraph(): void {
    const visible = this.visibleElements();
    if (visible !== null && visible.length > 0) {
      this.cy?.fit(visible, 48);
    }
  }

  centerGraph(): void {
    const visible = this.visibleElements();
    if (visible !== null && visible.length > 0) {
      this.cy?.center(visible);
    }
  }

  resetView(): void {
    const cy = this.cy;
    const visible = this.visibleElements();
    if (cy === null || visible === null || visible.length === 0) {
      return;
    }
    cy.zoom(1);
    cy.center(visible);
  }

  zoomBy(factor: number): void {
    const cy = this.cy;
    if (cy === null) {
      return;
    }
    const level = Math.max(cy.minZoom(), Math.min(cy.maxZoom(), cy.zoom() * factor));
    cy.zoom({ level, renderedPosition: { x: cy.width() / 2, y: cy.height() / 2 } });
  }

  setLayout(value: string): void {
    if (GRAPH_LAYOUTS.some((layout) => layout === value)) {
      this.layoutMode.set(value as GraphLayout);
      this.scheduleLayout(true);
    }
  }

  setShowAllLabels(checked: boolean): void {
    this.showAllLabels.set(checked);
    this.cy?.nodes().toggleClass('show-all-labels', checked);
  }

  setNeighborhoodOnly(checked: boolean): void {
    this.neighborhoodOnly.set(checked);
    this.applyNeighborhoodOnly();
  }

  pathForNode(node: GraphNode): string {
    return node.relativePath ?? node.filePath ?? '';
  }

  sourcePathForNode(node: GraphNode): string | null {
    if (node.filePath !== undefined) {
      return node.filePath;
    }
    return node.type === 'file' ? (node.relativePath ?? null) : null;
  }

  displayName(node: GraphNode): string {
    return humanReadableNodeName(node);
  }

  nodeName(graphId: string): string {
    const node = this.findLoadedNode(graphId);
    return node === null ? 'Graph node not loaded' : humanReadableNodeName(node);
  }

  nodeTypeLabel(type: GraphNodeType | GraphEdgeType): string {
    return type
      .split('-')
      .map((part) => part.charAt(0).toLocaleUpperCase('en-US') + part.slice(1))
      .join(' ');
  }

  sourceLocationLabel(location: GraphEdge['sourceLocation'] | GraphNode['location']): string {
    return location === undefined
      ? '—'
      : `${location.filePath}:${location.startLine}:${location.startColumn}`;
  }

  parentNodeFor(node: GraphNode): GraphNode | null {
    const parentId = this.inspectorEdges().find(
      (edge) => edge.type === 'contains' && edge.targetId === node.id,
    )?.sourceId;
    if (parentId === undefined) {
      return null;
    }
    return (
      this.inspectorNodes().find((candidate) => candidate.id === parentId) ??
      this.findLoadedNode(parentId)
    );
  }

  relationshipsForNode(node: GraphNode): readonly RelationshipDetail[] {
    const contextNodes = new Map<string, GraphNode>();
    for (const candidate of [...this.nodes(), ...this.inspectorNodes()]) {
      contextNodes.set(candidate.id, candidate);
    }
    return this.inspectorEdges()
      .filter((edge) => edge.sourceId === node.id || edge.targetId === node.id)
      .map((edge) => {
        const direction = edge.sourceId === node.id ? 'outgoing' : 'incoming';
        const otherId = direction === 'outgoing' ? edge.targetId : edge.sourceId;
        const otherNode = contextNodes.get(otherId);
        return otherNode === undefined ? null : { edge, direction, otherNode };
      })
      .filter((item): item is RelationshipDetail => item !== null);
  }

  retryMessage(): string {
    return this.queryError() || 'RepoLens could not load this graph neighborhood.';
  }

  async revealNodeSource(node: GraphNode): Promise<void> {
    const path = this.sourcePathForNode(node);
    if (path !== null) {
      await this.revealProjectSourcePath(path);
    }
  }

  async revealEdgeSource(edge: GraphEdge): Promise<void> {
    const path = edge.sourceLocation?.filePath;
    if (path !== undefined) {
      await this.revealProjectSourcePath(path);
    }
  }

  private async revealProjectSourcePath(relativePath: string): Promise<void> {
    this.sourceFileLoading.set(true);
    this.sourceFileError.set('');
    try {
      await this.projectService.revealSourceFile(this.projectId(), relativePath);
    } catch (error) {
      this.sourceFileError.set(
        error instanceof RendererServiceError
          ? error.message
          : 'RepoLens could not reveal this source file in the project folder.',
      );
    } finally {
      this.sourceFileLoading.set(false);
    }
  }

  private async loadResultQuery(
    query: GraphNodeQuery,
    mode: ResultMode,
    category: GraphNodeType | null = null,
  ): Promise<void> {
    this.clearScheduledSearch();
    this.neighborhoodRevision += 1;
    this.neighborhoodLoading.set(false);
    const revision = ++this.searchRevision;
    this.searchLoading.set(true);
    this.queryError.set('');
    this.searchHasMore.set(false);
    this.searchTotal.set(0);
    this.searchLoaded.set(0);
    this.searchResults.set([]);
    this.activeCategory.set(category);
    this.viewHistory.set([]);
    const parsedQuery = graphNodeQuerySchema.safeParse(query);
    if (!parsedQuery.success) {
      this.queryError.set(
        'Use a project-relative path without empty, dot, or parent-directory segments, and a search term of at most 256 characters.',
      );
      this.status.set(this.nodes().length > 0 ? 'success' : 'empty');
      this.searchLoading.set(false);
      return;
    }

    this.status.set(this.nodes().length > 0 ? 'success' : 'loading');
    this.mode.set(mode);
    this.activeSearchQuery = parsedQuery.data;
    try {
      const page = await this.graphService.query(this.projectId(), parsedQuery.data);
      if (revision !== this.searchRevision || this.destroyed) {
        return;
      }
      if (page === null) {
        throw new Error('Graph data is no longer available in memory. Generate the graph again.');
      }
      this.validateGraphData(page.nodes, page.edges);
      this.searchTotal.set(page.total);
      this.searchLoaded.set(page.nodes.length);
      this.searchHasMore.set(page.nodes.length < page.total);
      this.neighborhoodNodesTruncated.set(false);
      this.neighborhoodEdgesTruncated.set(page.edgesTruncated);
      this.searchResults.set(page.nodes);
      this.replaceGraphData(page.nodes, page.edges, page.nodes.length > 0 ? 'success' : 'empty');
      if (page.nodes.length > 0) {
        const firstId = page.nodes[0]?.id;
        if (firstId !== undefined) {
          this.selectNodeById(firstId);
          this.focusNode(firstId);
        }
      }
    } catch (error) {
      if (revision === this.searchRevision && !this.destroyed) {
        this.queryError.set(
          error instanceof Error ? error.message : 'RepoLens could not search the graph.',
        );
        this.status.set('error');
      }
    } finally {
      if (revision === this.searchRevision && !this.destroyed) {
        this.searchLoading.set(false);
      }
    }
  }

  private async loadNeighborhood(
    nodeId: string,
    mode: Extract<ExplorerMode, 'overview' | 'neighborhood'>,
    options: Omit<GraphNeighborhoodQuery, 'nodeId'>,
  ): Promise<void> {
    this.clearScheduledSearch();
    this.searchRevision += 1;
    this.searchLoading.set(false);
    const revision = ++this.neighborhoodRevision;
    this.status.set(this.nodes().length > 0 ? 'success' : 'loading');
    this.neighborhoodLoading.set(true);
    this.queryError.set('');
    try {
      const result = await this.graphService.neighborhood(this.projectId(), { nodeId, ...options });
      if (revision !== this.neighborhoodRevision || this.destroyed) {
        return;
      }
      if (result === null) {
        throw new Error('Graph data is no longer available in memory. Generate the graph again.');
      }
      if (
        result.anchorNodeId !== nodeId ||
        result.depth !== options.depth ||
        result.limit !== options.limit
      ) {
        throw new Error(
          'The graph neighborhood response does not match the requested anchor or bounds.',
        );
      }
      this.validateGraphData(result.nodes, result.edges);
      this.mode.set(mode);
      if (mode === 'overview') {
        this.activeCategory.set(null);
        this.searchResults.set([]);
        this.activeSearchQuery = null;
      }
      this.searchHasMore.set(false);
      this.searchLoaded.set(0);
      this.searchTotal.set(0);
      this.neighborhoodNodesTruncated.set(result.nodesTruncated);
      this.neighborhoodEdgesTruncated.set(result.edgesTruncated);
      this.replaceGraphData(
        result.nodes,
        result.edges,
        result.nodes.length > 0 ? 'success' : 'empty',
      );
      this.selectNodeById(result.anchorNodeId);
      this.focusNode(result.anchorNodeId);
    } catch (error) {
      if (revision === this.neighborhoodRevision && !this.destroyed) {
        const message = error instanceof Error ? error.message : 'Unknown graph query failure.';
        this.queryError.set(message);
        if (mode === 'overview' || this.nodes().length === 0) {
          this.status.set('error');
          this.mode.set(mode);
        }
      }
    } finally {
      if (revision === this.neighborhoodRevision && !this.destroyed) {
        this.neighborhoodLoading.set(false);
      }
    }
  }

  private async loadInspectorContext(node: GraphNode): Promise<void> {
    const revision = ++this.inspectionRevision;
    const localEdges = this.edges().filter(
      (edge) => edge.sourceId === node.id || edge.targetId === node.id,
    );
    this.inspectorNodes.set(this.nodes());
    this.inspectorEdges.set(localEdges);
    this.inspectorRelationshipsTruncated.set(false);
    this.inspectorError.set('');
    const parentLoaded =
      node.type === 'project' ||
      localEdges.some((edge) => edge.type === 'contains' && edge.targetId === node.id);
    if (localEdges.length > 0 && parentLoaded) {
      this.inspectorLoading.set(false);
      return;
    }

    this.inspectorLoading.set(true);
    try {
      const result = await this.graphService.neighborhood(this.projectId(), {
        nodeId: node.id,
        direction: 'both',
        depth: 1,
        limit: GRAPH_MAX_NEIGHBORHOOD_NODES,
      });
      if (revision !== this.inspectionRevision || this.destroyed) {
        return;
      }
      if (result === null) {
        throw new Error('Relationship context is no longer available in memory.');
      }
      this.validateInspectionResult(node.id, result);
      this.inspectorNodes.set(result.nodes);
      this.inspectorEdges.set(result.edges);
      this.inspectorRelationshipsTruncated.set(result.edgesTruncated || result.nodesTruncated);
    } catch (error) {
      if (revision === this.inspectionRevision && !this.destroyed) {
        this.inspectorError.set(
          error instanceof Error
            ? error.message
            : 'RepoLens could not load this node’s relationships.',
        );
      }
    } finally {
      if (revision === this.inspectionRevision && !this.destroyed) {
        this.inspectorLoading.set(false);
      }
    }
  }

  private validateInspectionResult(anchorNodeId: string, result: GraphNeighborhoodResult): void {
    if (
      result.anchorNodeId !== anchorNodeId ||
      result.depth !== 1 ||
      result.limit !== GRAPH_MAX_NEIGHBORHOOD_NODES
    ) {
      throw new Error('The relationship response does not match the selected graph node.');
    }
    this.validateGraphData(result.nodes, result.edges);
  }

  private pushViewSnapshot(snapshot: GraphViewSnapshot): void {
    this.viewHistory.update((history) => [...history.slice(-(MAX_VIEW_HISTORY - 1)), snapshot]);
  }

  private captureView(): GraphViewSnapshot {
    return {
      mode: this.mode(),
      nodes: this.nodes(),
      edges: this.edges(),
      selectedNodeId: this.selectedNode()?.id ?? null,
      selectedEdgeId: this.selectedEdge()?.id ?? null,
      searchResults: this.searchResults(),
      searchTotal: this.searchTotal(),
      searchLoaded: this.searchLoaded(),
      searchHasMore: this.searchHasMore(),
      activeSearchQuery: this.activeSearchQuery,
      activeCategory: this.activeCategory(),
      neighborhoodNodesTruncated: this.neighborhoodNodesTruncated(),
      neighborhoodEdgesTruncated: this.neighborhoodEdgesTruncated(),
    };
  }

  collapsePreviousView(): void {
    const history = this.viewHistory();
    const snapshot = history.at(-1);
    if (snapshot === undefined) {
      return;
    }
    this.clearScheduledSearch();
    this.viewHistory.set(history.slice(0, -1));
    this.searchRevision += 1;
    this.neighborhoodRevision += 1;
    this.inspectionRevision += 1;
    this.searchLoading.set(false);
    this.neighborhoodLoading.set(false);
    this.queryError.set('');
    this.mode.set(snapshot.mode);
    this.searchResults.set(snapshot.searchResults);
    this.searchTotal.set(snapshot.searchTotal);
    this.searchLoaded.set(snapshot.searchLoaded);
    this.searchHasMore.set(snapshot.searchHasMore);
    this.activeSearchQuery = snapshot.activeSearchQuery;
    this.activeCategory.set(snapshot.activeCategory);
    this.neighborhoodNodesTruncated.set(snapshot.neighborhoodNodesTruncated);
    this.neighborhoodEdgesTruncated.set(snapshot.neighborhoodEdgesTruncated);
    this.replaceGraphData(
      snapshot.nodes,
      snapshot.edges,
      snapshot.nodes.length > 0 ? 'success' : 'empty',
    );
    if (snapshot.selectedNodeId !== null) {
      this.selectNodeById(snapshot.selectedNodeId);
      this.focusNode(snapshot.selectedNodeId);
    } else if (snapshot.selectedEdgeId !== null) {
      this.selectEdgeById(snapshot.selectedEdgeId);
      this.focusEdge(snapshot.selectedEdgeId);
    }
  }

  private setError(message: string): void {
    this.queryError.set(message);
    this.status.set('error');
  }

  private validateGraphData(nodes: readonly GraphNode[], edges: readonly GraphEdge[]): void {
    const nodeIds = new Set<string>();
    for (const node of nodes) {
      if (node.projectId !== this.projectId() || nodeIds.has(node.id)) {
        throw new Error('The graph response contains duplicate or cross-project nodes.');
      }
      nodeIds.add(node.id);
    }
    const edgeIds = new Set<string>();
    for (const edge of edges) {
      if (
        edge.projectId !== this.projectId() ||
        edgeIds.has(edge.id) ||
        !nodeIds.has(edge.sourceId) ||
        !nodeIds.has(edge.targetId)
      ) {
        throw new Error('The graph response contains an invalid edge reference.');
      }
      edgeIds.add(edge.id);
    }
  }

  private mergeGraphData(
    currentNodes: readonly GraphNode[],
    currentEdges: readonly GraphEdge[],
    addedNodes: readonly GraphNode[],
    addedEdges: readonly GraphEdge[],
  ): { readonly nodes: readonly GraphNode[]; readonly edges: readonly GraphEdge[] } {
    const nodesById = new Map(currentNodes.map((node) => [node.id, node]));
    const edgesById = new Map(currentEdges.map((edge) => [edge.id, edge]));
    for (const node of addedNodes) {
      const existing = nodesById.get(node.id);
      if (existing !== undefined && JSON.stringify(existing) !== JSON.stringify(node)) {
        throw new Error('The same graph node changed while a search was being paged.');
      }
      nodesById.set(node.id, node);
    }
    for (const edge of addedEdges) {
      const existing = edgesById.get(edge.id);
      if (existing !== undefined && JSON.stringify(existing) !== JSON.stringify(edge)) {
        throw new Error('The same graph relationship changed while a search was being paged.');
      }
      edgesById.set(edge.id, edge);
    }
    const nodes = [...nodesById.values()];
    const edges = [...edgesById.values()];
    this.validateGraphData(nodes, edges);
    return { nodes, edges };
  }

  private replaceGraphData(
    nodes: readonly GraphNode[],
    edges: readonly GraphEdge[],
    status: Extract<ExplorerStatus, 'success' | 'empty'>,
  ): void {
    this.inspectionRevision += 1;
    this.destroyCytoscape();
    this.nodes.set(nodes);
    this.edges.set(edges);
    this.selectedNode.set(null);
    this.selectedEdge.set(null);
    this.hoveredNode.set(null);
    this.inspectorNodes.set([]);
    this.inspectorEdges.set([]);
    this.inspectorRelationshipsTruncated.set(false);
    this.inspectorError.set('');
    this.inspectorLoading.set(false);
    this.status.set(status);
    if (nodes.length === 0) {
      return;
    }

    const bundle = createCytoscapeElements(nodes, edges);
    this.nodeElementIdByGraphId = new Map(bundle.nodeElementIdByGraphId);
    this.edgeElementIdByGraphId = new Map(bundle.edgeElementIdByGraphId);
    this.cy = this.cytoscapeFactory({
      container: this.graphCanvas.nativeElement,
      elements: bundle.elements,
      style: createCytoscapeStyles(),
      layout: { name: 'preset' },
      minZoom: 0.08,
      maxZoom: 3,
      userZoomingEnabled: true,
      userPanningEnabled: true,
      autoungrabify: false,
      autounselectify: true,
      boxSelectionEnabled: false,
    });
    this.bindCytoscapeEvents();
    this.applyFilters();
    this.cy.nodes().toggleClass('show-all-labels', this.showAllLabels());
    this.scheduleLayout(true);
  }

  private bindCytoscapeEvents(): void {
    const cy = this.cy;
    if (cy === null) {
      return;
    }
    cy.on('tap', 'node', (event) => {
      const graphId = event.target.data('graphId');
      if (typeof graphId === 'string') {
        this.zone.run(() => this.selectNodeById(graphId));
      }
    });
    cy.on('tap', 'edge', (event) => {
      const graphId = event.target.data('graphId');
      if (typeof graphId === 'string') {
        this.zone.run(() => this.selectEdgeById(graphId));
      }
    });
    cy.on('dbltap', 'node', (event) => {
      const graphId = event.target.data('graphId');
      if (typeof graphId === 'string') {
        this.zone.run(() => {
          this.selectNodeById(graphId);
          void this.exploreSelectedNode();
        });
      }
    });
    cy.on('mouseover', 'node', (event) => {
      const graphId = event.target.data('graphId');
      if (typeof graphId === 'string') {
        const node = this.findLoadedNode(graphId);
        this.zone.run(() => this.hoveredNode.set(node));
      }
    });
    cy.on('mouseout', 'node', (event) => {
      const graphId = event.target.data('graphId');
      this.zone.run(() => {
        if (this.hoveredNode()?.id === graphId) {
          this.hoveredNode.set(null);
        }
      });
    });
  }

  private applyFilters(): void {
    const cy = this.cy;
    if (cy === null) {
      return;
    }
    const visibleNodeTypes = new Set(this.nodeTypeFilters());
    const visibleEdgeTypes = new Set(this.edgeTypeFilters());
    cy.nodes().forEach((node) => {
      node.toggleClass('filtered-out', !visibleNodeTypes.has(node.data('type') as GraphNodeType));
    });
    cy.edges().forEach((edge) => {
      edge.toggleClass('filtered-out', !visibleEdgeTypes.has(edge.data('type') as GraphEdgeType));
    });
    this.applyNeighborhoodOnly();
  }

  private applyNeighborhoodOnly(): void {
    const cy = this.cy;
    if (cy === null) {
      return;
    }
    cy.elements().removeClass('outside-neighborhood');
    if (!this.neighborhoodOnly()) {
      return;
    }
    const selectedNode = this.selectedNode();
    const selectedEdge = this.selectedEdge();
    if (selectedNode === null && selectedEdge === null) {
      return;
    }
    const selectedId = selectedNode?.id ?? selectedEdge?.id;
    if (selectedId === undefined) {
      return;
    }
    const elementId =
      selectedNode !== null
        ? this.nodeElementIdByGraphId.get(selectedId)
        : this.edgeElementIdByGraphId.get(selectedId);
    if (elementId === undefined) {
      return;
    }
    const element = cy.getElementById(elementId);
    const neighborhood =
      selectedNode !== null
        ? element.union(element.neighborhood())
        : element.union(element.connectedNodes());
    cy.elements().not(neighborhood).addClass('outside-neighborhood');
  }

  private highlightNode(graphId: string): void {
    const cy = this.cy;
    if (cy === null) {
      return;
    }
    cy.elements().removeClass('selected neighbor-highlight dimmed outside-neighborhood');
    const elementId = this.nodeElementIdByGraphId.get(graphId);
    if (elementId === undefined) {
      return;
    }
    const node = cy.getElementById(elementId);
    node.addClass('selected');
    const neighborhood = node.neighborhood();
    neighborhood.addClass('neighbor-highlight');
    cy.elements().not(node.union(neighborhood)).addClass('dimmed');
    this.applyNeighborhoodOnly();
  }

  private highlightEdge(graphId: string): void {
    const cy = this.cy;
    if (cy === null) {
      return;
    }
    cy.elements().removeClass('selected neighbor-highlight dimmed outside-neighborhood');
    const elementId = this.edgeElementIdByGraphId.get(graphId);
    if (elementId === undefined) {
      return;
    }
    const edge = cy.getElementById(elementId);
    const neighborhood = edge.connectedNodes();
    edge.addClass('selected');
    neighborhood.addClass('neighbor-highlight');
    cy.elements().not(edge.union(neighborhood)).addClass('dimmed');
    this.applyNeighborhoodOnly();
  }

  private focusNode(graphId: string): void {
    const elementId = this.nodeElementIdByGraphId.get(graphId);
    if (elementId === undefined) {
      return;
    }
    const cy = this.cy;
    const node = cy?.getElementById(elementId);
    if (cy !== null && node !== undefined && node.length > 0) {
      cy.animate({
        center: { eles: node },
        zoom: Math.min(cy.maxZoom(), Math.max(cy.zoom(), 1.25)),
        duration: 180,
      });
    }
  }

  private focusEdge(graphId: string): void {
    const elementId = this.edgeElementIdByGraphId.get(graphId);
    if (elementId === undefined) {
      return;
    }
    const cy = this.cy;
    const edge = cy?.getElementById(elementId);
    if (cy !== null && edge !== undefined && edge.length > 0) {
      cy.animate({
        center: { eles: edge },
        zoom: Math.min(cy.maxZoom(), Math.max(cy.zoom(), 1.25)),
        duration: 180,
      });
    }
  }

  private visibleElements(): cytoscape.CollectionReturnValue | null {
    const cy = this.cy;
    return cy === null ? null : cy.elements(':visible');
  }

  private scheduleLayout(fit: boolean): void {
    const cy = this.cy;
    if (cy === null) {
      return;
    }
    if (this.layoutTimer !== null) {
      window.clearTimeout(this.layoutTimer);
    }
    this.layoutTimer = window.setTimeout(() => {
      this.layoutTimer = null;
      if (this.cy !== cy || cy.destroyed()) {
        return;
      }
      this.runLayout(cy);
      if (fit) {
        this.fitGraph();
      }
    }, 0);
  }

  private runLayout(cy: cytoscape.Core): void {
    const visible = cy.elements(':visible');
    if (visible.length === 0) {
      return;
    }
    const layout = this.layoutMode();
    if (layout === 'dependencies') {
      const dependencyEdges = cy.edges('[type = "imports"]:visible');
      const dependencyFiles = cy.nodes('[type = "file"]:visible');
      const dependencyElements = dependencyFiles.union(dependencyEdges);
      (dependencyElements.length > 0 ? dependencyElements : visible)
        .layout({
          name: 'cose',
          fit: false,
          animate: false,
          randomize: false,
          numIter: 320,
          nodeRepulsion: 4_500,
          idealEdgeLength: 90,
          componentSpacing: 80,
        })
        .run();
      return;
    }
    if (layout === 'services' || layout === 'components') {
      const focusType = layout === 'services' ? 'service' : 'component';
      visible
        .layout({
          name: 'concentric',
          fit: false,
          animate: false,
          avoidOverlap: true,
          minNodeSpacing: 28,
          concentric: (node) => {
            const type = node.data('type') as GraphNodeType;
            if (type === focusType) {
              return 5;
            }
            if (type === 'file') {
              return 3;
            }
            if (type === 'folder' || type === 'project') {
              return 2;
            }
            return 1;
          },
          levelWidth: (nodes) => Math.max(1, Math.sqrt(nodes.length)),
        })
        .run();
      return;
    }
    if (layout === 'supported-flow') {
      const flowEdges = cy.edges('[type = "imports"]:visible, [type = "exports"]:visible');
      const fileNodes = cy.nodes('[type = "file"]:visible');
      const flowNodes = flowEdges.connectedNodes().union(fileNodes);
      const flowElements = flowNodes.union(flowEdges);
      const roots = this.nodesWithoutIncomingEdges(flowNodes, flowEdges);
      (flowElements.length > 0 ? flowElements : visible)
        .layout({
          name: 'breadthfirst',
          directed: true,
          roots: roots.length > 0 ? roots : undefined,
          direction: 'rightward',
          fit: false,
          padding: 44,
          spacingFactor: 1.2,
          avoidOverlap: true,
          animate: false,
        })
        .run();
      return;
    }

    const roots = cy.nodes('[type = "project"]:visible').map((node) => node.id());
    visible
      .layout({
        name: 'breadthfirst',
        directed: true,
        roots: roots.length > 0 ? roots : undefined,
        direction: 'downward',
        fit: false,
        padding: 44,
        spacingFactor: 1.15,
        avoidOverlap: true,
        animate: false,
      })
      .run();
  }

  private nodesWithoutIncomingEdges(
    nodes: cytoscape.NodeCollection,
    edges: cytoscape.EdgeCollection,
  ): string[] {
    const incoming = new Set<string>();
    edges.forEach((edge) => {
      incoming.add(edge.target().id());
    });
    return nodes.filter((node) => !incoming.has(node.id())).map((node) => node.id());
  }

  private findLoadedNode(graphId: string): GraphNode | null {
    return (
      this.nodes().find((node) => node.id === graphId) ??
      this.inspectorNodes().find((node) => node.id === graphId) ??
      this.searchResults().find((node) => node.id === graphId) ??
      null
    );
  }

  private destroyCytoscape(): void {
    if (this.layoutTimer !== null) {
      window.clearTimeout(this.layoutTimer);
      this.layoutTimer = null;
    }
    this.cy?.destroy();
    this.cy = null;
    this.nodeElementIdByGraphId.clear();
    this.edgeElementIdByGraphId.clear();
  }
}

/** Uses source evidence or a type-specific fallback; graph IDs are never rendered as names. */
export function humanReadableNodeName(node: GraphNode): string {
  const name = node.name.trim();
  const identityLike =
    name === node.id ||
    name === node.projectId ||
    /^(?:project|folder|file|symbol):/i.test(name) ||
    /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(name);
  const isPlaceholder =
    name.length === 0 ||
    name === '<anonymous>' ||
    name.toLocaleLowerCase('en-US') === 'anonymous' ||
    name.toLocaleLowerCase('en-US') === 'default';
  if (!identityLike && !isPlaceholder) {
    return name;
  }

  if (node.type === 'project') {
    return 'Project';
  }
  const path = node.relativePath ?? node.filePath;
  const basename = path?.split('/').at(-1);
  if ((node.type === 'file' || node.type === 'folder') && basename !== undefined) {
    return basename;
  }
  const kind = node.symbolKind ?? node.type;
  const title = kind
    .split('-')
    .map((part) => part.charAt(0).toLocaleUpperCase('en-US') + part.slice(1))
    .join(' ');
  const source = node.location;
  const prefix = name.toLocaleLowerCase('en-US') === 'default' ? 'Default' : 'Anonymous';
  return source === undefined
    ? `${prefix} ${title}`
    : `${prefix} ${title} · ${source.filePath.split('/').at(-1) ?? source.filePath}:${source.startLine}`;
}

/** Maps only real, schema-validated graph records into Cytoscape's internal elements. */
export function createCytoscapeElements(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
): CytoscapeElementBundle {
  const nodeElementIdByGraphId = new Map<string, string>();
  for (const [index, node] of nodes.entries()) {
    if (nodeElementIdByGraphId.has(node.id)) {
      throw new Error(`Duplicate graph node ID: ${node.id}`);
    }
    nodeElementIdByGraphId.set(node.id, `node-${index}`);
  }
  const edgeElementIdByGraphId = new Map<string, string>();
  for (const [index, edge] of edges.entries()) {
    if (edgeElementIdByGraphId.has(edge.id)) {
      throw new Error(`Duplicate graph edge ID: ${edge.id}`);
    }
    if (!nodeElementIdByGraphId.has(edge.sourceId) || !nodeElementIdByGraphId.has(edge.targetId)) {
      throw new Error(`Graph edge ${edge.id} refers to a node outside the loaded neighborhood.`);
    }
    edgeElementIdByGraphId.set(edge.id, `edge-${index}`);
  }

  const nodeElements: cytoscape.ElementDefinition[] = nodes.map((node) => {
    const id = nodeElementIdByGraphId.get(node.id);
    if (id === undefined) {
      throw new Error(`Graph node ${node.id} could not be mapped into Cytoscape.`);
    }
    const label = humanReadableNodeName(node);
    return {
      group: 'nodes',
      data: {
        id,
        graphId: node.id,
        type: node.type,
        label,
        shortLabel: label.length > 24 ? `${label.slice(0, 23)}…` : label,
        color: nodeColor(node.type),
        shape: nodeShape(node.type),
        size:
          node.type === 'project'
            ? 44
            : node.type === 'folder'
              ? 34
              : node.type === 'file'
                ? 29
                : 24,
      },
    };
  });
  const edgeElements: cytoscape.ElementDefinition[] = edges.map((edge) => {
    const id = edgeElementIdByGraphId.get(edge.id);
    const source = nodeElementIdByGraphId.get(edge.sourceId);
    const target = nodeElementIdByGraphId.get(edge.targetId);
    if (id === undefined || source === undefined || target === undefined) {
      throw new Error(`Graph edge ${edge.id} could not be mapped into Cytoscape.`);
    }
    return {
      group: 'edges',
      data: {
        id,
        graphId: edge.id,
        source,
        target,
        type: edge.type,
        label: edge.specifier ?? edge.name ?? edge.type,
        color: edgeColor(edge.type),
      },
    };
  });
  return {
    elements: [...nodeElements, ...edgeElements],
    nodeElementIdByGraphId,
    edgeElementIdByGraphId,
  };
}

function createCytoscapeStyles(): cytoscape.StylesheetJson {
  const primary = themeColor('--rl-primary', '#60a5fa');
  const success = themeColor('--rl-success', '#34d399');
  const warning = themeColor('--rl-warning', '#fbbf24');
  const secondary = themeColor('--rl-secondary-text', '#9ca3af');
  const text = themeColor('--rl-text', '#f3f4f6');
  const background = themeColor('--rl-background', '#111827');
  const border = themeColor('--rl-border', '#526174');
  return [
    {
      selector: 'node',
      style: {
        label: 'data(shortLabel)',
        'background-color': 'data(color)',
        shape: 'data(shape)' as unknown as cytoscape.Css.NodeShape,
        width: 'data(size)',
        height: 'data(size)',
        color: text,
        'font-size': 11,
        'min-zoomed-font-size': 9,
        'font-family': 'Inter, system-ui, sans-serif',
        'text-wrap': 'ellipsis',
        'text-max-width': '180px',
        'text-overflow-wrap': 'anywhere',
        'text-valign': 'bottom',
        'text-halign': 'center',
        'text-margin-y': 5,
        'text-outline-color': background,
        'text-outline-width': 2,
        'border-width': 1.5,
        'border-color': border,
        'overlay-opacity': 0,
      },
    },
    {
      selector: 'edge',
      style: {
        width: 1.6,
        'line-color': 'data(color)',
        'target-arrow-color': 'data(color)',
        'target-arrow-shape': 'triangle',
        'arrow-scale': 0.85,
        'curve-style': 'bezier',
        opacity: 0.8,
        'overlay-opacity': 0,
      },
    },
    { selector: 'edge[type = "contains"]', style: { 'line-style': 'dashed', opacity: 0.65 } },
    { selector: 'edge[type = "imports"]', style: { width: 2.2, 'z-index': 2 } },
    { selector: '.dimmed', style: { opacity: 0.42 } },
    {
      selector: '.neighbor-highlight',
      style: {
        opacity: 1,
        'border-width': 3,
        'border-color': warning,
        'line-color': warning,
        'target-arrow-color': warning,
        width: 3,
        'z-index': 10,
      },
    },
    { selector: '.filtered-out, .outside-neighborhood', style: { display: 'none' } },
    {
      selector: 'node.show-all-labels',
      style: { label: 'data(label)', 'text-wrap': 'wrap', 'text-max-width': '230px' },
    },
    {
      selector: 'node.selected',
      style: {
        label: 'data(label)',
        'text-wrap': 'wrap',
        'text-max-width': '260px',
        'font-size': 13,
        'min-zoomed-font-size': 11,
        'font-weight': 700,
        'border-width': 4,
        'border-color': primary,
        'overlay-opacity': 0.18,
        'overlay-color': primary,
        opacity: 1,
        'z-index': 20,
      },
    },
    {
      selector: 'edge.selected',
      style: {
        width: 4,
        label: 'data(label)',
        color: text,
        'font-size': 10,
        'text-rotation': 'autorotate',
        'text-background-color': background,
        'text-background-opacity': 0.95,
        'text-background-padding': '3px',
        opacity: 1,
        'z-index': 20,
      },
    },
    { selector: '.selected.dimmed', style: { opacity: 1 } },
    { selector: 'node[type = "component"]', style: { 'background-color': primary } },
    { selector: 'node[type = "service"]', style: { 'background-color': success } },
    { selector: 'node[type = "interface"]', style: { 'background-color': warning } },
    { selector: 'node[type = "class"]', style: { 'background-color': secondary } },
  ];
}

function themeColor(name: string, fallback: string): string {
  if (typeof document === 'undefined') {
    return fallback;
  }
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

function nodeColor(type: GraphNodeType): string {
  switch (type) {
    case 'project':
    case 'component':
      return themeColor('--rl-primary', '#60a5fa');
    case 'folder':
    case 'interface':
      return themeColor('--rl-warning', '#fbbf24');
    case 'file':
    case 'service':
      return themeColor('--rl-success', '#34d399');
    default:
      return themeColor('--rl-secondary-text', '#9ca3af');
  }
}

function nodeShape(type: GraphNodeType): string {
  switch (type) {
    case 'project':
      return 'round-rectangle';
    case 'folder':
      return 'rectangle';
    case 'interface':
      return 'diamond';
    case 'function':
    case 'api-route':
      return 'hexagon';
    default:
      return 'ellipse';
  }
}

function edgeColor(type: GraphEdgeType): string {
  switch (type) {
    case 'imports':
    case 'api-call':
      return themeColor('--rl-primary', '#60a5fa');
    case 'exports':
    case 'implements':
      return themeColor('--rl-success', '#34d399');
    case 'contains':
      return themeColor('--rl-secondary-text', '#9ca3af');
    default:
      return themeColor('--rl-warning', '#fbbf24');
  }
}
