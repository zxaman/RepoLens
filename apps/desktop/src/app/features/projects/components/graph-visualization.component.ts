import {
  Component,
  computed,
  ElementRef,
  InjectionToken,
  NgZone,
  ViewChild,
  inject,
  input,
  isDevMode,
  signal,
} from '@angular/core';
import type { AfterViewInit, OnDestroy } from '@angular/core';
import cytoscape from 'cytoscape';
import { forceLayoutOptions } from './graph-layout.options';
import type {
  GraphLayoutWorkerEdge,
  GraphLayoutWorkerNode,
  GraphLayoutWorkerRequest,
  GraphLayoutWorkerResponse,
} from './graph-layout.worker.types';
import {
  GRAPH_MAX_NEIGHBORHOOD_DEPTH,
  GRAPH_MAX_NEIGHBORHOOD_NODES,
  GRAPH_SNAPSHOT_EDGE_PAGE_SIZE,
  GRAPH_SNAPSHOT_NODE_PAGE_SIZE,
  graphNodeQuerySchema,
  type AnalysisResult,
  type GraphEdge,
  type GraphEdgeType,
  type GraphNeighborhoodQuery,
  type GraphNeighborhoodResult,
  type GraphNode,
  type GraphNodeQuery,
  type GraphNodeType,
  type GraphSnapshotPage,
  type GraphSummary,
  type ScanResult,
} from '@repolens/shared';
import { GraphService } from '../services/graph.service';
import {
  countVisibleArchitectureEdges,
  deriveArchitectureOverview,
} from './graph-architecture.service';
import type { ArchitectureCluster, ArchitectureClusterLink } from './graph-architecture.service';
import {
  diagnoseGraphLayout,
  GRAPH_LAYOUT_MODES,
  prepareGraphLayout,
  validateGraphHierarchy,
} from './graph-layout.service';
import type { GraphLayoutMode, GraphLayoutPlan, GraphPoint } from './graph-layout.service';
import { SettingsService } from '../../settings/settings.service';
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

export const GRAPH_LAYOUTS = GRAPH_LAYOUT_MODES;
export type GraphLayoutWorkerFactory = () => Worker;
export const GRAPH_LAYOUT_WORKER_FACTORY = new InjectionToken<GraphLayoutWorkerFactory>(
  'GRAPH_LAYOUT_WORKER_FACTORY',
  {
    factory: () => () =>
      new Worker(new URL('./graph-layout.worker', import.meta.url), { type: 'module' }),
  },
);

const DEFAULT_VISIBLE_EDGE_TYPES = [...GRAPH_EDGE_TYPES];
const NON_CONTAINMENT_EDGE_TYPES = GRAPH_EDGE_TYPES.filter((type) => type !== 'contains');
const SEARCH_PAGE_SIZE = 100;
const MAX_SEARCH_SCENE_NODES = 600;
const MAX_CUSTOM_GRAPH_NODES = 2_500;
const MAX_VIEW_HISTORY = 10;
const MAX_INSPECTOR_RELATIONSHIPS = 500;
const ANALYSIS_COVERAGE_PREVIEW_LIMIT = 100;
const LAYOUT_TIMEOUT_MS = 15_000;
let forceLayoutExtensionsPromise: Promise<void> | null = null;
const GRAPH_COMPOUND_PADDING = 42;
const GRAPH_COMPOUND_MIN_WIDTH = 220;
const GRAPH_COMPOUND_MIN_CONTENT_HEIGHT = 48;
const DEFAULT_NEIGHBORHOOD_DEPTH = 2;
const SEARCH_DEBOUNCE_MS = 260;

const APPLICATION_FLOW_EDGE_TYPES: readonly GraphEdgeType[] = [
  'imports',
  'exports',
  'calls',
  'api-call',
  'uses-model',
];

export type CytoscapeFactory = (options: cytoscape.CytoscapeOptions) => cytoscape.Core;
type ExplorerStatus = 'loading' | 'success' | 'empty' | 'error';
type ExplorerMode = 'overview' | 'neighborhood' | 'search' | 'category' | 'custom' | 'flow';
type NeighborhoodDirection = NonNullable<GraphNeighborhoodQuery['direction']>;
type ResultMode = Extract<ExplorerMode, 'search'>;
type FocusedGraphMode = Extract<ExplorerMode, 'category' | 'custom' | 'flow'>;
type ExportScope = 'complete' | 'current';

interface GraphLoadProgress {
  readonly nodesLoaded: number;
  readonly nodesTotal: number;
  readonly edgesLoaded: number;
  readonly edgesTotal: number;
}

export interface GraphExportClusterRegion {
  readonly rootNodeId: string;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly label: string;
  readonly count: number;
  readonly color: string;
}

export interface GraphExportClusterLink {
  readonly sourceClusterId: string;
  readonly targetClusterId: string;
  readonly count: number;
  readonly type: GraphEdgeType;
  readonly countsByType?: Readonly<Partial<Record<GraphEdgeType, number>>>;
}

export interface GraphExportModel {
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
  readonly positions: ReadonlyMap<string, GraphPoint>;
  readonly clusterRegions?: readonly GraphExportClusterRegion[];
  readonly clusterLinks?: readonly GraphExportClusterLink[];
}

export interface SvgGraphDocument {
  readonly svg: string;
  readonly width: number;
  readonly height: number;
}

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

export interface GraphScopeSelection {
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
  readonly nodesTruncated: boolean;
  readonly edgesTruncated: boolean;
}

export interface GraphRenderProjection {
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
}

export interface CytoscapeElementOptions {
  readonly useCompoundHierarchy?: boolean;
  readonly representation?: 'architecture' | 'dependencies';
  readonly groupCountsByNodeId?: ReadonlyMap<string, number>;
}

interface GraphViewSnapshot {
  readonly mode: ExplorerMode;
  readonly layoutMode: GraphLayoutMode;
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
  readonly collapsedClusterIds: readonly string[];
  readonly moduleExplorerRootId: string | null;
  readonly neighborhoodNodesTruncated: boolean;
  readonly neighborhoodEdgesTruncated: boolean;
}

interface RelationshipDetail {
  readonly edge: GraphEdge;
  readonly direction: 'outgoing' | 'incoming';
  readonly otherNode: GraphNode;
}

type ClusterOverlayRegion = GraphExportClusterRegion;
type ClusterOverlayLink = GraphExportClusterLink;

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
  readonly analysis = input<AnalysisResult | null>(null);
  readonly scan = input<ScanResult | null>(null);

  readonly nodeTypes = GRAPH_NODE_TYPES;
  readonly edgeTypes = GRAPH_EDGE_TYPES;
  readonly layouts = GRAPH_LAYOUTS;
  readonly semanticExplorerTypes = ['service', 'component', 'interface'] as const;
  readonly neighborhoodNodeLimit = GRAPH_MAX_NEIGHBORHOOD_NODES;
  readonly neighborhoodDepthLimit = GRAPH_MAX_NEIGHBORHOOD_DEPTH;
  readonly status = signal<ExplorerStatus>('loading');
  readonly mode = signal<ExplorerMode>('overview');
  /** Immutable-in-practice master snapshot; focused views never replace these validated records. */
  readonly masterNodes = signal<readonly GraphNode[]>([]);
  readonly masterEdges = signal<readonly GraphEdge[]>([]);
  readonly graphLoadProgress = signal<GraphLoadProgress>({
    nodesLoaded: 0,
    nodesTotal: 0,
    edgesLoaded: 0,
    edgesTotal: 0,
  });
  readonly completeGraphLoading = signal(false);
  readonly masterGraphLoaded = signal(false);
  readonly layoutProgress = signal(false);
  readonly layoutFallbackWarning = signal('');
  readonly exportError = signal('');
  readonly viewportError = signal('');
  readonly customSelectionWarning = signal('');
  readonly customSelectionIds = signal<readonly string[]>([]);
  readonly exporting = signal(false);
  readonly exportScope = signal<ExportScope>('complete');
  readonly showEdgeLabels = signal(false);
  readonly isFullscreen = signal(false);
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
  readonly edgeTypeFilters = signal<readonly GraphEdgeType[]>([...DEFAULT_VISIBLE_EDGE_TYPES]);
  readonly neighborhoodDepth = signal(DEFAULT_NEIGHBORHOOD_DEPTH);
  readonly neighborhoodDirection = signal<NeighborhoodDirection>('both');
  readonly neighborhoodNodesTruncated = signal(false);
  readonly neighborhoodEdgesTruncated = signal(false);
  readonly showAllLabels = signal(false);
  readonly neighborhoodOnly = signal(false);
  readonly layoutMode = signal<GraphLayoutMode>('architecture');
  readonly architectureClusters = signal<readonly ArchitectureCluster[]>([]);
  readonly visibleArchitectureClusters = computed(() =>
    this.architectureClusters().slice(0, this.moduleListLimit()),
  );
  readonly moduleListLimit = signal(200);
  readonly architectureClusterLinks = signal<readonly ArchitectureClusterLink[]>([]);
  readonly collapsedClusterIds = signal<readonly string[]>([]);
  readonly moduleExplorerRootId = signal<string | null>(null);
  readonly viewHistory = signal<readonly GraphViewSnapshot[]>([]);
  readonly canCollapse = computed(() => this.viewHistory().length > 0);
  readonly inspectorNodes = signal<readonly GraphNode[]>([]);
  readonly inspectorEdges = signal<readonly GraphEdge[]>([]);
  readonly inspectorLoading = signal(false);
  readonly inspectorError = signal('');
  readonly inspectorRelationshipsTruncated = signal(false);
  readonly inspectorRelationshipTotal = signal(0);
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
  private readonly clusterExternalLinkCounts = computed(() => {
    const counts = new Map<string, number>();
    for (const link of this.architectureClusterLinks()) {
      counts.set(link.sourceClusterId, (counts.get(link.sourceClusterId) ?? 0) + link.count);
      counts.set(link.targetClusterId, (counts.get(link.targetClusterId) ?? 0) + link.count);
    }
    return counts;
  });
  private readonly visibleClusterOverlayLinks = computed(() => {
    const collapsedRoots = this.activeCollapsedClusterIds();
    if (collapsedRoots.size === 0 || this.neighborhoodOnly()) {
      return [] as ClusterOverlayLink[];
    }
    const visibleClusterIds = new Set(
      [...this.visibleGraphNodeIds()]
        .map((nodeId) => this.viewClusterRootByNodeId.get(nodeId))
        .filter((clusterId): clusterId is string => clusterId !== undefined),
    );
    const visibleNodeTypes = new Set(this.nodeTypeFilters());
    const visibleEdgeTypes = new Set(this.edgeTypeFilters());
    const countsByPair = new Map<
      string,
      {
        readonly sourceClusterId: string;
        readonly targetClusterId: string;
        readonly countByType: Map<GraphEdgeType, number>;
      }
    >();
    for (const edge of this.edges()) {
      if (!visibleEdgeTypes.has(edge.type) || edge.type === 'contains') {
        continue;
      }
      const source = this.masterNodeById.get(edge.sourceId);
      const target = this.masterNodeById.get(edge.targetId);
      if (
        source === undefined ||
        target === undefined ||
        !visibleNodeTypes.has(source.type) ||
        !visibleNodeTypes.has(target.type)
      ) {
        continue;
      }
      const sourceClusterId = this.viewClusterRootByNodeId.get(edge.sourceId);
      const targetClusterId = this.viewClusterRootByNodeId.get(edge.targetId);
      if (
        sourceClusterId === undefined ||
        targetClusterId === undefined ||
        sourceClusterId === targetClusterId ||
        (!collapsedRoots.has(sourceClusterId) && !collapsedRoots.has(targetClusterId)) ||
        !visibleClusterIds.has(sourceClusterId) ||
        !visibleClusterIds.has(targetClusterId)
      ) {
        continue;
      }
      const key = `${sourceClusterId}\u0000${targetClusterId}`;
      const existing = countsByPair.get(key) ?? {
        sourceClusterId,
        targetClusterId,
        countByType: new Map<GraphEdgeType, number>(),
      };
      existing.countByType.set(edge.type, (existing.countByType.get(edge.type) ?? 0) + 1);
      countsByPair.set(key, existing);
    }
    return [...countsByPair.values()].map(({ sourceClusterId, targetClusterId, countByType }) => {
      let count = 0;
      let strongestType: GraphEdgeType = 'imports';
      let strongestTypeCount = 0;
      for (const [type, typeCount] of countByType) {
        count += typeCount;
        if (typeCount > strongestTypeCount) {
          strongestType = type;
          strongestTypeCount = typeCount;
        }
      }
      return {
        sourceClusterId,
        targetClusterId,
        count,
        type: strongestType,
        countsByType: Object.fromEntries(countByType) as Partial<Record<GraphEdgeType, number>>,
      };
    });
  });
  private readonly visibleGraphNodeIds = computed(() => this.computeVisibleGraphNodeIds());
  private readonly visibleGraphNodeCount = computed(() => this.visibleGraphNodeIds().size);
  private readonly visibleGraphEdgeCount = computed(() => this.computeVisibleGraphEdgeCount());

  @ViewChild('graphCanvas', { static: true })
  private graphCanvas!: ElementRef<HTMLDivElement>;

  @ViewChild('clusterOverlayCanvas', { static: true })
  private clusterOverlayCanvas!: ElementRef<HTMLCanvasElement>;

  @ViewChild('graphFilters')
  private graphFilters?: ElementRef<HTMLDetailsElement>;

  private readonly graphService = inject(GraphService);
  private readonly projectService = inject(ProjectService);
  private readonly settingsService = inject(SettingsService);
  private readonly cytoscapeFactory = inject(CYTOSCAPE_FACTORY);
  private readonly layoutWorkerFactory = inject(GRAPH_LAYOUT_WORKER_FACTORY);
  private readonly zone = inject(NgZone);
  private cy: cytoscape.Core | null = null;
  private activeLayout: cytoscape.Layouts | null = null;
  private activeLayoutWorker: Worker | null = null;
  private stopActiveLayoutWorker: (() => void) | null = null;
  private layoutWorkerSequence = 0;
  private nodeElementIdByGraphId = new Map<string, string>();
  private edgeElementIdByGraphId = new Map<string, string>();
  private groupedCountByNodeId = new Map<string, number>();
  private viewClusterRootByNodeId = new Map<string, string>();
  private masterNodeById = new Map<string, GraphNode>();
  private masterIncidentEdges = new Map<string, GraphEdge[]>();
  private resizeObserver: ResizeObserver | null = null;
  private layoutTimer: number | null = null;
  private overlayFrame: number | null = null;
  private clusterOverlayBoundsDirty = true;
  private clusterOverlayRegions: readonly ClusterOverlayRegion[] = [];
  private clusterOverlayRegionById = new Map<string, ClusterOverlayRegion>();
  private searchTimer: number | null = null;
  private destroyed = false;
  private searchRevision = 0;
  private neighborhoodRevision = 0;
  private snapshotRevision = 0;
  private layoutRevision = 0;
  private inspectionRevision = 0;
  private labelZoomBand: 'low' | 'medium' | 'high' | null = null;
  private activeSearchQuery: GraphNodeQuery | null = null;
  private readonly onFullscreenChange = (): void => {
    const target = this.graphCanvas.nativeElement.closest('.graph-explorer');
    this.zone.run(() =>
      this.isFullscreen.set(target !== null && document.fullscreenElement === target),
    );
  };

  ngAfterViewInit(): void {
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        this.cy?.resize();
        this.scheduleClusterOverlay();
      });
      this.resizeObserver.observe(this.graphCanvas.nativeElement);
    }
    document.addEventListener('fullscreenchange', this.onFullscreenChange);
    void this.initializeExplorer();
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.searchRevision += 1;
    this.neighborhoodRevision += 1;
    this.snapshotRevision += 1;
    this.layoutRevision += 1;
    this.inspectionRevision += 1;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    document.removeEventListener('fullscreenchange', this.onFullscreenChange);
    this.clearScheduledSearch();
    if (this.layoutTimer !== null) {
      window.clearTimeout(this.layoutTimer);
      this.layoutTimer = null;
    }
    if (this.overlayFrame !== null) {
      window.cancelAnimationFrame(this.overlayFrame);
      this.overlayFrame = null;
    }
    this.destroyCytoscape();
  }

  private async initializeExplorer(): Promise<void> {
    try {
      const settings = await this.settingsService.load();
      this.layoutMode.set(settings.defaultGraphLayout);
    } catch {
      // The default architecture view remains available if local preferences cannot be read.
    }
    await this.loadOverview();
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
    if (this.masterGraphLoaded()) {
      this.restoreCompleteArchitecture();
      return;
    }
    await this.loadCompleteGraph();
  }

  async returnToOverview(): Promise<void> {
    this.layoutMode.set('architecture');
    this.moduleExplorerRootId.set(null);
    this.viewHistory.set([]);
    this.searchResults.set([]);
    this.activeCategory.set(null);
    this.activeSearchQuery = null;
    if (this.masterGraphLoaded()) {
      this.restoreCompleteArchitecture();
      return;
    }
    await this.loadOverview();
  }

  async refreshGraph(): Promise<void> {
    await this.loadCompleteGraph();
  }

  private restoreCompleteArchitecture(): void {
    this.mode.set('overview');
    this.moduleExplorerRootId.set(null);
    this.activeCategory.set(null);
    this.activeSearchQuery = null;
    this.searchHasMore.set(false);
    this.searchLoaded.set(0);
    this.searchTotal.set(0);
    this.neighborhoodNodesTruncated.set(false);
    this.neighborhoodEdgesTruncated.set(false);
    this.replaceGraphData(
      this.masterNodes(),
      this.masterEdges(),
      this.masterNodes().length > 0 ? 'success' : 'empty',
    );
  }

  private defaultCollapsedClusters(
    clusters: readonly ArchitectureCluster[],
    graphNodeCount: number,
  ): readonly string[] {
    if (graphNodeCount <= 160) {
      return [];
    }
    return clusters
      .filter((cluster) => cluster.totalCount > 1)
      .map((cluster) => cluster.rootNodeId);
  }

  private async loadCompleteGraph(): Promise<void> {
    this.clearScheduledSearch();
    const projectId = this.projectId();
    if (projectId.length === 0) {
      this.setError('A project ID is required to load its architecture graph.');
      return;
    }

    const revision = ++this.snapshotRevision;
    const metrics = this.summary().metrics;
    this.searchRevision += 1;
    this.neighborhoodRevision += 1;
    this.searchLoading.set(false);
    this.neighborhoodLoading.set(false);
    this.completeGraphLoading.set(true);
    this.status.set('loading');
    this.mode.set('overview');
    this.queryError.set('');
    this.graphLoadProgress.set({
      nodesLoaded: 0,
      nodesTotal: metrics.nodeCount,
      edgesLoaded: 0,
      edgesTotal: metrics.edgeCount,
    });

    const nodes: GraphNode[] = [];
    const edges: GraphEdge[] = [];
    const nodeIds = new Set<string>();
    const edgeIds = new Set<string>();
    let nodesOffset = 0;
    let edgesOffset = 0;

    try {
      while (nodesOffset < metrics.nodeCount || edgesOffset < metrics.edgeCount) {
        const page = await this.graphService.snapshotPage(projectId, {
          nodesOffset,
          edgesOffset,
          nodesLimit: GRAPH_SNAPSHOT_NODE_PAGE_SIZE,
          edgesLimit: GRAPH_SNAPSHOT_EDGE_PAGE_SIZE,
        });
        if (revision !== this.snapshotRevision || this.destroyed) {
          return;
        }
        if (page === null) {
          throw new Error(
            'The validated graph snapshot is no longer available. Generate it again.',
          );
        }
        this.validateSnapshotPage(page, nodesOffset, edgesOffset);
        if (page.nodes.length === 0 && page.edges.length === 0) {
          throw new Error('The graph snapshot stopped before all validated records were returned.');
        }
        for (const node of page.nodes) {
          if (nodeIds.has(node.id)) {
            throw new Error(`The complete graph snapshot repeated node ${node.id}.`);
          }
          nodeIds.add(node.id);
          nodes.push(node);
        }
        for (const edge of page.edges) {
          if (edgeIds.has(edge.id)) {
            throw new Error(`The complete graph snapshot repeated relationship ${edge.id}.`);
          }
          edgeIds.add(edge.id);
          edges.push(edge);
        }
        nodesOffset += page.nodes.length;
        edgesOffset += page.edges.length;
        this.graphLoadProgress.set({
          nodesLoaded: nodesOffset,
          nodesTotal: metrics.nodeCount,
          edgesLoaded: edgesOffset,
          edgesTotal: metrics.edgeCount,
        });
        await this.yieldToRenderer();
      }

      if (nodes.length !== metrics.nodeCount || edges.length !== metrics.edgeCount) {
        throw new Error(
          `The snapshot was incomplete: expected ${metrics.nodeCount} nodes and ${metrics.edgeCount} relationships, received ${nodes.length} and ${edges.length}.`,
        );
      }
      this.validateGraphData(nodes, edges);
      const architecturePlan = prepareGraphLayout(nodes, edges, 'architecture', {
        requireCompleteHierarchy: true,
      });
      if (revision !== this.snapshotRevision || this.destroyed) {
        return;
      }
      const overview = deriveArchitectureOverview(
        nodes,
        edges,
        architecturePlan.parentByNodeId,
        architecturePlan.rootByNodeId,
      );
      this.architectureClusters.set(overview.clusters);
      this.moduleListLimit.set(200);
      this.architectureClusterLinks.set(overview.links);
      this.viewClusterRootByNodeId = new Map(overview.clusterIdByNodeId);
      this.collapsedClusterIds.set(this.defaultCollapsedClusters(overview.clusters, nodes.length));
      this.masterNodes.set(nodes);
      this.masterEdges.set(edges);
      this.indexMasterGraph(nodes, edges);
      this.masterGraphLoaded.set(true);
      this.viewHistory.set([]);
      this.restoreCompleteArchitecture();
    } catch (error) {
      if (revision === this.snapshotRevision && !this.destroyed) {
        this.queryError.set(
          error instanceof Error ? error.message : 'RepoLens could not load the complete graph.',
        );
        this.status.set('error');
        this.mode.set('overview');
      }
    } finally {
      if (revision === this.snapshotRevision && !this.destroyed) {
        this.completeGraphLoading.set(false);
      }
    }
  }

  private validateSnapshotPage(
    page: GraphSnapshotPage,
    nodesOffset: number,
    edgesOffset: number,
  ): void {
    const summary = this.summary();
    if (
      page.projectId !== this.projectId() ||
      page.analysisId !== summary.analysisId ||
      page.scanId !== summary.scanId ||
      page.analysisStatus !== summary.analysisStatus ||
      page.nodesOffset !== nodesOffset ||
      page.edgesOffset !== edgesOffset ||
      page.nodesLimit !== GRAPH_SNAPSHOT_NODE_PAGE_SIZE ||
      page.edgesLimit !== GRAPH_SNAPSHOT_EDGE_PAGE_SIZE ||
      page.metrics.nodeCount !== summary.metrics.nodeCount ||
      page.metrics.edgeCount !== summary.metrics.edgeCount ||
      JSON.stringify(page.metrics) !== JSON.stringify(summary.metrics)
    ) {
      throw new Error('Graph snapshot pages did not match the active analysis and graph summary.');
    }
    if (
      page.nodes.some((node) => node.projectId !== page.projectId) ||
      page.edges.some((edge) => edge.projectId !== page.projectId)
    ) {
      throw new Error('The complete graph snapshot contains records from another project.');
    }
  }

  private yieldToRenderer(): Promise<void> {
    return new Promise((resolve) => window.setTimeout(resolve, 0));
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
    if (this.mode() === 'custom') {
      this.showCustomGraph();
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
    if (!this.masterGraphLoaded() || this.nodeTypeCount(type) === 0) {
      return;
    }
    if (!this.nodeTypeFilters().includes(type)) {
      this.nodeTypeFilters.update((current) =>
        GRAPH_NODE_TYPES.filter((item) => item === type || current.includes(item)),
      );
    }
    const nodes = this.masterNodes().filter((node) => node.type === type);
    const nodeIds = new Set(nodes.map((node) => node.id));
    const edges = this.masterEdges().filter(
      (edge) => nodeIds.has(edge.sourceId) && nodeIds.has(edge.targetId),
    );
    this.showMasterGraphScope('category', nodes, edges, type);
  }

  isCustomNodeSelected(graphId: string): boolean {
    return this.customSelectionIds().includes(graphId);
  }

  toggleCustomNodeSelection(graphId: string, checked: boolean): void {
    this.customSelectionWarning.set('');
    if (!this.masterGraphLoaded() || !this.masterNodeById.has(graphId)) {
      return;
    }
    const current = this.customSelectionIds();
    if (checked && !current.includes(graphId)) {
      if (current.length >= MAX_CUSTOM_GRAPH_NODES) {
        this.customSelectionWarning.set(
          `Custom graphs are limited to ${MAX_CUSTOM_GRAPH_NODES.toLocaleString()} selected nodes for renderer responsiveness. The complete graph remains available.`,
        );
        return;
      }
      this.customSelectionIds.set([...current, graphId]);
      return;
    }
    if (!checked) {
      this.customSelectionIds.set(current.filter((id) => id !== graphId));
    }
  }

  clearCustomSelection(): void {
    this.customSelectionIds.set([]);
    this.customSelectionWarning.set('');
  }

  showCustomGraph(): void {
    if (!this.masterGraphLoaded()) {
      return;
    }
    const requestedIds = new Set(this.customSelectionIds());
    const nodes = this.masterNodes().filter((node) => requestedIds.has(node.id));
    if (nodes.length === 0) {
      this.customSelectionWarning.set('Choose at least one validated graph node first.');
      return;
    }
    const includedIds = new Set(nodes.map((node) => node.id));
    if (includedIds.size !== requestedIds.size) {
      this.customSelectionIds.set([...includedIds]);
    }
    const edges = this.masterEdges().filter(
      (edge) => includedIds.has(edge.sourceId) && includedIds.has(edge.targetId),
    );
    this.customSelectionWarning.set('');
    this.showMasterGraphScope('custom', nodes, edges);
  }

  showApplicationFlow(): void {
    if (!this.masterGraphLoaded()) {
      return;
    }
    const flowEdges = this.masterEdges().filter((edge) =>
      APPLICATION_FLOW_EDGE_TYPES.includes(edge.type),
    );
    if (flowEdges.length === 0) {
      this.layoutFallbackWarning.set(
        'No supported flow relationships were emitted by the analyzer. The complete graph remains visible; no flow edges or application layers were inferred.',
      );
      return;
    }
    const nodeIds = new Set(flowEdges.flatMap((edge) => [edge.sourceId, edge.targetId]));
    const nodes = this.masterNodes().filter((node) => nodeIds.has(node.id));
    const edges = flowEdges.filter(
      (edge) => nodeIds.has(edge.sourceId) && nodeIds.has(edge.targetId),
    );
    this.layoutFallbackWarning.set('');
    this.showMasterGraphScope('flow', nodes, edges);
  }

  private showMasterGraphScope(
    mode: FocusedGraphMode,
    nodes: readonly GraphNode[],
    edges: readonly GraphEdge[],
    category: GraphNodeType | null = null,
  ): void {
    if (!this.masterGraphLoaded()) {
      return;
    }
    const snapshot = this.captureView();
    const selectedNodeId = this.selectedNode()?.id ?? null;
    const selectedEdgeId = this.selectedEdge()?.id ?? null;
    this.clearScheduledSearch();
    this.searchRevision += 1;
    this.neighborhoodRevision += 1;
    this.searchLoading.set(false);
    this.neighborhoodLoading.set(false);
    this.queryError.set('');
    this.mode.set(mode);
    this.activeCategory.set(category);
    this.activeSearchQuery = null;
    this.searchResults.set([]);
    this.searchTotal.set(0);
    this.searchLoaded.set(0);
    this.searchHasMore.set(false);
    this.neighborhoodNodesTruncated.set(false);
    this.neighborhoodEdgesTruncated.set(false);
    this.replaceGraphData(nodes, edges, nodes.length > 0 ? 'success' : 'empty');
    if (selectedNodeId !== null && nodes.some((node) => node.id === selectedNodeId)) {
      this.selectNodeById(selectedNodeId);
    } else if (selectedEdgeId !== null && edges.some((edge) => edge.id === selectedEdgeId)) {
      this.selectEdgeById(selectedEdgeId);
    }
    this.pushViewSnapshot(snapshot);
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
    if (!this.masterGraphLoaded()) {
      const snapshot = this.captureView();
      await this.loadNeighborhood(selected.id, 'neighborhood', {
        direction: this.neighborhoodDirection(),
        depth: this.neighborhoodDepth(),
        limit: GRAPH_MAX_NEIGHBORHOOD_NODES,
        ...(this.edgeTypeFilters().length === GRAPH_EDGE_TYPES.length
          ? {}
          : { edgeTypes: [...this.edgeTypeFilters()] }),
      });
      if (this.mode() === 'neighborhood' && this.selectedNode()?.id === selected.id) {
        this.pushViewSnapshot(snapshot);
      }
      return;
    }
    this.showLocalNeighborhood(
      selected.id,
      this.buildLocalNeighborhood(
        selected.id,
        this.neighborhoodDirection(),
        this.neighborhoodDepth(),
        this.edgeTypeFilters(),
      ),
    );
  }

  showDirectDependencies(): void {
    const selected = this.selectedNode();
    if (selected !== null) {
      this.showLocalNeighborhood(
        selected.id,
        this.buildLocalNeighborhood(selected.id, 'outgoing', 1, ['imports']),
      );
    }
  }

  showReverseDependencies(): void {
    const selected = this.selectedNode();
    if (selected !== null) {
      this.showLocalNeighborhood(
        selected.id,
        this.buildLocalNeighborhood(selected.id, 'incoming', 1, ['imports']),
      );
    }
  }

  showConnectedElements(): void {
    const selected = this.selectedNode();
    if (selected !== null) {
      this.showLocalNeighborhood(
        selected.id,
        this.buildLocalNeighborhood(selected.id, 'both', 1, NON_CONTAINMENT_EDGE_TYPES),
      );
    }
  }

  showSelectedScope(): void {
    const selected = this.selectedNode();
    if (selected === null || !this.masterGraphLoaded()) {
      return;
    }
    if (selected.type === 'project') {
      void this.returnToOverview();
      return;
    }
    if (this.layoutMode() === 'dependencies') {
      this.layoutMode.set('architecture');
    }
    const hierarchy = prepareGraphLayout(this.masterNodes(), this.masterEdges(), 'architecture');
    const scope = buildSelectedGraphScope(
      this.masterNodes(),
      this.masterEdges(),
      selected.id,
      hierarchy.parentByNodeId,
    );
    this.showLocalNeighborhood(selected.id, scope);
  }

  private showLocalNeighborhood(
    anchorNodeId: string,
    view: {
      readonly nodes: readonly GraphNode[];
      readonly edges: readonly GraphEdge[];
      readonly nodesTruncated: boolean;
      readonly edgesTruncated: boolean;
    },
  ): void {
    if (!this.masterGraphLoaded()) {
      return;
    }
    const snapshot = this.captureView();
    this.mode.set('neighborhood');
    this.moduleExplorerRootId.set(null);
    this.searchResults.set([]);
    this.activeCategory.set(null);
    this.activeSearchQuery = null;
    this.searchHasMore.set(false);
    this.searchLoaded.set(0);
    this.searchTotal.set(0);
    this.neighborhoodNodesTruncated.set(view.nodesTruncated);
    this.neighborhoodEdgesTruncated.set(view.edgesTruncated);
    this.replaceGraphData(view.nodes, view.edges, view.nodes.length > 0 ? 'success' : 'empty');
    if (view.nodes.some((node) => node.id === anchorNodeId)) {
      this.selectNodeById(anchorNodeId);
      this.focusNode(anchorNodeId);
    }
    this.pushViewSnapshot(snapshot);
  }

  private buildLocalNeighborhood(
    anchorNodeId: string,
    direction: NeighborhoodDirection,
    depth: number,
    edgeTypes: readonly GraphEdgeType[],
  ): {
    readonly nodes: readonly GraphNode[];
    readonly edges: readonly GraphEdge[];
    readonly nodesTruncated: boolean;
    readonly edgesTruncated: boolean;
  } {
    const anchor = this.masterNodeById.get(anchorNodeId);
    if (anchor === undefined) {
      return { nodes: [], edges: [], nodesTruncated: false, edgesTruncated: false };
    }
    const edgeTypeFilter = new Set(edgeTypes);
    const selectedIds = new Set<string>([anchorNodeId]);
    const queue: Array<{ readonly nodeId: string; readonly depth: number }> = [
      { nodeId: anchorNodeId, depth: 0 },
    ];
    let queueIndex = 0;
    let nodesTruncated = false;
    while (queueIndex < queue.length) {
      const current = queue[queueIndex++];
      if (current === undefined || current.depth >= depth) {
        continue;
      }
      for (const edge of this.masterIncidentEdges.get(current.nodeId) ?? []) {
        if (!edgeTypeFilter.has(edge.type)) {
          continue;
        }
        const followsSource =
          (direction === 'both' || direction === 'outgoing') && edge.sourceId === current.nodeId;
        const followsTarget =
          (direction === 'both' || direction === 'incoming') && edge.targetId === current.nodeId;
        const neighborId = followsSource ? edge.targetId : followsTarget ? edge.sourceId : null;
        if (neighborId === null || selectedIds.has(neighborId)) {
          continue;
        }
        if (selectedIds.size >= GRAPH_MAX_NEIGHBORHOOD_NODES) {
          nodesTruncated = true;
          continue;
        }
        selectedIds.add(neighborId);
        queue.push({ nodeId: neighborId, depth: current.depth + 1 });
      }
    }

    const edgesById = new Map<string, GraphEdge>();
    let edgesTruncated = false;
    for (const nodeId of selectedIds) {
      for (const edge of this.masterIncidentEdges.get(nodeId) ?? []) {
        if (
          !edgeTypeFilter.has(edge.type) ||
          !selectedIds.has(edge.sourceId) ||
          !selectedIds.has(edge.targetId) ||
          edgesById.has(edge.id)
        ) {
          continue;
        }
        if (edgesById.size >= 2_000) {
          edgesTruncated = true;
          continue;
        }
        edgesById.set(edge.id, edge);
      }
    }
    return {
      nodes: [...selectedIds]
        .map((id) => this.masterNodeById.get(id))
        .filter((node): node is GraphNode => node !== undefined),
      edges: [...edgesById.values()],
      nodesTruncated,
      edgesTruncated,
    };
  }

  private indexMasterGraph(nodes: readonly GraphNode[], edges: readonly GraphEdge[]): void {
    this.masterNodeById = new Map(nodes.map((node) => [node.id, node]));
    const incident = new Map<string, GraphEdge[]>();
    for (const edge of edges) {
      const sourceEdges = incident.get(edge.sourceId) ?? [];
      sourceEdges.push(edge);
      incident.set(edge.sourceId, sourceEdges);
      if (edge.targetId !== edge.sourceId) {
        const targetEdges = incident.get(edge.targetId) ?? [];
        targetEdges.push(edge);
        incident.set(edge.targetId, targetEdges);
      }
    }
    this.masterIncidentEdges = incident;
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
    if (this.masterNodeById.has(fileNodeId) && this.masterGraphLoaded()) {
      this.showLocalNeighborhood(
        fileNodeId,
        this.buildLocalNeighborhood(
          fileNodeId,
          'both',
          DEFAULT_NEIGHBORHOOD_DEPTH,
          GRAPH_EDGE_TYPES,
        ),
      );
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
    if (this.mode() === 'search') {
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

  clusterTypeCount(cluster: ArchitectureCluster, type: GraphNodeType): number {
    return cluster.typeCounts.find((entry) => entry.type === type)?.count ?? 0;
  }

  clusterExternalRelationshipCount(clusterId: string): number {
    return this.clusterExternalLinkCounts().get(clusterId) ?? 0;
  }

  showMoreArchitectureClusters(): void {
    this.moduleListLimit.update((limit) =>
      Math.min(this.architectureClusters().length, limit + 200),
    );
  }

  focusCluster(clusterId: string): void {
    if (this.masterNodeById.has(clusterId)) {
      this.selectNodeById(clusterId);
      this.focusNode(clusterId);
    }
  }

  clusterIsCollapsed(clusterId: string): boolean {
    return this.collapsedClusterIds().includes(clusterId);
  }

  clusterIsEffectivelyCollapsed(clusterId: string): boolean {
    return this.activeCollapsedClusterIds().has(clusterId);
  }

  clusterIsExpandedByFilters(clusterId: string): boolean {
    const root = this.masterNodeById.get(clusterId);
    return (
      this.clusterIsCollapsed(clusterId) &&
      root !== undefined &&
      !this.nodeTypeFilters().includes(root.type) &&
      !this.clusterIsEffectivelyCollapsed(clusterId)
    );
  }

  toggleCluster(clusterId: string): void {
    const cluster = this.architectureClusters().find((entry) => entry.rootNodeId === clusterId);
    if (cluster === undefined || this.mode() !== 'overview' || this.neighborhoodOnly()) {
      return;
    }
    const current = new Set(this.collapsedClusterIds());
    if (current.has(clusterId)) {
      current.delete(clusterId);
    } else {
      current.add(clusterId);
    }
    this.collapsedClusterIds.set([...current]);
    this.applyFilters();
    this.scheduleClusterOverlay();
  }

  expandAllClusters(): void {
    if (this.neighborhoodOnly()) {
      return;
    }
    this.collapsedClusterIds.set([]);
    this.applyFilters();
    this.scheduleClusterOverlay();
  }

  collapseAllClusters(): void {
    if (this.neighborhoodOnly()) {
      return;
    }
    this.collapsedClusterIds.set(this.architectureClusters().map((cluster) => cluster.rootNodeId));
    this.applyFilters();
    this.scheduleClusterOverlay();
  }

  openModule(clusterId: string): void {
    if (!this.masterGraphLoaded()) {
      return;
    }
    const cluster = this.architectureClusters().find((entry) => entry.rootNodeId === clusterId);
    if (cluster === undefined) {
      return;
    }
    const layout = prepareGraphLayout(this.masterNodes(), this.masterEdges(), 'architecture');
    const scope = buildSelectedGraphScope(
      this.masterNodes(),
      this.masterEdges(),
      cluster.rootNodeId,
      layout.parentByNodeId,
    );
    if (scope.nodes.length === 0) {
      return;
    }
    this.showLocalNeighborhood(cluster.rootNodeId, scope);
    this.layoutMode.set('clustered');
    this.moduleExplorerRootId.set(cluster.rootNodeId);
  }

  moduleExplorerLabel(): string {
    const rootId = this.moduleExplorerRootId();
    return (
      this.architectureClusters().find((cluster) => cluster.rootNodeId === rootId)?.label ??
      this.selectedNode()?.name ??
      'Selected module'
    );
  }

  moduleExplorerTypeCount(type: GraphNodeType): number {
    const rootId = this.moduleExplorerRootId();
    const cluster = this.architectureClusters().find((entry) => entry.rootNodeId === rootId);
    return cluster === undefined ? 0 : this.clusterTypeCount(cluster, type);
  }

  edgeTypeCount(type: GraphEdgeType): number {
    return this.summary().metrics.edgesByType.find((entry) => entry.type === type)?.count ?? 0;
  }

  analysisFilePaths(): readonly string[] {
    return this.analysis()?.analyzedFiles.slice(0, ANALYSIS_COVERAGE_PREVIEW_LIMIT) ?? [];
  }

  analysisDiagnosticsToShow(): AnalysisResult['diagnostics'] {
    return this.analysis()?.diagnostics.slice(0, ANALYSIS_COVERAGE_PREVIEW_LIMIT) ?? [];
  }

  resetFilters(): void {
    this.nodeTypeFilters.set([...GRAPH_NODE_TYPES]);
    this.edgeTypeFilters.set([...DEFAULT_VISIBLE_EDGE_TYPES]);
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
    this.inspectorRelationshipTotal.set(1);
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
    this.inspectorRelationshipTotal.set(0);
    this.selectedNode.set(null);
    this.selectedEdge.set(null);
    this.hoveredNode.set(null);
    this.sourceFileError.set('');
    this.cy?.elements().removeClass('selected neighbor-highlight dimmed outside-neighborhood');
    if (this.cy !== null) {
      this.labelZoomBand = null;
      this.updateZoomAwareLabels(this.cy);
      this.scheduleClusterOverlay(true);
    }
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

  visibleNodeCount(): number {
    return this.visibleGraphNodeCount();
  }

  representedNodeCount(): number {
    const visibleIds = this.visibleGraphNodeIds();
    const visibleTypes = new Set(this.nodeTypeFilters());
    let represented = visibleIds.size;
    const collapsedRoots = this.activeCollapsedClusterIds();
    if (collapsedRoots.size === 0) {
      return represented;
    }
    for (const cluster of this.architectureClusters()) {
      if (!collapsedRoots.has(cluster.rootNodeId)) {
        continue;
      }
      const root = this.masterNodeById.get(cluster.rootNodeId);
      if (root === undefined || !visibleIds.has(root.id)) {
        continue;
      }
      represented += cluster.nodeIds.filter((id) => {
        if (id === root.id) {
          return false;
        }
        const node = this.masterNodeById.get(id);
        return node !== undefined && visibleTypes.has(node.type);
      }).length;
    }
    return represented;
  }

  visibleEdgeCount(): number {
    return this.visibleGraphEdgeCount();
  }

  private activeCollapsedClusterIds(): ReadonlySet<string> {
    if (
      this.layoutMode() !== 'architecture' ||
      this.mode() !== 'overview' ||
      this.neighborhoodOnly()
    ) {
      return new Set();
    }
    const visibleTypes = new Set(this.nodeTypeFilters());
    return new Set(
      this.collapsedClusterIds().filter((rootId) => {
        const root = this.masterNodeById.get(rootId);
        return root !== undefined && visibleTypes.has(root.type);
      }),
    );
  }

  private computeVisibleGraphNodeIds(): ReadonlySet<string> {
    const visibleTypes = new Set(this.nodeTypeFilters());
    const collapsedRoots = this.activeCollapsedClusterIds();
    const visibleIds = new Set(
      this.nodes()
        .filter((node) => {
          if (
            !visibleTypes.has(node.type) ||
            (this.layoutMode() === 'dependencies' && node.type !== 'file')
          ) {
            return false;
          }
          const clusterRootId = this.viewClusterRootByNodeId.get(node.id);
          return (
            clusterRootId === undefined ||
            !collapsedRoots.has(clusterRootId) ||
            node.id === clusterRootId
          );
        })
        .map((node) => node.id),
    );
    if (!this.neighborhoodOnly()) {
      return visibleIds;
    }

    const selectedNode = this.selectedNode();
    const selectedEdge = this.selectedEdge();
    if (selectedNode !== null) {
      const neighborhoodIds = new Set<string>([selectedNode.id]);
      for (const edge of this.edges()) {
        if (edge.sourceId === selectedNode.id) {
          neighborhoodIds.add(edge.targetId);
        } else if (edge.targetId === selectedNode.id) {
          neighborhoodIds.add(edge.sourceId);
        }
      }
      return new Set([...visibleIds].filter((id) => neighborhoodIds.has(id)));
    }
    if (selectedEdge !== null) {
      return new Set(
        [selectedEdge.sourceId, selectedEdge.targetId].filter((id) => visibleIds.has(id)),
      );
    }
    return visibleIds;
  }

  private computeVisibleGraphEdgeCount(): number {
    const visibleNodeIds = this.visibleGraphNodeIds();
    const visibleClusterIds = new Set(
      [...visibleNodeIds]
        .map((nodeId) => this.viewClusterRootByNodeId.get(nodeId))
        .filter((clusterId): clusterId is string => clusterId !== undefined),
    );
    const selectedNodeId = this.neighborhoodOnly() ? this.selectedNode()?.id : undefined;
    const selectedEdgeId =
      this.neighborhoodOnly() && selectedNodeId === undefined ? this.selectedEdge()?.id : undefined;
    return countVisibleArchitectureEdges({
      edges: this.edges(),
      nodeById: this.masterNodeById,
      visibleNodeTypes: new Set(this.nodeTypeFilters()),
      visibleNodeIds,
      visibleClusterIds,
      clusterIdByNodeId: this.viewClusterRootByNodeId,
      collapsedClusterIds: this.activeCollapsedClusterIds(),
      visibleEdgeTypes: new Set(this.edgeTypeFilters()),
      dependencyNetwork: this.layoutMode() === 'dependencies',
      neighborhoodOnly: this.neighborhoodOnly(),
      ...(selectedNodeId === undefined ? {} : { selectedNodeId }),
      ...(selectedEdgeId === undefined ? {} : { selectedEdgeId }),
    });
  }

  graphLoadPercent(): number {
    const progress = this.graphLoadProgress();
    const total = progress.nodesTotal + progress.edgesTotal;
    return total === 0
      ? 100
      : Math.floor(((progress.nodesLoaded + progress.edgesLoaded) / total) * 100);
  }

  largeGraphWarning(): string {
    const { nodeCount, edgeCount } = this.summary().metrics;
    if (nodeCount < 2_500 && edgeCount < 10_000) {
      return '';
    }
    const renderingNote =
      nodeCount > 2_500
        ? 'Complete Architecture and Clustered Architecture use deterministic path-module positions at every size; the optional worker-backed Force-Directed layout also uses deterministic positions above 2,500 nodes.'
        : 'Complete Architecture and Clustered Architecture use a deterministic evidence-based module layout. The optional Force-Directed layout runs worker-backed fCoSE through 2,500 nodes.';
    return `Large graph: ${nodeCount.toLocaleString()} nodes and ${edgeCount.toLocaleString()} relationships are retained. Rendering and export can take longer in the desktop renderer. ${renderingNote} Use filters or focused scopes only for presentation; the complete graph remains available.`;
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

  resetLayout(): void {
    this.scheduleLayout(true);
  }

  toggleRelationshipFilters(): void {
    const filters = this.graphFilters?.nativeElement;
    if (filters !== undefined) {
      filters.open = !filters.open;
    }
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
    if (!GRAPH_LAYOUTS.some((layout) => layout === value)) {
      return;
    }
    const layout = value as GraphLayoutMode;
    const previous = this.layoutMode();
    this.layoutMode.set(layout);
    if (layout === 'clustered') {
      this.collapsedClusterIds.set([]);
    } else if (layout === 'architecture' && previous === 'clustered') {
      this.collapsedClusterIds.set(
        this.defaultCollapsedClusters(this.architectureClusters(), this.masterNodes().length),
      );
    }
    this.moduleExplorerRootId.set(null);
    const representationChanged =
      previous === 'dependencies' ||
      layout === 'dependencies' ||
      usesCompoundHierarchy(previous) !== usesCompoundHierarchy(layout);
    if (representationChanged && this.nodes().length > 0) {
      const selectedNodeId = this.selectedNode()?.id ?? null;
      const selectedEdgeId = this.selectedEdge()?.id ?? null;
      this.replaceGraphData(
        this.nodes(),
        this.edges(),
        this.status() === 'empty' ? 'empty' : 'success',
      );
      if (selectedNodeId !== null && this.nodeElementIdByGraphId.has(selectedNodeId)) {
        this.selectNodeById(selectedNodeId);
      } else if (selectedEdgeId !== null && this.edgeElementIdByGraphId.has(selectedEdgeId)) {
        this.selectEdgeById(selectedEdgeId);
      }
    } else {
      this.applyFilters();
      this.scheduleLayout(true);
    }
    this.scheduleClusterOverlay();
    void this.settingsService
      .update({ ...this.settingsService.settings(), defaultGraphLayout: layout })
      .catch(() => undefined);
  }

  setShowAllLabels(checked: boolean): void {
    this.showAllLabels.set(checked);
    this.cy?.nodes().toggleClass('show-all-labels', checked);
    this.labelZoomBand = null;
    if (this.cy !== null) {
      this.updateZoomAwareLabels(this.cy);
    }
  }

  setShowEdgeLabels(checked: boolean): void {
    this.showEdgeLabels.set(checked);
    this.cy?.edges().toggleClass('show-edge-labels', checked);
  }

  setExportScope(scope: string): void {
    if (scope === 'complete' || scope === 'current') {
      this.exportScope.set(scope);
    }
  }

  async toggleFullscreen(): Promise<void> {
    const target = this.graphCanvas.nativeElement.closest<HTMLElement>('.graph-explorer');
    if (target === null) {
      return;
    }
    this.viewportError.set('');
    try {
      if (document.fullscreenElement === target) {
        await document.exitFullscreen();
      } else {
        await target.requestFullscreen();
      }
      this.cy?.resize();
      this.fitGraph();
    } catch {
      this.viewportError.set('Fullscreen mode is unavailable in this environment.');
    }
  }

  async exportGraphSvg(): Promise<void> {
    this.exporting.set(true);
    this.exportError.set('');
    try {
      const document = createGraphSvgDocument(
        this.buildExportModel(),
        this.showAllLabels(),
        this.showEdgeLabels(),
        this.edgeTypeFilters().includes('contains'),
      );
      this.downloadBlob(
        new Blob([document.svg], { type: 'image/svg+xml;charset=utf-8' }),
        this.exportFileName('svg'),
      );
    } catch (error) {
      this.exportError.set(
        error instanceof Error ? error.message : 'RepoLens could not export this graph as SVG.',
      );
    } finally {
      this.exporting.set(false);
    }
  }

  async exportGraphPng(): Promise<void> {
    this.exporting.set(true);
    this.exportError.set('');
    let objectUrl: string | null = null;
    try {
      const document = createGraphSvgDocument(
        this.buildExportModel(),
        this.showAllLabels(),
        this.showEdgeLabels(),
        this.edgeTypeFilters().includes('contains'),
      );
      objectUrl = URL.createObjectURL(
        new Blob([document.svg], { type: 'image/svg+xml;charset=utf-8' }),
      );
      const image = new Image();
      await new Promise<void>((resolve, reject) => {
        image.onload = () => resolve();
        image.onerror = () => reject(new Error('The graph SVG could not be rasterized for PNG.'));
        image.src = objectUrl!;
      });
      const maxDimension = 4_096;
      const pixelBudget = 16_000_000;
      let scale = Math.min(2, maxDimension / Math.max(document.width, document.height));
      scale = Math.min(scale, Math.sqrt(pixelBudget / (document.width * document.height)));
      if (!Number.isFinite(scale) || scale <= 0) {
        throw new Error('The complete graph dimensions exceed safe PNG export bounds.');
      }
      const canvas = window.document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(document.width * scale));
      canvas.height = Math.max(1, Math.floor(document.height * scale));
      const context = canvas.getContext('2d');
      if (context === null) {
        throw new Error('The graph export canvas is unavailable.');
      }
      context.fillStyle = themeColor('--rl-background', '#111827');
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const png = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((blob) => {
          if (blob === null) {
            reject(new Error('The browser could not encode the graph PNG.'));
          } else {
            resolve(blob);
          }
        }, 'image/png');
      });
      this.downloadBlob(png, this.exportFileName('png'));
    } catch (error) {
      this.exportError.set(
        error instanceof Error ? error.message : 'RepoLens could not export this graph as PNG.',
      );
    } finally {
      if (objectUrl !== null) {
        URL.revokeObjectURL(objectUrl);
      }
      this.exporting.set(false);
    }
  }

  async exportGraphJson(): Promise<void> {
    this.exporting.set(true);
    this.exportError.set('');
    try {
      const json = await this.graphService.exportJson(this.projectId());
      if (json === null) {
        throw new Error('The complete graph JSON is no longer available in memory.');
      }
      this.downloadBlob(
        new Blob([json], { type: 'application/json;charset=utf-8' }),
        this.exportFileName('json'),
      );
    } catch (error) {
      this.exportError.set(
        error instanceof Error
          ? error.message
          : 'RepoLens could not export the complete graph JSON.',
      );
    } finally {
      this.exporting.set(false);
    }
  }

  private buildExportModel(): GraphExportModel {
    if (this.exportScope() === 'current') {
      const cy = this.cy;
      if (cy === null) {
        throw new Error('There is no focused graph view to export.');
      }
      const visibleNodeIds = new Set<string>();
      const positions = new Map<string, GraphPoint>();
      cy.nodes(':visible').forEach((element) => {
        const graphId = element.data('graphId');
        if (typeof graphId === 'string') {
          visibleNodeIds.add(graphId);
          positions.set(graphId, element.position());
        }
      });
      const visibleEdgeIds = new Set(
        cy.edges(':visible').map((element) => element.data('graphId') as string),
      );
      const nodes = this.nodes().filter((node) => visibleNodeIds.has(node.id));
      const edges = this.edges().filter((edge) => visibleEdgeIds.has(edge.id));
      const includeClusterOverlay =
        this.mode() === 'overview' &&
        this.layoutMode() === 'architecture' &&
        this.clusterOverlayRegions.length > 0;
      return {
        nodes,
        edges,
        positions,
        ...(includeClusterOverlay
          ? {
              clusterRegions: this.clusterOverlayRegions,
              clusterLinks: this.visibleClusterOverlayLinks(),
            }
          : {}),
      };
    }

    if (!this.masterGraphLoaded()) {
      throw new Error('Wait for the complete validated graph snapshot to finish loading.');
    }
    const nodes = this.masterNodes();
    const edges = this.masterEdges();
    const positions = new Map<string, GraphPoint>();
    if (
      this.mode() === 'overview' &&
      (this.layoutMode() === 'architecture' ||
        this.layoutMode() === 'clustered' ||
        this.layoutMode() === 'hierarchical') &&
      this.cy !== null &&
      this.cy.nodes().length === nodes.length
    ) {
      this.cy.nodes().forEach((element) => {
        const graphId = element.data('graphId');
        if (typeof graphId === 'string') {
          positions.set(graphId, element.position());
        }
      });
    }
    if (positions.size !== nodes.length) {
      positions.clear();
      const plan = prepareGraphLayout(nodes, edges, 'architecture');
      for (const [id, position] of plan.positions) {
        positions.set(id, position);
      }
    }
    return { nodes, edges, positions };
  }

  private exportFileName(extension: 'svg' | 'png' | 'json'): string {
    const scope = extension === 'json' ? 'complete' : this.exportScope();
    return `repolens-${scope}-architecture-${this.projectId()}.${extension}`;
  }

  private downloadBlob(blob: Blob, fileName: string): void {
    const url = URL.createObjectURL(blob);
    const link = window.document.createElement('a');
    link.href = url;
    link.download = fileName;
    link.hidden = true;
    window.document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  setNeighborhoodOnly(checked: boolean): void {
    this.neighborhoodOnly.set(checked);
    this.applyClusterVisibility();
    this.applyNeighborhoodOnly();
    this.scheduleClusterOverlay(true);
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

  groupedRecordCount(node: GraphNode): number {
    return this.groupedCountByNodeId.get(node.id) ?? 1;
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
    this.inspectorRelationshipTotal.set(localEdges.length);
    this.inspectorRelationshipsTruncated.set(false);
    this.inspectorError.set('');
    if (this.masterGraphLoaded()) {
      const masterEdges = this.masterIncidentEdges.get(node.id) ?? [];
      const orderedEdges = [...masterEdges].sort((left, right) => {
        const leftParent = left.type === 'contains' && left.targetId === node.id ? 0 : 1;
        const rightParent = right.type === 'contains' && right.targetId === node.id ? 0 : 1;
        return leftParent - rightParent;
      });
      this.inspectorNodes.set(this.masterNodes());
      this.inspectorEdges.set(orderedEdges.slice(0, MAX_INSPECTOR_RELATIONSHIPS));
      this.inspectorRelationshipTotal.set(masterEdges.length);
      this.inspectorRelationshipsTruncated.set(masterEdges.length > MAX_INSPECTOR_RELATIONSHIPS);
      this.inspectorLoading.set(false);
      return;
    }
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
      this.inspectorEdges.set(result.edges.slice(0, MAX_INSPECTOR_RELATIONSHIPS));
      this.inspectorRelationshipTotal.set(result.edges.length);
      this.inspectorRelationshipsTruncated.set(
        result.edgesTruncated ||
          result.nodesTruncated ||
          result.edges.length > MAX_INSPECTOR_RELATIONSHIPS,
      );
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
      layoutMode: this.layoutMode(),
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
      collapsedClusterIds: this.collapsedClusterIds(),
      moduleExplorerRootId: this.moduleExplorerRootId(),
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
    this.layoutMode.set(snapshot.layoutMode);
    this.collapsedClusterIds.set(snapshot.collapsedClusterIds);
    this.moduleExplorerRootId.set(snapshot.moduleExplorerRootId);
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
    validateGraphHierarchy(nodes, edges);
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
    this.validateGraphData(nodes, edges);
    const architecturePlan = prepareGraphLayout(nodes, edges, 'architecture');
    const viewOverview = deriveArchitectureOverview(
      nodes,
      edges,
      architecturePlan.parentByNodeId,
      architecturePlan.rootByNodeId,
    );
    const groupCountsByNodeId = new Map(
      viewOverview.clusters.map((cluster) => [cluster.rootNodeId, cluster.totalCount]),
    );
    const layoutMode = this.layoutMode();
    const projection = projectGraphRepresentation(nodes, edges, layoutMode);
    const initialLayout =
      layoutMode === 'architecture' || layoutMode === 'clustered'
        ? architecturePlan
        : prepareGraphLayout(projection.nodes, projection.edges, layoutMode);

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
    this.inspectorRelationshipTotal.set(0);
    this.inspectorError.set('');
    this.inspectorLoading.set(false);
    this.status.set(status);
    if (nodes.length === 0) {
      return;
    }

    this.groupedCountByNodeId = groupCountsByNodeId;
    this.viewClusterRootByNodeId = new Map(viewOverview.clusterIdByNodeId);
    const bundle = createCytoscapeElements(projection.nodes, projection.edges, initialLayout, {
      useCompoundHierarchy: usesCompoundHierarchy(layoutMode),
      representation: layoutMode === 'dependencies' ? 'dependencies' : 'architecture',
      groupCountsByNodeId,
    });
    this.nodeElementIdByGraphId = new Map(bundle.nodeElementIdByGraphId);
    this.edgeElementIdByGraphId = new Map(bundle.edgeElementIdByGraphId);
    const cy = this.cytoscapeFactory({
      container: this.graphCanvas.nativeElement,
      elements: [],
      style: createCytoscapeStyles(),
      // The empty core's null layout is a no-op; the selected strategy runs once after elements are added.
      layout: { name: 'null' },
      minZoom: 0.08,
      maxZoom: 3,
      userZoomingEnabled: true,
      userPanningEnabled: true,
      autoungrabify: false,
      autounselectify: true,
      boxSelectionEnabled: false,
    });
    cy.add(bundle.elements);
    this.cy = cy;
    this.bindCytoscapeEvents();
    this.applyFilters();
    this.cy.nodes().toggleClass('show-all-labels', this.showAllLabels());
    this.cy.edges().toggleClass('show-edge-labels', this.showEdgeLabels());
    this.updateZoomAwareLabels(this.cy);
    this.scheduleLayout(true);
  }

  private bindCytoscapeEvents(): void {
    const cy = this.cy;
    if (cy === null) {
      return;
    }
    cy.on('pan', () => {
      this.scheduleClusterOverlay();
    });
    cy.on('zoom', () => {
      this.updateZoomAwareLabels(cy);
      this.scheduleClusterOverlay();
    });
    cy.on('dragfree', 'node', () => {
      this.labelZoomBand = null;
      this.updateZoomAwareLabels(cy);
      this.scheduleClusterOverlay(true);
    });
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
    this.applyClusterVisibility();
    this.applyNeighborhoodOnly();
    this.labelZoomBand = null;
    this.updateZoomAwareLabels(cy);
    this.scheduleClusterOverlay(true);
  }

  private applyClusterVisibility(): void {
    const cy = this.cy;
    if (cy === null) {
      return;
    }
    const collapsedRoots = this.activeCollapsedClusterIds();
    cy.nodes().forEach((node) => {
      const graphId = node.data('graphId');
      const rootId =
        typeof graphId === 'string' ? this.viewClusterRootByNodeId.get(graphId) : undefined;
      node.toggleClass(
        'collapsed-out',
        rootId !== undefined && collapsedRoots.has(rootId) && graphId !== rootId,
      );
    });
    cy.edges().forEach((edge) => {
      const sourceId = edge.source().data('graphId');
      const targetId = edge.target().data('graphId');
      const sourceRoot =
        typeof sourceId === 'string' ? this.viewClusterRootByNodeId.get(sourceId) : undefined;
      const targetRoot =
        typeof targetId === 'string' ? this.viewClusterRootByNodeId.get(targetId) : undefined;
      const edgeType = edge.data('type') as GraphEdgeType;
      const hiddenEndpoint =
        (sourceRoot !== undefined && collapsedRoots.has(sourceRoot) && sourceId !== sourceRoot) ||
        (targetRoot !== undefined && collapsedRoots.has(targetRoot) && targetId !== targetRoot);
      const replacedByClusterLink =
        !this.neighborhoodOnly() &&
        edgeType !== 'contains' &&
        sourceRoot !== undefined &&
        targetRoot !== undefined &&
        sourceRoot !== targetRoot &&
        (collapsedRoots.has(sourceRoot) || collapsedRoots.has(targetRoot));
      edge.toggleClass('collapsed-out', hiddenEndpoint || replacedByClusterLink);
    });
  }

  private scheduleClusterOverlay(rebuildBounds = false): void {
    if (rebuildBounds) {
      this.clusterOverlayBoundsDirty = true;
    }
    if (this.overlayFrame !== null || this.destroyed) {
      return;
    }
    this.overlayFrame = window.requestAnimationFrame(() => {
      this.overlayFrame = null;
      this.drawClusterOverlay();
    });
  }

  private drawClusterOverlay(): void {
    const canvas = this.clusterOverlayCanvas?.nativeElement;
    if (canvas === undefined || typeof window.CanvasRenderingContext2D === 'undefined') {
      return;
    }
    const width = this.graphCanvas.nativeElement.clientWidth;
    const height = this.graphCanvas.nativeElement.clientHeight;
    const pixelRatio = Math.max(1, window.devicePixelRatio || 1);
    const pixelWidth = Math.max(1, Math.round(width * pixelRatio));
    const pixelHeight = Math.max(1, Math.round(height * pixelRatio));
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    }
    const context = canvas.getContext('2d');
    if (context === null) {
      return;
    }
    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    context.clearRect(0, 0, width, height);
    const cy = this.cy;
    if (
      cy === null ||
      this.mode() !== 'overview' ||
      (this.layoutMode() !== 'architecture' && this.layoutMode() !== 'clustered')
    ) {
      this.clusterOverlayRegions = [];
      this.clusterOverlayRegionById.clear();
      return;
    }

    if (this.clusterOverlayBoundsDirty) {
      const boundsByCluster = new Map<
        string,
        { minX: number; minY: number; maxX: number; maxY: number }
      >();
      const clusterById = new Map(
        this.architectureClusters().map((cluster) => [cluster.rootNodeId, cluster]),
      );
      cy.nodes(':visible').forEach((node) => {
        const graphId = node.data('graphId');
        const clusterId =
          typeof graphId === 'string' ? this.viewClusterRootByNodeId.get(graphId) : undefined;
        if (clusterId === undefined || !clusterById.has(clusterId)) {
          return;
        }
        const bounds = node.boundingBox({ includeLabels: false, includeEdges: false });
        const current = boundsByCluster.get(clusterId) ?? {
          minX: Number.POSITIVE_INFINITY,
          minY: Number.POSITIVE_INFINITY,
          maxX: Number.NEGATIVE_INFINITY,
          maxY: Number.NEGATIVE_INFINITY,
        };
        current.minX = Math.min(current.minX, bounds.x1);
        current.minY = Math.min(current.minY, bounds.y1);
        current.maxX = Math.max(current.maxX, bounds.x2);
        current.maxY = Math.max(current.maxY, bounds.y2);
        boundsByCluster.set(clusterId, current);
      });
      this.clusterOverlayRegions = [...boundsByCluster.entries()]
        .map(([rootNodeId, bounds]): ClusterOverlayRegion | null => {
          const cluster = clusterById.get(rootNodeId);
          const rootElementId = this.nodeElementIdByGraphId.get(rootNodeId);
          const rootElement = rootElementId === undefined ? null : cy.getElementById(rootElementId);
          if (
            cluster === undefined ||
            rootElement === null ||
            rootElement.length === 0 ||
            !Number.isFinite(bounds.minX) ||
            !Number.isFinite(bounds.minY)
          ) {
            return null;
          }
          return {
            rootNodeId,
            x1: bounds.minX,
            y1: bounds.minY,
            x2: bounds.maxX,
            y2: bounds.maxY,
            label: cluster.label,
            count: cluster.totalCount,
            color: String(rootElement.data('color') ?? '#60a5fa'),
          };
        })
        .filter((region): region is ClusterOverlayRegion => region !== null);
      this.clusterOverlayRegionById = new Map(
        this.clusterOverlayRegions.map((region) => [region.rootNodeId, region]),
      );
      this.clusterOverlayBoundsDirty = false;
    }

    const zoom = cy.zoom();
    const pan = cy.pan();
    const toScreenX = (x: number): number => x * zoom + pan.x;
    const toScreenY = (y: number): number => y * zoom + pan.y;
    const regionById = this.clusterOverlayRegionById;
    for (const region of this.clusterOverlayRegions) {
      const padding = Math.max(10, Math.min(28, 18 * zoom));
      const x1 = toScreenX(region.x1) - padding;
      const y1 = toScreenY(region.y1) - padding - 17;
      const x2 = toScreenX(region.x2) + padding;
      const y2 = toScreenY(region.y2) + padding;
      if (x2 < -80 || y2 < -30 || x1 > width + 80 || y1 > height + 30) {
        continue;
      }
      drawRoundedOutline(context, x1, y1, x2 - x1, y2 - y1, 18);
      context.fillStyle = colorWithAlpha(region.color, 0.045);
      context.fill();
      context.strokeStyle = colorWithAlpha(region.color, 0.3);
      context.lineWidth = 1;
      context.stroke();
    }

    let linkIndex = 0;
    for (const link of this.visibleClusterOverlayLinks()) {
      const source = regionById.get(link.sourceClusterId);
      const target = regionById.get(link.targetClusterId);
      if (source === undefined || target === undefined) {
        continue;
      }
      const startX = toScreenX((source.x1 + source.x2) / 2);
      const startY = toScreenY((source.y1 + source.y2) / 2);
      const endX = toScreenX((target.x1 + target.x2) / 2);
      const endY = toScreenY((target.y1 + target.y2) / 2);
      if (
        (startX < -100 && endX < -100) ||
        (startX > width + 100 && endX > width + 100) ||
        (startY < -100 && endY < -100) ||
        (startY > height + 100 && endY > height + 100)
      ) {
        continue;
      }
      const dx = endX - startX;
      const dy = endY - startY;
      const length = Math.max(1, Math.hypot(dx, dy));
      const curve = 24 + (linkIndex % 3) * 10;
      const controlX = (startX + endX) / 2 - (dy / length) * curve;
      const controlY = (startY + endY) / 2 + (dx / length) * curve;
      context.beginPath();
      context.moveTo(startX, startY);
      context.quadraticCurveTo(controlX, controlY, endX, endY);
      context.strokeStyle = colorWithAlpha(edgeColor(link.type), 0.38);
      context.lineWidth = Math.min(4, 1.2 + Math.log2(link.count + 1) * 0.55);
      context.stroke();
      drawCanvasArrow(context, controlX, controlY, endX, endY, context.strokeStyle);
      if (zoom >= 0.38) {
        context.font = '600 10px Inter, system-ui, sans-serif';
        context.textAlign = 'center';
        context.textBaseline = 'middle';
        context.fillStyle = colorWithAlpha(themeColor('--rl-background', '#111827'), 0.9);
        context.fillRect((startX + endX) / 2 - 13, (startY + endY) / 2 - 8, 26, 16);
        context.fillStyle = themeColor('--rl-secondary-text', '#9ca3af');
        context.fillText(String(link.count), (startX + endX) / 2, (startY + endY) / 2);
      }
      linkIndex += 1;
    }

    if (zoom >= 0.28) {
      context.font = '650 11px Inter, system-ui, sans-serif';
      context.textAlign = 'left';
      context.textBaseline = 'middle';
      const labelCells = new Map<
        string,
        Array<{ x1: number; y1: number; x2: number; y2: number }>
      >();
      const cellSize = 128;
      let labelsDrawn = 0;
      for (const region of this.clusterOverlayRegions) {
        if (labelsDrawn >= 180) {
          break;
        }
        const centerX = toScreenX((region.x1 + region.x2) / 2);
        const y = toScreenY(region.y1) - Math.max(10, Math.min(18, 11 * zoom));
        if (centerX < -100 || centerX > width + 100 || y < -18 || y > height + 18) {
          continue;
        }
        const clusterWidth = Math.max(0, (region.x2 - region.x1) * zoom);
        const maximumTextWidth = Math.max(80, Math.min(320, width * 0.42, clusterWidth + 24));
        const countSuffix = ` · ${region.count.toLocaleString()}`;
        let pathLabel = region.label;
        const segments = pathLabel.split('/');
        while (
          segments.length > 1 &&
          context.measureText(`${pathLabel}${countSuffix}`).width > maximumTextWidth
        ) {
          segments.shift();
          pathLabel = `…/${segments.join('/')}`;
        }
        let label = `${pathLabel}${countSuffix}`;
        if (context.measureText(label).width > maximumTextWidth) {
          while (
            pathLabel.length > 4 &&
            context.measureText(`${pathLabel}…${countSuffix}`).width > maximumTextWidth
          ) {
            pathLabel = pathLabel.slice(0, -1);
          }
          label = `${pathLabel}…${countSuffix}`;
        }
        const textWidth = Math.min(maximumTextWidth, context.measureText(label).width + 12);
        const rect = {
          x1: centerX - textWidth / 2,
          y1: y - 9,
          x2: centerX + textWidth / 2,
          y2: y + 9,
        };
        const minCellX = Math.floor(rect.x1 / cellSize);
        const maxCellX = Math.floor(rect.x2 / cellSize);
        const minCellY = Math.floor(rect.y1 / cellSize);
        const maxCellY = Math.floor(rect.y2 / cellSize);
        let overlaps = false;
        for (let x = minCellX; x <= maxCellX && !overlaps; x += 1) {
          for (let cellY = minCellY; cellY <= maxCellY && !overlaps; cellY += 1) {
            for (const existing of labelCells.get(`${x}:${cellY}`) ?? []) {
              if (
                existing.x1 < rect.x2 &&
                existing.x2 > rect.x1 &&
                existing.y1 < rect.y2 &&
                existing.y2 > rect.y1
              ) {
                overlaps = true;
                break;
              }
            }
          }
        }
        if (overlaps) {
          continue;
        }
        for (let x = minCellX; x <= maxCellX; x += 1) {
          for (let cellY = minCellY; cellY <= maxCellY; cellY += 1) {
            const cell = labelCells.get(`${x}:${cellY}`) ?? [];
            cell.push(rect);
            labelCells.set(`${x}:${cellY}`, cell);
          }
        }
        context.fillStyle = colorWithAlpha(themeColor('--rl-background', '#111827'), 0.88);
        context.fillRect(rect.x1, rect.y1, textWidth, 18);
        context.fillStyle = themeColor('--rl-text', '#f3f4f6');
        context.fillText(label, rect.x1 + 6, y, Math.max(20, textWidth - 12));
        labelsDrawn += 1;
      }
    }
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
    this.labelZoomBand = null;
    this.updateZoomAwareLabels(cy);
    this.scheduleClusterOverlay(true);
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
    this.scheduleClusterOverlay(true);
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

  private updateZoomAwareLabels(cy: cytoscape.Core): void {
    const zoom = cy.zoom();
    const band = zoom < 0.36 ? 'low' : zoom < 0.9 ? 'medium' : 'high';
    if (this.labelZoomBand === band) {
      return;
    }
    this.labelZoomBand = band;
    const visibleNodes = cy.nodes(':visible').toArray();
    const showEveryLabel = this.showAllLabels() || visibleNodes.length <= 90;
    const selectedId = this.selectedNode()?.id;
    const selectedNeighbors = new Set<string>();
    if (selectedId !== undefined) {
      selectedNeighbors.add(selectedId);
      const elementId = this.nodeElementIdByGraphId.get(selectedId);
      if (elementId !== undefined) {
        cy.getElementById(elementId)
          .neighborhood()
          .nodes()
          .forEach((neighbor) => {
            const graphId = neighbor.data('graphId');
            if (typeof graphId === 'string') {
              selectedNeighbors.add(graphId);
            }
          });
      }
    }
    const candidates = visibleNodes
      .filter((node) => {
        const graphId = node.data('graphId');
        const isClusterRoot =
          typeof graphId === 'string' && this.viewClusterRootByNodeId.get(graphId) === graphId;
        const type = node.data('type') as GraphNodeType;
        if (showEveryLabel || selectedNeighbors.has(String(graphId))) {
          return true;
        }
        if (band === 'low') {
          return isClusterRoot || type === 'project';
        }
        if (band === 'medium') {
          return isClusterRoot || type === 'folder' || type === 'service' || type === 'component';
        }
        return visibleNodes.length <= 700 || isClusterRoot || type === 'folder';
      })
      .sort((left, right) => {
        const leftId = String(left.data('graphId'));
        const rightId = String(right.data('graphId'));
        const leftSelected = selectedNeighbors.has(leftId) ? 1 : 0;
        const rightSelected = selectedNeighbors.has(rightId) ? 1 : 0;
        if (leftSelected !== rightSelected) {
          return rightSelected - leftSelected;
        }
        const leftRoot = this.viewClusterRootByNodeId.get(leftId) === leftId ? 1 : 0;
        const rightRoot = this.viewClusterRootByNodeId.get(rightId) === rightId ? 1 : 0;
        return rightRoot - leftRoot || right.degree(false) - left.degree(false);
      });

    const cells = new Map<string, Array<{ x1: number; y1: number; x2: number; y2: number }>>();
    const cellSize = 128;
    const visibleLabels = new Map<string, string>();
    for (const node of candidates) {
      const graphId = node.data('graphId');
      if (typeof graphId !== 'string') {
        continue;
      }
      const fullLabel = String(node.data('label') ?? '');
      const compactLabel = String(node.data('shortLabel') ?? fullLabel);
      const label = this.showAllLabels() || band === 'high' ? fullLabel : compactLabel;
      if (label.length === 0) {
        continue;
      }
      const position = node.renderedPosition();
      const width = Math.min(260, Math.max(28, label.length * 6.7));
      const height = 18;
      const nodeHeight = node.renderedHeight();
      const rect = {
        x1: position.x - width / 2,
        y1: position.y + nodeHeight / 2 + 2,
        x2: position.x + width / 2,
        y2: position.y + nodeHeight / 2 + height + 2,
      };
      const minCellX = Math.floor(rect.x1 / cellSize);
      const maxCellX = Math.floor(rect.x2 / cellSize);
      const minCellY = Math.floor(rect.y1 / cellSize);
      const maxCellY = Math.floor(rect.y2 / cellSize);
      let collides = false;
      for (let x = minCellX; x <= maxCellX && !collides; x += 1) {
        for (let y = minCellY; y <= maxCellY && !collides; y += 1) {
          for (const existing of cells.get(`${x}:${y}`) ?? []) {
            if (
              existing.x1 < rect.x2 &&
              existing.x2 > rect.x1 &&
              existing.y1 < rect.y2 &&
              existing.y2 > rect.y1
            ) {
              collides = true;
              break;
            }
          }
        }
      }
      const isSelected = selectedNeighbors.has(graphId);
      if (collides && !isSelected) {
        continue;
      }
      visibleLabels.set(graphId, label);
      for (let x = minCellX; x <= maxCellX; x += 1) {
        for (let y = minCellY; y <= maxCellY; y += 1) {
          const cell = cells.get(`${x}:${y}`) ?? [];
          cell.push(rect);
          cells.set(`${x}:${y}`, cell);
        }
      }
    }
    cy.nodes().forEach((node) => {
      const graphId = node.data('graphId');
      const label = typeof graphId === 'string' ? (visibleLabels.get(graphId) ?? '') : '';
      if (node.data('displayLabel') !== label) {
        node.data('displayLabel', label);
      }
    });
  }

  private scheduleLayout(fit: boolean): void {
    const cy = this.cy;
    if (cy === null) {
      return;
    }
    if (this.layoutTimer !== null) {
      window.clearTimeout(this.layoutTimer);
      this.layoutTimer = null;
    }
    const previousLayout = this.activeLayout;
    previousLayout?.stop();
    if (this.activeLayout === previousLayout) {
      this.activeLayout = null;
    }
    this.stopActiveLayoutWorker?.();
    const revision = ++this.layoutRevision;
    this.layoutProgress.set(true);
    this.layoutTimer = window.setTimeout(() => {
      this.layoutTimer = null;
      if (this.cy !== cy || cy.destroyed() || revision !== this.layoutRevision) {
        if (revision === this.layoutRevision) {
          this.layoutProgress.set(false);
        }
        return;
      }
      void this.runLayout(cy, revision)
        .then(() => {
          if (revision !== this.layoutRevision || this.cy !== cy || cy.destroyed()) {
            return;
          }
          if (fit) {
            this.fitGraph();
          }
          this.scheduleClusterOverlay(true);
          if (isDevMode() && cy.container() !== null) {
            this.logLayoutDiagnostics(cy);
          }
        })
        .catch((error: unknown) => {
          if (revision === this.layoutRevision && this.cy === cy) {
            this.layoutFallbackWarning.set(
              error instanceof Error ? error.message : 'The selected graph layout could not run.',
            );
          }
        })
        .finally(() => {
          if (revision === this.layoutRevision) {
            this.layoutProgress.set(false);
          }
        });
    }, 0);
  }

  cancelLayout(): void {
    if (!this.layoutProgress()) {
      return;
    }
    this.layoutRevision += 1;
    if (this.layoutTimer !== null) {
      window.clearTimeout(this.layoutTimer);
      this.layoutTimer = null;
    }
    const activeLayout = this.activeLayout;
    this.activeLayout = null;
    activeLayout?.stop();
    this.stopActiveLayoutWorker?.();
    this.layoutProgress.set(false);
    this.layoutFallbackWarning.set(
      'Layout cancelled. The complete validated graph and its relationships remain unchanged.',
    );
  }

  private async runLayout(cy: cytoscape.Core, revision: number): Promise<void> {
    const visible = cy.elements(':visible');
    if (visible.length === 0) {
      return;
    }
    const mode = this.layoutMode();
    const projection = projectGraphRepresentation(this.nodes(), this.edges(), mode);
    const plan = prepareGraphLayout(projection.nodes, projection.edges, mode);
    this.layoutFallbackWarning.set(plan.fallbackReason ?? '');
    if (revision !== this.layoutRevision || this.cy !== cy || cy.destroyed()) {
      return;
    }

    if (plan.strategy === 'preset') {
      this.applyPositions(cy, plan.positions);
      cy.layout({ name: 'preset', fit: false, animate: false }).run();
      return;
    }

    if (plan.strategy === 'fcose' || plan.strategy === 'cose') {
      await this.runForceLayoutInWorker(cy, visible, plan.strategy, revision);
      return;
    }

    if (mode === 'application-flow') {
      const flowEdges = cy.edges(
        '[type = "imports"]:visible, [type = "exports"]:visible, [type = "calls"]:visible, [type = "api-call"]:visible, [type = "uses-model"]:visible',
      );
      if (flowEdges.length === 0) {
        this.layoutFallbackWarning.set(
          'The analyzer has not emitted supported execution-flow relationships for this project. No connections were inferred; all validated records remain visible.',
        );
        return;
      }
      const flowNodes = flowEdges.connectedNodes();
      const roots = this.nodesWithoutIncomingEdges(flowNodes, flowEdges);
      await this.runCytoscapeLayout(cy, flowNodes.union(flowEdges), {
        name: 'breadthfirst',
        directed: true,
        roots: roots.length > 0 ? roots : undefined,
        direction: 'rightward',
        fit: false,
        padding: 60,
        spacingFactor: 1.35,
        avoidOverlap: true,
        animate: false,
      });
      return;
    }

    if (mode === 'radial') {
      await this.runCytoscapeLayout(cy, visible, {
        name: 'concentric',
        fit: false,
        avoidOverlap: true,
        minNodeSpacing: 50,
        concentric: (node) => {
          const type = node.data('type') as GraphNodeType;
          if (type === 'project') return 6;
          if (type === 'folder') return 5;
          if (type === 'file') return 4;
          return 2;
        },
        levelWidth: (nodes) => Math.max(1, Math.sqrt(nodes.length)),
        animate: false,
      });
    }
  }

  private async runForceLayoutInWorker(
    cy: cytoscape.Core,
    elements: cytoscape.CollectionReturnValue,
    layout: 'cose' | 'fcose',
    revision: number,
  ): Promise<void> {
    const visibleNodes = elements.nodes();
    const nodes: GraphLayoutWorkerNode[] = visibleNodes.map((node) => {
      const rawSize = node.data('size');
      const size = typeof rawSize === 'number' && Number.isFinite(rawSize) ? rawSize : 28;
      const rawLabel = node.data('label');
      const label = typeof rawLabel === 'string' ? rawLabel : String(node.data('shortLabel') ?? '');
      const estimatedLabelWidth = Math.min(260, Math.max(size, label.length * 7 + 20));
      const estimatedLabelLines = Math.min(3, Math.max(1, Math.ceil((label.length * 7) / 220)));
      return {
        id: node.id(),
        type: node.data('type') as GraphNodeType,
        width: estimatedLabelWidth,
        height: size + estimatedLabelLines * 16,
      };
    });
    if (nodes.length === 0) {
      return;
    }
    const visibleNodeIds = new Set(nodes.map((node) => node.id));
    const edges: GraphLayoutWorkerEdge[] = [];
    elements.edges().forEach((edge) => {
      const source = edge.source().id();
      const target = edge.target().id();
      if (visibleNodeIds.has(source) && visibleNodeIds.has(target)) {
        edges.push({
          id: edge.id(),
          source,
          target,
          type: edge.data('type') as GraphEdgeType,
        });
      }
    });
    const request: GraphLayoutWorkerRequest = {
      requestId: ++this.layoutWorkerSequence,
      layout,
      nodes,
      edges,
    };

    let worker: Worker;
    try {
      worker = this.layoutWorkerFactory();
    } catch {
      this.layoutFallbackWarning.set(
        'The background layout worker could not start. The force layout is running in the renderer and may take longer.',
      );
      await loadForceLayoutExtensions();
      await this.runCytoscapeLayout(cy, elements, forceLayoutOptions(layout, nodes.length));
      return;
    }

    const positions = await new Promise<ReadonlyMap<string, GraphPoint> | null>(
      (resolve, reject) => {
        let finished = false;
        let timeout: number | null = null;
        let cancel = (): void => undefined;
        let onMessage: (event: MessageEvent<GraphLayoutWorkerResponse>) => void = () => undefined;
        let onError: (event: ErrorEvent) => void = () => undefined;
        let onMessageError = (): void => undefined;
        const cleanup = (): void => {
          if (timeout !== null) {
            window.clearTimeout(timeout);
          }
          worker.removeEventListener('message', onMessage);
          worker.removeEventListener('error', onError);
          worker.removeEventListener('messageerror', onMessageError);
          worker.terminate();
          if (this.activeLayoutWorker === worker) {
            this.activeLayoutWorker = null;
          }
          if (this.stopActiveLayoutWorker === cancel) {
            this.stopActiveLayoutWorker = null;
          }
        };
        const finish = (result: ReadonlyMap<string, GraphPoint> | null): void => {
          if (finished) {
            return;
          }
          finished = true;
          cleanup();
          resolve(result);
        };
        const fail = (error: Error): void => {
          if (finished) {
            return;
          }
          finished = true;
          cleanup();
          reject(error);
        };
        cancel = (): void => finish(null);
        onMessage = (event): void => {
          const response = event.data;
          if (response.requestId !== request.requestId) {
            return;
          }
          if ('error' in response) {
            fail(new Error(response.error));
            return;
          }
          const layoutPositions = new Map<string, GraphPoint>();
          for (const position of response.positions) {
            if (
              !visibleNodeIds.has(position.id) ||
              layoutPositions.has(position.id) ||
              !Number.isFinite(position.x) ||
              !Number.isFinite(position.y)
            ) {
              fail(new Error('The background layout returned invalid node positions.'));
              return;
            }
            layoutPositions.set(position.id, { x: position.x, y: position.y });
          }
          if (layoutPositions.size !== nodes.length) {
            fail(new Error('The background layout did not return every visible node position.'));
            return;
          }
          finish(layoutPositions);
        };
        onError = (event): void => {
          event.preventDefault();
          fail(new Error('The background graph layout worker failed.'));
        };
        onMessageError = (): void =>
          fail(new Error('The background graph layout response could not be read.'));
        this.activeLayoutWorker = worker;
        this.stopActiveLayoutWorker = cancel;
        worker.addEventListener('message', onMessage);
        worker.addEventListener('error', onError);
        worker.addEventListener('messageerror', onMessageError);
        timeout = window.setTimeout(() => {
          this.layoutFallbackWarning.set(
            `The ${this.layoutMode()} layout exceeded ${Math.round(LAYOUT_TIMEOUT_MS / 1_000)} seconds and was stopped. The complete graph remains intact.`,
          );
          cancel();
        }, LAYOUT_TIMEOUT_MS);
        try {
          worker.postMessage(request);
        } catch {
          fail(new Error('The background layout could not receive the visible graph.'));
        }
      },
    );

    if (
      positions === null ||
      revision !== this.layoutRevision ||
      this.cy !== cy ||
      cy.destroyed()
    ) {
      return;
    }
    cy.batch(() => {
      for (const node of visibleNodes) {
        const position = positions.get(node.id());
        if (position !== undefined) {
          node.position(position);
        }
      }
    });
  }

  private logLayoutDiagnostics(cy: cytoscape.Core): void {
    const projection = projectGraphRepresentation(this.nodes(), this.edges(), this.layoutMode());
    const plan = prepareGraphLayout(projection.nodes, projection.edges, this.layoutMode());
    const estimated = diagnoseGraphLayout(projection.nodes, projection.edges, plan, {
      width: cy.width(),
      height: cy.height(),
    });
    const nonFinitePositions: string[] = [];
    const compoundBoundsViolations: string[] = [];
    const invalidEdgeEndpoints: string[] = [];

    cy.nodes().forEach((element) => {
      const position = element.position();
      if (!Number.isFinite(position.x) || !Number.isFinite(position.y)) {
        nonFinitePositions.push(String(element.data('graphId')));
      }
      if (!element.isChild()) {
        return;
      }
      const parent = element.parent();
      if (parent.length === 0 || parent.data('type') === 'project') {
        return;
      }
      const childBounds = element.boundingBox({ includeLabels: true });
      const parentBounds = parent.boundingBox({ includeLabels: true });
      if (
        childBounds.x1 < parentBounds.x1 - 1 ||
        childBounds.x2 > parentBounds.x2 + 1 ||
        childBounds.y1 < parentBounds.y1 - 1 ||
        childBounds.y2 > parentBounds.y2 + 1
      ) {
        compoundBoundsViolations.push(
          `${String(parent.data('graphId'))} → ${String(element.data('graphId'))}`,
        );
      }
    });
    cy.edges().forEach((edge) => {
      if (edge.source().length === 0 || edge.target().length === 0) {
        invalidEdgeEndpoints.push(String(edge.data('graphId')));
      }
    });

    const visibleNodes = cy.nodes(':visible');
    const visibleBounds = visibleNodes.boundingBox({ includeLabels: true });
    const fitScale =
      visibleBounds.w > 0 && visibleBounds.h > 0
        ? Math.min(cy.width() / visibleBounds.w, cy.height() / visibleBounds.h)
        : 0;
    const actualViewportUtilization =
      cy.width() > 0 && cy.height() > 0
        ? (visibleBounds.w * fitScale * (visibleBounds.h * fitScale)) / (cy.width() * cy.height())
        : null;

    console.debug('[RepoLens] Graph layout diagnostics', {
      mode: this.layoutMode(),
      renderedNodes: cy.nodes().length,
      renderedEdges: cy.edges().length,
      invalidHierarchy: estimated.invalidHierarchy,
      invalidEdgeEndpoints: [...estimated.invalidEdgeEndpoints, ...invalidEdgeEndpoints],
      missingPositions: estimated.missingPositions,
      nonFinitePositions: [...estimated.nonFinitePositions, ...nonFinitePositions],
      compoundBoundsViolations: [
        ...estimated.compoundBoundsViolations,
        ...compoundBoundsViolations,
      ],
      siblingOverlaps: estimated.siblingOverlaps,
      labelCollisions: estimated.labelCollisions,
      approximateEdgeCrossings: estimated.approximateEdgeCrossings,
      estimatedViewportUtilization: estimated.viewportUtilization,
      actualViewportUtilization,
      notes: estimated.notes,
    });
  }

  private async runCytoscapeLayout(
    cy: cytoscape.Core,
    elements: cytoscape.CollectionReturnValue,
    options: cytoscape.LayoutOptions,
  ): Promise<void> {
    if (elements.length === 0) {
      return;
    }
    const layout = elements.layout(options);
    this.activeLayout = layout;
    await new Promise<void>((resolve, reject) => {
      let finished = false;
      let timeout: number | null = null;
      const cleanup = (): void => {
        if (timeout !== null) {
          window.clearTimeout(timeout);
        }
        layout.off('layoutstop', finish);
        if (this.activeLayout === layout) {
          this.activeLayout = null;
        }
      };
      const finish = (): void => {
        if (finished) {
          return;
        }
        finished = true;
        cleanup();
        resolve();
      };
      layout.one('layoutstop', finish);
      timeout = window.setTimeout(() => {
        if (finished) {
          return;
        }
        this.layoutFallbackWarning.set(
          `The ${this.layoutMode()} layout exceeded ${Math.round(LAYOUT_TIMEOUT_MS / 1_000)} seconds and was stopped. The complete graph remains intact.`,
        );
        layout.stop();
        finish();
      }, LAYOUT_TIMEOUT_MS);
      try {
        layout.run();
      } catch (error) {
        finished = true;
        cleanup();
        reject(error);
      }
    });
  }

  private applyPositions(
    cy: cytoscape.Core,
    positions: ReadonlyMap<string, { readonly x: number; readonly y: number }>,
  ): void {
    cy.nodes().forEach((element) => {
      if (element.isParent()) {
        // Cytoscape computes compound centers from child bounds; setting them would shift children.
        return;
      }
      const graphId = element.data('graphId');
      if (typeof graphId !== 'string') {
        return;
      }
      const position = positions.get(graphId);
      if (position !== undefined) {
        element.position({ x: position.x, y: position.y });
      }
    });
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
    this.layoutRevision += 1;
    this.clusterOverlayBoundsDirty = true;
    this.clusterOverlayRegions = [];
    this.clusterOverlayRegionById.clear();
    if (this.overlayFrame !== null) {
      window.cancelAnimationFrame(this.overlayFrame);
      this.overlayFrame = null;
    }
    const overlayCanvas = this.clusterOverlayCanvas?.nativeElement;
    if (
      overlayCanvas !== undefined &&
      typeof window !== 'undefined' &&
      typeof window.CanvasRenderingContext2D !== 'undefined'
    ) {
      const overlayContext = overlayCanvas.getContext('2d');
      overlayContext?.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
    }
    if (this.layoutTimer !== null) {
      window.clearTimeout(this.layoutTimer);
      this.layoutTimer = null;
    }
    const activeLayout = this.activeLayout;
    this.activeLayout = null;
    activeLayout?.stop();
    this.stopActiveLayoutWorker?.();
    this.cy?.destroy();
    this.cy = null;
    this.nodeElementIdByGraphId.clear();
    this.edgeElementIdByGraphId.clear();
    this.groupedCountByNodeId.clear();
  }
}

export function createGraphSvgDocument(
  model: GraphExportModel,
  showAllLabels: boolean,
  showEdgeLabels: boolean,
  includeStructuralEdges = false,
): SvgGraphDocument {
  if (model.nodes.length === 0) {
    throw new Error('There are no graph nodes available to export.');
  }
  const positions = new Map(model.positions);
  const fallback = prepareGraphLayout(model.nodes, model.edges, 'architecture');
  if (model.nodes.some((node) => !positions.has(node.id))) {
    for (const [id, point] of fallback.positions) {
      if (!positions.has(id)) {
        positions.set(id, point);
      }
    }
  }
  const coordinates = model.nodes
    .map((node) => positions.get(node.id))
    .filter((point): point is GraphPoint => point !== undefined);
  if (coordinates.length !== model.nodes.length) {
    throw new Error('Some graph nodes do not have exportable positions.');
  }
  const verticalMargin = 72;
  const showLabels = showAllLabels || model.nodes.length <= 600;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxLabelWidth = 0;
  for (const point of coordinates) {
    minX = Math.min(minX, point.x);
    minY = Math.min(minY, point.y);
    maxX = Math.max(maxX, point.x);
    maxY = Math.max(maxY, point.y);
  }
  for (const region of model.clusterRegions ?? []) {
    minX = Math.min(minX, region.x1 - 24);
    minY = Math.min(minY, region.y1 - 42);
    maxX = Math.max(maxX, region.x2 + 24);
    maxY = Math.max(maxY, region.y2 + 24);
  }
  for (const node of model.nodes) {
    if (!showLabels && node.type !== 'project' && node.type !== 'folder') {
      continue;
    }
    const name = humanReadableNodeName(node);
    const groupedCount = fallback.groupedCountByNodeId.get(node.id) ?? 1;
    const label =
      groupedCount > 1 ? `${name} · ${groupedCount.toLocaleString()} actual records` : name;
    maxLabelWidth = Math.max(maxLabelWidth, label.length * 7.5);
  }
  const horizontalMargin = Math.max(72, Math.ceil(maxLabelWidth / 2 + 16));
  const width = Math.max(640, Math.ceil(maxX - minX + horizontalMargin * 2));
  const height = Math.max(480, Math.ceil(maxY - minY + verticalMargin * 2));
  const nodeById = new Map(model.nodes.map((node) => [node.id, node]));
  const background = themeColor('--rl-background', '#111827');
  const textColor = themeColor('--rl-text', '#f3f4f6');
  const borderColor = themeColor('--rl-border', '#526174');
  const markers = GRAPH_EDGE_TYPES.map(
    (type) =>
      `<marker id="arrow-${type}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="${escapeXml(edgeColor(type))}"/></marker>`,
  ).join('');
  const clusterRegionMarkup = (model.clusterRegions ?? [])
    .map((region) => {
      const padding = 18;
      const x1 = region.x1 - minX + horizontalMargin - padding;
      const y1 = region.y1 - minY + verticalMargin - padding - 18;
      const x2 = region.x2 - minX + horizontalMargin + padding;
      const y2 = region.y2 - minY + verticalMargin + padding;
      const availableWidth = Math.max(80, x2 - x1 - 16);
      const suffix = ` · ${region.count.toLocaleString()}`;
      let labelPath = region.label;
      while (
        labelPath.length > 12 &&
        labelPath.length * 7.2 + suffix.length * 7.2 > availableWidth
      ) {
        const segments = labelPath.split('/');
        if (segments.length > 1) {
          segments.shift();
          labelPath = `…/${segments.join('/')}`;
        } else {
          labelPath = `${labelPath.slice(0, -2)}…`;
        }
      }
      const label = `${labelPath}${suffix}`;
      const centerX = (x1 + x2) / 2;
      const labelY = y1 + 10;
      return {
        outline: `<g class="cluster-region"><title>${escapeXml(`${region.label} · ${region.count.toLocaleString()} actual graph nodes`)}</title><rect x="${x1}" y="${y1}" width="${x2 - x1}" height="${y2 - y1}" rx="18" fill="${escapeXml(region.color)}" fill-opacity="0.045" stroke="${escapeXml(region.color)}" stroke-opacity="0.32" stroke-width="1.2"/></g>`,
        label: `<g class="cluster-label"><rect x="${centerX - Math.min(availableWidth, label.length * 7.2 + 12) / 2}" y="${labelY - 10}" width="${Math.min(availableWidth, label.length * 7.2 + 12)}" height="20" rx="4" fill="${escapeXml(background)}" fill-opacity="0.9"/><text x="${centerX}" y="${labelY + 1}" text-anchor="middle" font-family="Inter, Arial, sans-serif" font-size="11" font-weight="650" fill="${escapeXml(textColor)}">${escapeXml(label)}</text></g>`,
      };
    })
    .reduce(
      (markup, entry) => ({
        outlines: markup.outlines + entry.outline,
        labels: markup.labels + entry.label,
      }),
      { outlines: '', labels: '' },
    );
  const visibleEdges = model.edges.filter(
    (edge) => includeStructuralEdges || edge.type !== 'contains',
  );
  const edgeMarkup = visibleEdges
    .map((edge) => {
      const source = positions.get(edge.sourceId);
      const target = positions.get(edge.targetId);
      if (source === undefined || target === undefined) {
        return '';
      }
      const startX = source.x - minX + horizontalMargin;
      const startY = source.y - minY + verticalMargin;
      const endX = target.x - minX + horizontalMargin;
      const endY = target.y - minY + verticalMargin;
      const edgeTitle = `${nodeById.get(edge.sourceId)?.name ?? edge.sourceId} ${edge.type} ${nodeById.get(edge.targetId)?.name ?? edge.targetId}`;
      const dash = svgEdgeDash(edge.type);
      const label = edge.specifier ?? edge.name ?? edge.type;
      const path =
        edge.sourceId === edge.targetId
          ? `M ${startX} ${startY} C ${startX + 32} ${startY - 58}, ${startX - 32} ${startY - 58}, ${startX} ${startY}`
          : `M ${startX} ${startY} L ${endX} ${endY}`;
      const midX = (startX + endX) / 2;
      const midY = (startY + endY) / 2 - 5;
      return `<g class="relationship"><title>${escapeXml(edgeTitle)}</title><path d="${path}" fill="none" stroke="${escapeXml(edgeColor(edge.type))}" stroke-width="${edge.type === 'imports' ? 2.2 : 1.5}" opacity="${edge.type === 'contains' ? 0.48 : 0.76}"${dash === '' ? '' : ` stroke-dasharray="${dash}"`} marker-end="url(#arrow-${edge.type})"/>${showEdgeLabels ? `<text x="${midX}" y="${midY}" text-anchor="middle" font-family="Inter, Arial, sans-serif" font-size="10" fill="${escapeXml(textColor)}" stroke="${escapeXml(background)}" stroke-width="3" paint-order="stroke">${escapeXml(label)}</text>` : ''}</g>`;
    })
    .join('');
  const regionById = new Map(
    (model.clusterRegions ?? []).map((region) => [region.rootNodeId, region]),
  );
  const clusterLinkMarkup = (model.clusterLinks ?? [])
    .map((link, index) => {
      const source = regionById.get(link.sourceClusterId);
      const target = regionById.get(link.targetClusterId);
      if (source === undefined || target === undefined) {
        return '';
      }
      const startX = (source.x1 + source.x2) / 2 - minX + horizontalMargin;
      const startY = (source.y1 + source.y2) / 2 - minY + verticalMargin;
      const endX = (target.x1 + target.x2) / 2 - minX + horizontalMargin;
      const endY = (target.y1 + target.y2) / 2 - minY + verticalMargin;
      const dx = endX - startX;
      const dy = endY - startY;
      const length = Math.max(1, Math.hypot(dx, dy));
      const curve = 28 + (index % 3) * 14;
      const controlX = (startX + endX) / 2 - (dy / length) * curve;
      const controlY = (startY + endY) / 2 + (dx / length) * curve;
      const color = edgeColor(link.type);
      const midX = (startX + endX) / 2;
      const midY = (startY + endY) / 2;
      const typeSummary = Object.entries(link.countsByType ?? {})
        .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && entry[1] > 0)
        .map(([type, count]) => `${count} ${type}`)
        .join(', ');
      const title =
        typeSummary.length === 0
          ? `${source.label} → ${target.label} · ${link.count.toLocaleString()} actual ${link.type} relationships`
          : `${source.label} → ${target.label} · ${link.count.toLocaleString()} actual relationships (${typeSummary})`;
      return `<g class="cluster-relationship"><title>${escapeXml(title)}</title><path d="M ${startX} ${startY} Q ${controlX} ${controlY} ${endX} ${endY}" fill="none" stroke="${escapeXml(color)}" stroke-opacity="0.62" stroke-width="${Math.min(5, 1.5 + Math.log2(link.count + 1) * 0.6)}" marker-end="url(#arrow-${link.type})"/><rect x="${midX - 16}" y="${midY - 10}" width="32" height="20" rx="5" fill="${escapeXml(background)}" fill-opacity="0.92"/><text x="${midX}" y="${midY + 1}" text-anchor="middle" font-family="Inter, Arial, sans-serif" font-size="10" font-weight="650" fill="${escapeXml(textColor)}">${link.count.toLocaleString()}</text></g>`;
    })
    .join('');
  const nodeMarkup = model.nodes
    .map((node) => {
      const point = positions.get(node.id);
      if (point === undefined) {
        return '';
      }
      const x = point.x - minX + horizontalMargin;
      const y = point.y - minY + verticalMargin;
      const radius = node.type === 'project' ? 23 : node.type === 'folder' ? 19 : 14;
      const name = humanReadableNodeName(node);
      const groupedCount = fallback.groupedCountByNodeId.get(node.id) ?? 1;
      const label =
        groupedCount > 1 ? `${name} · ${groupedCount.toLocaleString()} actual records` : name;
      const location = node.relativePath ?? node.filePath ?? '';
      const shouldShowLabel = showLabels || node.type === 'project' || node.type === 'folder';
      const shape = svgNodeShape(node.type, x, y, radius);
      return `<g class="architecture-node"><title>${escapeXml(`${label} · ${node.type}${location.length > 0 ? ` · ${location}` : ''}`)}</title>${shape.replaceAll('$COLOR', escapeXml(nodeColor(node.type))).replaceAll('$BORDER', escapeXml(borderColor))}${shouldShowLabel ? `<text x="${x}" y="${y + radius + 16}" text-anchor="middle" font-family="Inter, Arial, sans-serif" font-size="12" font-weight="600" fill="${escapeXml(textColor)}" stroke="${escapeXml(background)}" stroke-width="3.5" paint-order="stroke">${escapeXml(label)}</text>` : ''}</g>`;
    })
    .join('');

  return {
    width,
    height,
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="graph-title"><title id="graph-title">RepoLens ${model.nodes.length.toLocaleString()}-node architecture graph</title><defs>${markers}</defs><rect width="100%" height="100%" fill="${escapeXml(background)}"/><g>${clusterRegionMarkup.outlines}</g><g>${edgeMarkup}</g><g>${clusterLinkMarkup}</g><g>${nodeMarkup}</g><g>${clusterRegionMarkup.labels}</g></svg>`,
  };
}

function svgNodeShape(type: GraphNodeType, x: number, y: number, radius: number): string {
  if (type === 'project') {
    return `<rect x="${x - radius * 1.5}" y="${y - radius}" width="${radius * 3}" height="${radius * 2}" rx="${radius / 3}" fill="$COLOR" stroke="$BORDER" stroke-width="2"/>`;
  }
  if (type === 'folder') {
    return `<path d="M ${x - radius} ${y - radius * 0.65} h ${radius * 0.65} l ${radius * 0.3} ${radius * 0.35} h ${radius * 1.05} v ${radius * 1.4} h ${-radius * 2} z" fill="$COLOR" stroke="$BORDER" stroke-width="2"/>`;
  }
  if (type === 'interface') {
    return `<polygon points="${x},${y - radius} ${x + radius},${y} ${x},${y + radius} ${x - radius},${y}" fill="$COLOR" stroke="$BORDER" stroke-width="2"/>`;
  }
  if (type === 'function' || type === 'api-route') {
    return `<polygon points="${x - radius * 0.7},${y - radius} ${x + radius * 0.7},${y - radius} ${x + radius},${y} ${x + radius * 0.7},${y + radius} ${x - radius * 0.7},${y + radius} ${x - radius},${y}" fill="$COLOR" stroke="$BORDER" stroke-width="2"/>`;
  }
  return `<circle cx="${x}" cy="${y}" r="${radius}" fill="$COLOR" stroke="$BORDER" stroke-width="2"/>`;
}

function svgEdgeDash(type: GraphEdgeType): string {
  switch (type) {
    case 'contains':
    case 'calls':
    case 'api-call':
    case 'extends':
      return '6 4';
    case 'exports':
    case 'uses-model':
      return '2 4';
    case 'implements':
      return '8 3 2 3';
    default:
      return '';
  }
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/** Uses source evidence or a type-specific fallback; graph IDs are never rendered as names. */
export function humanReadableNodeName(node: GraphNode): string {
  if (node.type === 'file') {
    return node.relativePath ?? node.name;
  }
  if (node.type === 'folder') {
    return node.relativePath ?? node.name;
  }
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

function buildCompactPathLabels(nodes: readonly GraphNode[]): ReadonlyMap<string, string> {
  const pathNodes = nodes.filter(
    (node) => (node.type === 'file' || node.type === 'folder') && node.relativePath !== undefined,
  );
  const suffixCounts = new Map<string, number>();
  for (const node of pathNodes) {
    const segments = node.relativePath!.split('/');
    for (let depth = 1; depth <= Math.min(8, segments.length); depth += 1) {
      const suffix = segments.slice(-depth).join('/');
      suffixCounts.set(suffix, (suffixCounts.get(suffix) ?? 0) + 1);
    }
  }

  const labels = new Map<string, string>();
  for (const node of pathNodes) {
    const path = node.relativePath!;
    const segments = path.split('/');
    let label = path;
    for (let depth = 1; depth <= Math.min(8, segments.length); depth += 1) {
      const suffix = segments.slice(-depth).join('/');
      if (suffixCounts.get(suffix) === 1) {
        label = suffix;
        break;
      }
    }
    labels.set(node.id, label);
  }
  return labels;
}

export function projectGraphRepresentation(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  mode: GraphLayoutMode,
): GraphRenderProjection {
  if (mode !== 'dependencies') {
    return { nodes, edges };
  }
  const files = nodes.filter((node) => node.type === 'file');
  const fileIds = new Set(files.map((node) => node.id));
  return {
    nodes: files,
    edges: edges.filter(
      (edge) => edge.type === 'imports' && fileIds.has(edge.sourceId) && fileIds.has(edge.targetId),
    ),
  };
}

export function buildSelectedGraphScope(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  selectedNodeId: string,
  parentByNodeId: ReadonlyMap<string, string>,
  nodeLimit = GRAPH_MAX_NEIGHBORHOOD_NODES,
  edgeLimit = 2_000,
): GraphScopeSelection {
  if (!nodes.some((node) => node.id === selectedNodeId)) {
    return { nodes: [], edges: [], nodesTruncated: false, edgesTruncated: false };
  }
  const childrenByParentId = new Map<string, string[]>();
  for (const [childId, parentId] of parentByNodeId) {
    const children = childrenByParentId.get(parentId) ?? [];
    children.push(childId);
    childrenByParentId.set(parentId, children);
  }
  const descendantIds = new Set<string>([selectedNodeId]);
  const queue = [selectedNodeId];
  let queueIndex = 0;
  let nodesTruncated = false;
  while (queueIndex < queue.length) {
    const currentId = queue[queueIndex++];
    if (currentId === undefined) {
      continue;
    }
    for (const childId of childrenByParentId.get(currentId) ?? []) {
      if (descendantIds.has(childId)) {
        continue;
      }
      if (descendantIds.size >= nodeLimit) {
        nodesTruncated = true;
        continue;
      }
      descendantIds.add(childId);
      queue.push(childId);
    }
  }

  const selectedIds = new Set(descendantIds);
  const selectedEdges = new Map<string, GraphEdge>();
  let edgesTruncated = false;
  const retainEdge = (edge: GraphEdge): void => {
    if (selectedEdges.has(edge.id)) {
      return;
    }
    if (selectedEdges.size >= edgeLimit) {
      edgesTruncated = true;
      return;
    }
    selectedEdges.set(edge.id, edge);
  };
  for (const edge of edges) {
    const sourceInside = descendantIds.has(edge.sourceId);
    const targetInside = descendantIds.has(edge.targetId);
    if (sourceInside && targetInside) {
      retainEdge(edge);
      continue;
    }
    if (edge.type === 'contains' || (!sourceInside && !targetInside)) {
      continue;
    }
    const externalId = sourceInside ? edge.targetId : edge.sourceId;
    if (!selectedIds.has(externalId)) {
      if (selectedIds.size >= nodeLimit) {
        nodesTruncated = true;
        continue;
      }
      selectedIds.add(externalId);
    }
    retainEdge(edge);
  }

  return {
    nodes: nodes.filter((node) => selectedIds.has(node.id)),
    edges: [...selectedEdges.values()],
    nodesTruncated,
    edgesTruncated,
  };
}

function loadForceLayoutExtensions(): Promise<void> {
  forceLayoutExtensionsPromise ??= import('./cytoscape-layout.extensions').then(() => undefined);
  return forceLayoutExtensionsPromise;
}

function usesCompoundHierarchy(mode: GraphLayoutMode): boolean {
  return mode === 'hierarchical';
}

/** Maps only real, schema-validated graph records into Cytoscape's internal elements. */
export function createCytoscapeElements(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  layoutPlan?: GraphLayoutPlan,
  options: CytoscapeElementOptions = {},
): CytoscapeElementBundle {
  const actualParents = validateGraphHierarchy(nodes, edges);
  const plan = layoutPlan ?? prepareGraphLayout(nodes, edges, 'architecture');
  if (
    plan.parentByNodeId.size !== actualParents.size ||
    [...actualParents].some(([childId, parentId]) => plan.parentByNodeId.get(childId) !== parentId)
  ) {
    throw new Error(
      'The Cytoscape layout plan does not match validated containment relationships.',
    );
  }
  const useCompoundHierarchy = options.useCompoundHierarchy ?? plan.compoundAware;
  const representation = options.representation ?? 'architecture';
  const nodeElementIdByGraphId = new Map<string, string>();
  for (const [index, node] of nodes.entries()) {
    if (nodeElementIdByGraphId.has(node.id)) {
      throw new Error(`Duplicate graph node ID: ${node.id}`);
    }
    nodeElementIdByGraphId.set(node.id, `node-${index}`);
  }
  const nodeByGraphId = new Map(nodes.map((node) => [node.id, node]));
  const compactPathLabelByNodeId = buildCompactPathLabels(nodes);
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
    const readableName = humanReadableNodeName(node);
    const name =
      representation === 'dependencies' && node.type === 'file'
        ? (node.relativePath ?? readableName)
        : readableName;
    const groupedCount =
      options.groupCountsByNodeId?.get(node.id) ?? plan.groupedCountByNodeId.get(node.id) ?? 1;
    const groupSuffix = groupedCount > 1 ? ` · ${groupedCount.toLocaleString()}` : '';
    const compactName = compactPathLabelByNodeId.get(node.id) ?? name;
    const shortName =
      compactName.length + groupSuffix.length > 32
        ? `${compactName.slice(0, Math.max(1, 31 - groupSuffix.length))}…`
        : compactName;
    const label = groupedCount > 1 ? `${name} · ${groupedCount.toLocaleString()} items` : name;
    const shortLabel = `${shortName}${groupSuffix}`;
    const parentGraphId = useCompoundHierarchy ? plan.parentByNodeId.get(node.id) : undefined;
    const parentNode = parentGraphId === undefined ? undefined : nodeByGraphId.get(parentGraphId);
    const parentElementId =
      parentGraphId === undefined || parentNode?.type === 'project'
        ? undefined
        : nodeElementIdByGraphId.get(parentGraphId);
    const position = plan.positions.get(node.id);
    return {
      group: 'nodes',
      data: {
        id,
        graphId: node.id,
        type: node.type,
        label,
        shortLabel,
        displayLabel: shortLabel,
        color: nodeColor(node.type),
        shape: nodeShape(node.type),
        ...(parentElementId === undefined ? {} : { parent: parentElementId }),
        groupedCount,
        size:
          node.type === 'project'
            ? 48
            : node.type === 'folder'
              ? 38
              : node.type === 'file'
                ? 30
                : 26,
      },
      ...(position === undefined ? {} : { position: { x: position.x, y: position.y } }),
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
        label: 'data(displayLabel)',
        'background-color': 'data(color)',
        shape: 'data(shape)' as unknown as cytoscape.Css.NodeShape,
        width: 'data(size)',
        height: 'data(size)',
        color: text,
        'font-size': 12,
        'min-zoomed-font-size': 9,
        'font-family': 'Inter, system-ui, sans-serif',
        'text-wrap': 'ellipsis',
        'text-max-width': '220px',
        'text-overflow-wrap': 'anywhere',
        'text-valign': 'bottom',
        'text-halign': 'center',
        'text-margin-y': 6,
        'text-outline-color': background,
        'text-outline-width': 2.5,
        'border-width': 1.5,
        'border-color': border,
        'overlay-opacity': 0,
      },
    },
    {
      selector: 'node:parent',
      style: {
        shape: 'round-rectangle',
        'background-color': 'data(color)',
        'background-opacity': 0.07,
        'border-color': 'data(color)',
        'border-opacity': 0.72,
        'border-width': 1.7,
        'compound-sizing-wrt-labels': 'include',
        padding: `${GRAPH_COMPOUND_PADDING}px`,
        'min-width': `${GRAPH_COMPOUND_MIN_WIDTH}px`,
        'min-height': `${GRAPH_COMPOUND_MIN_CONTENT_HEIGHT}px`,
        'text-valign': 'top',
        'text-halign': 'center',
        'text-margin-y': 14,
        'font-weight': 700,
        'z-compound-depth': 'bottom',
      },
    },
    {
      selector: 'node[type = "project"], node[type = "folder"]',
      style: { 'min-zoomed-font-size': 9, 'font-weight': 700 },
    },
    { selector: 'node[type = "file"]', style: { 'min-zoomed-font-size': 9 } },
    {
      selector:
        'node[type = "component"], node[type = "service"], node[type = "class"], node[type = "function"], node[type = "interface"], node[type = "api-route"], node[type = "database-model"]',
      style: { 'min-zoomed-font-size': 9 },
    },
    {
      selector: 'edge',
      style: {
        width: 1.6,
        'line-color': 'data(color)',
        'target-arrow-color': 'data(color)',
        'target-arrow-shape': 'triangle',
        'arrow-scale': 0.9,
        'curve-style': 'bezier',
        opacity: 0.76,
        'overlay-opacity': 0,
      },
    },
    {
      selector: 'edge[type = "contains"]',
      style: {
        'line-style': 'dashed',
        opacity: 0.32,
        width: 1.05,
        'arrow-scale': 0.65,
      },
    },
    {
      selector: 'edge[type = "imports"]',
      style: {
        width: 1.7,
        'curve-style': 'taxi',
        'taxi-direction': 'auto',
        'taxi-turn': '50%',
        'taxi-turn-min-distance': '18px',
        'taxi-radius': 10,
        opacity: 0.62,
        'z-index': 2,
      },
    },
    { selector: 'edge[type = "exports"]', style: { 'line-style': 'dotted' } },
    { selector: 'edge[type = "calls"]', style: { 'line-style': 'dashed' } },
    { selector: 'edge[type = "implements"]', style: { 'target-arrow-shape': 'vee' } },
    { selector: 'edge[type = "extends"]', style: { 'target-arrow-shape': 'triangle-tee' } },
    { selector: 'edge[type = "api-call"]', style: { width: 2, 'line-style': 'dashed' } },
    { selector: 'edge[type = "uses-model"]', style: { 'line-style': 'dotted' } },
    {
      selector: 'edge.show-edge-labels',
      style: {
        label: 'data(label)',
        color: text,
        'font-size': 9,
        'min-zoomed-font-size': 10,
        'text-rotation': 'autorotate',
        'text-background-color': background,
        'text-background-opacity': 0.9,
        'text-background-padding': '2px',
      },
    },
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
    {
      selector: '.filtered-out, .outside-neighborhood, .collapsed-out',
      style: { display: 'none' },
    },
    {
      selector: 'node.show-all-labels',
      style: {
        label: 'data(displayLabel)',
        'text-wrap': 'wrap',
        'text-max-width': '230px',
        'min-zoomed-font-size': 9,
      },
    },
    {
      selector: 'node.selected',
      style: {
        label: 'data(displayLabel)',
        'text-wrap': 'wrap',
        'text-max-width': '260px',
        'font-size': 13,
        'min-zoomed-font-size': 9,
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

function colorWithAlpha(color: string, alpha: number): string {
  const hex = /^#([\da-f]{6})$/i.exec(color);
  if (hex?.[1] !== undefined) {
    const value = Number.parseInt(hex[1], 16);
    return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`;
  }
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(color);
  return rgb === null
    ? `rgba(96, 165, 250, ${alpha})`
    : `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, ${alpha})`;
}

function drawRoundedOutline(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const corner = Math.max(4, Math.min(radius, width / 2, height / 2));
  context.beginPath();
  context.moveTo(x + corner, y);
  context.lineTo(x + width - corner, y);
  context.quadraticCurveTo(x + width, y, x + width, y + corner);
  context.lineTo(x + width, y + height - corner);
  context.quadraticCurveTo(x + width, y + height, x + width - corner, y + height);
  context.lineTo(x + corner, y + height);
  context.quadraticCurveTo(x, y + height, x, y + height - corner);
  context.lineTo(x, y + corner);
  context.quadraticCurveTo(x, y, x + corner, y);
  context.closePath();
}

function drawCanvasArrow(
  context: CanvasRenderingContext2D,
  controlX: number,
  controlY: number,
  endX: number,
  endY: number,
  color: string,
): void {
  const angle = Math.atan2(endY - controlY, endX - controlX);
  const length = 9;
  context.beginPath();
  context.moveTo(endX, endY);
  context.lineTo(
    endX - length * Math.cos(angle - Math.PI / 6),
    endY - length * Math.sin(angle - Math.PI / 6),
  );
  context.lineTo(
    endX - length * Math.cos(angle + Math.PI / 6),
    endY - length * Math.sin(angle + Math.PI / 6),
  );
  context.closePath();
  context.fillStyle = color;
  context.fill();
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
