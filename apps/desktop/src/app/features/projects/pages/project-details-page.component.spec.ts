import { DatePipe } from '@angular/common';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, Router } from '@angular/router';
import { By } from '@angular/platform-browser';
import cytoscape from 'cytoscape';
import { BehaviorSubject } from 'rxjs';
import {
  analysisResultWithCoverageSchema,
  DEFAULT_APP_SETTINGS,
  graphCycleReportSchema,
  graphGenerationReportSchema,
  graphNeighborhoodResultSchema,
  graphNodeQueryResultSchema,
  graphSnapshotPageSchema,
  graphSummarySchema,
  scanHistoryItemSchema,
  scanResultSchema,
  type AnalysisProgress,
  type AnalysisResultWithCoverage,
  type GraphBuildProgress,
  type Project,
  type ScanHistoryItem,
  type ScanProgress,
  type ScanResult,
} from '@repolens/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsService } from '../../settings/settings.service';
import { AnalysisService } from '../services/analysis.service';
import { ConfirmRemoveDialogComponent } from '../components/confirm-remove-dialog.component';
import {
  CYTOSCAPE_FACTORY,
  GRAPH_LAYOUT_WORKER_FACTORY,
  GraphVisualizationComponent,
} from '../components/graph-visualization.component';
import type {
  GraphLayoutWorkerRequest,
  GraphLayoutWorkerResponse,
} from '../components/graph-layout.worker.types';
import { GraphService } from '../services/graph.service';
import { ProjectService } from '../services/project.service';
import { ScanService } from '../services/scan.service';
import { ProjectDetailsPageComponent } from './project-details-page.component';

const project: Project = {
  id: 'a1b2c3d4-e5f6-47a8-9012-abcdef123456',
  name: 'fixture-project',
  rootPath: '/fixture/scanner/basic',
  createdAt: '2026-11-27T00:00:00.000Z',
  updatedAt: '2026-11-27T00:00:00.000Z',
  status: 'registered',
  repositoryType: 'local',
  repositoryIndicators: [],
};

const summary: ScanHistoryItem = scanHistoryItemSchema.parse({
  id: '92370c1b-8755-4057-ae23-0d885ad4d94b',
  projectId: project.id,
  status: 'completed',
  startedAt: '2026-11-27T00:00:00.000Z',
  completedAt: '2026-11-27T00:00:01.000Z',
  durationMs: 1_000,
  directoriesDiscovered: 2,
  filesDiscovered: 1,
  filesProcessed: 1,
  sourceFiles: 1,
  configurationFiles: 0,
  packageManifests: 0,
  documentationFiles: 0,
  assetFiles: 0,
  otherFiles: 0,
  ignoredFiles: 0,
  ignoredDirectories: 0,
  sensitiveEntriesExcluded: 0,
  symlinksSkipped: 0,
  bytesHashed: 8,
  languages: [{ name: 'TypeScript', fileCount: 1, totalBytes: 8 }],
  technologies: [
    {
      name: 'React',
      category: 'frontend',
      certainty: 'confirmed',
      confidence: 'high',
      evidence: ['package.json: react'],
    },
  ],
  warnings: [],
});

const result: ScanResult = scanResultSchema.parse({
  ...summary,
  files: [
    {
      relativePath: 'src/index.ts',
      extension: '.ts',
      sizeBytes: 8,
      modifiedAt: '2026-11-27T00:00:00.000Z',
      classification: 'source',
      language: 'TypeScript',
      hashStatus: 'hashed',
      sha256: 'a'.repeat(64),
    },
  ],
  errors: [],
});

const moduleSymbolId = 'src/index.ts#module';
const renderSymbolId = 'src/index.ts#symbol:function:3:14';
const importId = 'src/index.ts#import:static:1:1';
const analysisResult: AnalysisResultWithCoverage = analysisResultWithCoverageSchema.parse({
  analysisId: '7d707ca0-312b-4a6f-8950-8df3441d973a',
  scanId: result.id,
  projectId: project.id,
  status: 'partial',
  startedAt: '2026-11-27T00:00:00.000Z',
  completedAt: '2026-11-27T00:00:01.000Z',
  durationMs: 1_000,
  filesSelected: 1,
  filesAnalyzed: 1,
  filesSkipped: 0,
  analyzedFiles: ['src/index.ts'],
  symbols: [
    {
      id: moduleSymbolId,
      name: 'index.ts',
      kind: 'module',
      location: {
        filePath: 'src/index.ts',
        startLine: 1,
        startColumn: 1,
        endLine: 5,
        endColumn: 1,
      },
      exported: false,
    },
    {
      id: renderSymbolId,
      name: 'renderPage',
      kind: 'function',
      location: {
        filePath: 'src/index.ts',
        startLine: 3,
        startColumn: 14,
        endLine: 3,
        endColumn: 24,
      },
      parentId: moduleSymbolId,
      exported: true,
    },
  ],
  imports: [
    {
      id: importId,
      filePath: 'src/index.ts',
      specifier: './util',
      kind: 'static',
      bindings: [],
      isTypeOnly: false,
      location: {
        filePath: 'src/index.ts',
        startLine: 1,
        startColumn: 1,
        endLine: 1,
        endColumn: 20,
      },
    },
  ],
  exports: [
    {
      id: 'src/index.ts#export:named:3:14',
      filePath: 'src/index.ts',
      name: 'renderPage',
      kind: 'named',
      localName: 'renderPage',
      symbolIds: [renderSymbolId],
      isTypeOnly: false,
      location: {
        filePath: 'src/index.ts',
        startLine: 3,
        startColumn: 14,
        endLine: 3,
        endColumn: 24,
      },
    },
  ],
  dependencies: [
    {
      id: `${importId}#dependency`,
      importId,
      fromPath: 'src/index.ts',
      specifier: './util',
      kind: 'local',
      resolvedPath: 'src/util.ts',
    },
  ],
  diagnostics: [
    {
      code: 'UNRESOLVED_DEPENDENCY',
      severity: 'warning',
      message: 'A local import was not included in this scan result.',
      filePath: 'src/index.ts',
      line: 4,
      column: 1,
    },
  ],
  languageCoverage: [
    {
      language: 'python',
      detectedFiles: 1,
      parsedFiles: 1,
      failedFiles: 0,
      unsupportedFiles: 0,
      skippedFiles: 0,
      symbols: 1,
      resolvedLocalImports: 0,
      resolvedExternalImports: 0,
      unresolvedImports: 0,
      dynamicImports: 0,
      extractedRelationships: 1,
      capabilities: [
        { capability: 'syntaxParsing', status: 'supported', evidenceLevel: 'syntax' },
        { capability: 'functionCallDiscovery', status: 'unsupported', evidenceLevel: 'none' },
      ],
    },
  ],
  languageDiagnostics: [
    {
      code: 'SYNTAX_ERROR',
      severity: 'warning',
      message: 'Tree-sitter reported a syntax error node.',
      language: 'python',
      filePath: 'src/app.py',
      line: 1,
    },
  ],
});

const graphReport = graphGenerationReportSchema.parse({
  projectId: project.id,
  analysisId: analysisResult.analysisId,
  analysisStatus: 'partial',
  status: 'partial',
  totalNodes: 3,
  totalEdges: 2,
  nodesByType: { project: 1, folder: 1, file: 1 },
  edgesByType: { contains: 2 },
  resolvedDependencies: 1,
  unresolvedDependencies: 0,
  externalDependencies: 0,
  cycleCount: 0,
  cyclesTruncated: false,
  warnings: ['Static analysis was partial.'],
});
const graphSummary = graphSummarySchema.parse({
  projectId: project.id,
  analysisId: analysisResult.analysisId,
  scanId: result.id,
  analysisStatus: 'partial',
  metrics: {
    nodeCount: 3,
    edgeCount: 2,
    nodesByType: [
      { type: 'project', count: 1 },
      { type: 'folder', count: 1 },
      { type: 'file', count: 1 },
    ],
    edgesByType: [{ type: 'contains', count: 2 }],
    fileCount: 1,
    folderCount: 1,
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
});
const graphNodes = graphNodeQueryResultSchema.parse({
  nodes: [
    {
      id: 'file:src/index.ts',
      projectId: project.id,
      type: 'file',
      name: 'index.ts',
      relativePath: 'src/index.ts',
    },
    {
      id: `folder:src`,
      projectId: project.id,
      type: 'folder',
      name: 'src',
      relativePath: 'src',
    },
    {
      id: `project:${project.id}`,
      projectId: project.id,
      type: 'project',
      name: 'fixture-project',
    },
  ],
  edges: [
    {
      id: 'edge:contains:project-folder',
      projectId: project.id,
      type: 'contains',
      sourceId: `project:${project.id}`,
      targetId: 'folder:src',
    },
    {
      id: 'edge:contains:folder-file',
      projectId: project.id,
      type: 'contains',
      sourceId: 'folder:src',
      targetId: 'file:src/index.ts',
    },
  ],
  edgesTruncated: false,
  total: 3,
  offset: 0,
  limit: 100,
});
const graphSearchPage = graphNodeQueryResultSchema.parse({
  nodes: graphNodes.nodes.filter((node) => node.type !== 'project'),
  edges: graphNodes.edges.filter((edge) => edge.sourceId === 'folder:src'),
  edgesTruncated: false,
  total: 3,
  offset: 0,
  limit: 100,
});
const graphSecondSearchPage = graphNodeQueryResultSchema.parse({
  nodes: [
    {
      id: 'symbol:src/app.component.ts#class:AppComponent',
      projectId: project.id,
      type: 'component',
      name: 'AppComponent',
      filePath: 'src/app.component.ts',
      symbolId: 'src/app.component.ts#class:AppComponent',
      symbolKind: 'class',
      location: {
        filePath: 'src/app.component.ts',
        startLine: 4,
        startColumn: 1,
        endLine: 4,
        endColumn: 29,
      },
    },
  ],
  edges: [],
  edgesTruncated: false,
  total: 3,
  offset: 2,
  limit: 100,
});
const graphNeighborhood = graphNeighborhoodResultSchema.parse({
  anchorNodeId: `project:${project.id}`,
  depth: 2,
  limit: 180,
  nodes: graphNodes.nodes,
  edges: graphNodes.edges,
  nodesTruncated: false,
  edgesTruncated: false,
});
const graphSnapshotPage = graphSnapshotPageSchema.parse({
  projectId: project.id,
  analysisId: analysisResult.analysisId,
  scanId: result.id,
  analysisStatus: analysisResult.status,
  metrics: graphSummary.metrics,
  nodesOffset: 0,
  edgesOffset: 0,
  nodesLimit: 5_000,
  edgesLimit: 10_000,
  nodes: graphNodes.nodes,
  edges: graphNodes.edges,
});
const graphCycles = graphCycleReportSchema.parse({
  projectId: project.id,
  analysisId: analysisResult.analysisId,
  stronglyConnectedComponentCount: 1,
  cyclicComponents: [],
  cycles: [],
  maxCycles: 100,
  truncated: false,
  exploredTransitions: 0,
});

class TestGraphLayoutWorker extends EventTarget {
  static instances: TestGraphLayoutWorker[] = [];
  static autoRespond = true;
  terminated = false;

  constructor() {
    super();
    TestGraphLayoutWorker.instances.push(this);
  }

  postMessage(request: GraphLayoutWorkerRequest): void {
    if (!TestGraphLayoutWorker.autoRespond) {
      return;
    }
    window.setTimeout(() => {
      if (this.terminated) {
        return;
      }
      const columns = Math.max(1, Math.ceil(Math.sqrt(request.nodes.length)));
      const response: GraphLayoutWorkerResponse = {
        requestId: request.requestId,
        positions: request.nodes.map((node, index) => ({
          id: node.id,
          x: (index % columns) * 160,
          y: Math.floor(index / columns) * 120,
        })),
      };
      this.dispatchEvent(
        new MessageEvent<GraphLayoutWorkerResponse>('message', { data: response }),
      );
    }, 0);
  }

  terminate(): void {
    this.terminated = true;
  }
}

describe('ProjectDetailsPageComponent scan and analysis UI', () => {
  let params: BehaviorSubject<ReturnType<typeof convertToParamMap>>;
  let scanProgressListener: ((progress: ScanProgress) => void) | null;
  let analysisProgressListener: ((progress: AnalysisProgress) => void) | null;
  let graphProgressListener: ((progress: GraphBuildProgress) => void) | null;
  let scanService: {
    start: ReturnType<typeof vi.fn>;
    cancel: ReturnType<typeof vi.fn>;
    getHistory: ReturnType<typeof vi.fn>;
    getLatest: ReturnType<typeof vi.fn>;
    onProgress: ReturnType<typeof vi.fn>;
  };
  let analysisService: {
    start: ReturnType<typeof vi.fn>;
    cancel: ReturnType<typeof vi.fn>;
    onProgress: ReturnType<typeof vi.fn>;
  };
  let graphService: {
    generate: ReturnType<typeof vi.fn>;
    summary: ReturnType<typeof vi.fn>;
    query: ReturnType<typeof vi.fn>;
    snapshotPage: ReturnType<typeof vi.fn>;
    exportJson: ReturnType<typeof vi.fn>;
    neighborhood: ReturnType<typeof vi.fn>;
    cycles: ReturnType<typeof vi.fn>;
    onProgress: ReturnType<typeof vi.fn>;
  };
  let projectService: {
    getProject: ReturnType<typeof vi.fn>;
    openProject: ReturnType<typeof vi.fn>;
    refreshProject: ReturnType<typeof vi.fn>;
    removeProject: ReturnType<typeof vi.fn>;
    revealSourceFile: ReturnType<typeof vi.fn>;
  };

  beforeEach(async () => {
    params = new BehaviorSubject(convertToParamMap({ projectId: project.id }));
    scanProgressListener = null;
    analysisProgressListener = null;
    graphProgressListener = null;
    TestGraphLayoutWorker.instances = [];
    TestGraphLayoutWorker.autoRespond = true;
    scanService = {
      start: vi.fn(async () => result),
      cancel: vi.fn(async () => undefined),
      getHistory: vi.fn(async () => [] as readonly ScanHistoryItem[]),
      getLatest: vi.fn(async () => null as ScanHistoryItem | null),
      onProgress: vi.fn((callback: (progress: ScanProgress) => void) => {
        scanProgressListener = callback;
        return vi.fn();
      }),
    };
    analysisService = {
      start: vi.fn(async () => analysisResult),
      cancel: vi.fn(async () => undefined),
      onProgress: vi.fn((callback: (progress: AnalysisProgress) => void) => {
        analysisProgressListener = callback;
        return vi.fn();
      }),
    };
    graphService = {
      generate: vi.fn(async () => graphReport),
      summary: vi.fn(async () => graphSummary),
      query: vi.fn(async () => graphNodes),
      snapshotPage: vi.fn(async () => graphSnapshotPage),
      exportJson: vi.fn(async () => '{"schemaVersion":"1.0.0"}'),
      neighborhood: vi.fn(async () => graphNeighborhood),
      cycles: vi.fn(async () => graphCycles),
      onProgress: vi.fn((callback: (progress: GraphBuildProgress) => void) => {
        graphProgressListener = callback;
        return vi.fn();
      }),
    };
    projectService = {
      getProject: vi.fn(async () => project),
      openProject: vi.fn(async () => project),
      refreshProject: vi.fn(async () => project),
      removeProject: vi.fn(async () => undefined),
      revealSourceFile: vi.fn(async () => undefined),
    };

    await TestBed.configureTestingModule({
      imports: [ProjectDetailsPageComponent],
      providers: [
        { provide: ProjectService, useValue: projectService },
        { provide: ScanService, useValue: scanService },
        { provide: AnalysisService, useValue: analysisService },
        { provide: GraphService, useValue: graphService },
        {
          provide: GRAPH_LAYOUT_WORKER_FACTORY,
          useValue: () => new TestGraphLayoutWorker() as unknown as Worker,
        },
        {
          provide: CYTOSCAPE_FACTORY,
          useValue: (options: cytoscape.CytoscapeOptions) => {
            const headlessOptions = { ...options };
            delete headlessOptions.container;
            return cytoscape({ ...headlessOptions, headless: true });
          },
        },
        {
          provide: SettingsService,
          useValue: {
            settings: () => ({ ...DEFAULT_APP_SETTINGS }),
            load: async () => ({ ...DEFAULT_APP_SETTINGS }),
            update: async (settings: typeof DEFAULT_APP_SETTINGS) => settings,
          },
        },
        { provide: ActivatedRoute, useValue: { paramMap: params.asObservable() } },
        { provide: Router, useValue: { navigate: vi.fn(async () => true) } },
      ],
    })
      .overrideComponent(ProjectDetailsPageComponent, {
        set: {
          imports: [DatePipe, ConfirmRemoveDialogComponent, GraphVisualizationComponent],
        },
      })
      .compileComponents();
  });

  afterEach(() => {
    TestGraphLayoutWorker.autoRespond = true;
    TestBed.resetTestingModule();
  });

  it('shows scan results, starts actual static analysis, and browses symbols/imports/exports/dependencies/diagnostics', async () => {
    const fixture = TestBed.createComponent(ProjectDetailsPageComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    await vi.waitFor(() => expect(fixture.componentInstance.loading()).toBe(false));
    fixture.detectChanges();

    const page = fixture.nativeElement as HTMLElement;
    expect(page.textContent).toContain('Repository scan');
    expect(page.textContent).toContain('Configure scan exclusions');
    expect(page.textContent).toContain('Not scanned yet');

    const component = fixture.componentInstance;
    component.scanningProjectId.set(project.id);
    component.scanning.set(true);
    scanProgressListener?.({
      scanId: result.id,
      projectId: project.id,
      phase: 'walking',
      filesDiscovered: 2,
      filesProcessed: 0,
      directoriesProcessed: 1,
      totalBytesProcessed: 0,
    });
    fixture.detectChanges();
    expect(page.textContent).toContain('Discovering project files');
    component.scanning.set(false);
    component.scanningProjectId.set(null);

    await component.startScan();
    fixture.detectChanges();

    expect(scanService.start).toHaveBeenCalledWith(
      project.id,
      expect.objectContaining({
        includeSensitiveFiles: false,
        acknowledgeSensitiveFileRisk: false,
      }),
    );
    expect(page.textContent).toContain('Scan completed');
    expect(page.textContent).toContain('files discovered');
    expect(page.textContent).toContain('directories');
    expect(page.textContent).toContain('ignored files');
    expect(page.textContent).toContain('scan duration');
    expect(page.textContent).toContain('React');
    expect(page.textContent).toContain('src/index.ts');
    expect(page.textContent).toContain('aaaaaaaaaaaaaaaa…');

    await component.startAnalysis();
    fixture.detectChanges();
    expect(analysisService.start).toHaveBeenCalledWith(project.id, result.id);
    expect(page.textContent).toContain('Language-aware analysis');
    expect(page.textContent).toContain('Language-neutral coverage');
    expect(page.textContent).toContain('python');
    expect(page.textContent).toContain('functionCallDiscovery');
    expect(page.textContent).toContain('Language adapter diagnostics');
    expect(page.textContent).toContain('SYNTAX_ERROR');
    expect(page.textContent).toContain('renderPage');
    expect(page.textContent).toContain('./util');
    expect(page.textContent).toContain('TypeScript/JavaScript dependencies');
    expect(page.textContent).toContain('UNRESOLVED_DEPENDENCY');
    expect(page.textContent).toContain('2');
    expect(analysisProgressListener).not.toBeNull();

    const generation = component.generateGraph();
    graphProgressListener?.({
      analysisId: analysisResult.analysisId,
      scanId: result.id,
      projectId: project.id,
      phase: 'nodes',
      processed: 1,
      total: 2,
      percentage: 50,
    });
    fixture.detectChanges();
    expect(page.textContent).toContain('Building graph nodes');
    await generation;
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const explorer = fixture.debugElement.query(By.directive(GraphVisualizationComponent))
      .componentInstance as GraphVisualizationComponent;
    await vi.waitFor(() => expect(explorer.masterGraphLoaded()).toBe(true));
    fixture.detectChanges();
    expect(graphService.generate).toHaveBeenCalledWith(
      project.id,
      result.id,
      analysisResult.analysisId,
    );
    expect(graphService.summary).toHaveBeenCalledWith(project.id);
    expect(graphService.query).not.toHaveBeenCalled();
    expect(graphService.snapshotPage).toHaveBeenCalledWith(project.id, {
      nodesOffset: 0,
      edgesOffset: 0,
      nodesLimit: 5_000,
      edgesLimit: 10_000,
    });
    expect(graphService.neighborhood).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(explorer.layoutProgress()).toBe(false));
    const cy = (explorer as unknown as { readonly cy: cytoscape.Core | null }).cy;
    expect(cy).not.toBeNull();
    if (cy !== null) {
      expect(cy.nodes().length).toBe(explorer.masterNodes().length);
      expect(cy.edges().length).toBe(explorer.masterEdges().length);
      expect(cy.nodes().filter((node) => node.isParent()).length).toBe(0);
      const missingEndpoints: string[] = [];
      const nonFinitePositions: string[] = [];
      cy.nodes().forEach((node) => {
        if (!Number.isFinite(node.position('x')) || !Number.isFinite(node.position('y'))) {
          nonFinitePositions.push(String(node.data('graphId')));
        }
      });
      cy.edges().forEach((edge) => {
        if (edge.source().length === 0 || edge.target().length === 0) {
          missingEndpoints.push(String(edge.data('graphId')));
        }
      });
      expect(missingEndpoints).toEqual([]);
      expect(nonFinitePositions).toEqual([]);
    }
    expect(page.textContent).toContain('Dependency graph');
    expect(page.textContent).toContain('graph nodes');
    expect(page.textContent).toContain('Architecture Explorer');
    expect(page.textContent).toContain('3 visible nodes and 2 visible relationships');
    expect(page.textContent).toContain('complete paged graph snapshot');
    expect(page.textContent).toContain('Unsupported element count');
    expect(page.querySelector('.graph-canvas')).not.toBeNull();
    expect(page.textContent).toContain('Cycle paths (0 found)');
    expect(explorer.architectureClusters().length).toBeGreaterThan(0);
    expect(page.querySelector('.architecture-modules')).not.toBeNull();
    const completeNodeCount = explorer.masterNodes().length;
    explorer.collapseAllClusters();
    fixture.detectChanges();
    expect(explorer.visibleNodeCount()).toBeLessThan(completeNodeCount);
    expect(explorer.representedNodeCount()).toBe(completeNodeCount);
    expect(cy?.nodes('.collapsed-out').map((node) => node.data('graphId'))).toContain(
      'file:src/index.ts',
    );
    const sourceCluster = explorer
      .architectureClusters()
      .find((cluster) => cluster.nodeIds.includes('file:src/index.ts'));
    const sourceRoot = explorer.masterNodes().find((node) => node.id === sourceCluster?.rootNodeId);
    if (sourceCluster === undefined || sourceRoot === undefined) {
      throw new Error('The fixture should expose the actual root of the source module.');
    }
    explorer.toggleNodeType(sourceRoot.type, false);
    fixture.detectChanges();
    expect(explorer.clusterIsExpandedByFilters(sourceCluster.rootNodeId)).toBe(true);
    expect(
      cy
        ?.nodes()
        .filter((node) => node.data('graphId') === 'file:src/index.ts')
        .hasClass('collapsed-out'),
    ).toBe(false);
    expect(explorer.visibleNodeCount()).toBe(explorer.representedNodeCount());
    explorer.toggleNodeType(sourceRoot.type, true);
    explorer.expandAllClusters();
    fixture.detectChanges();
    expect(explorer.visibleNodeCount()).toBe(completeNodeCount);
    expect(explorer.representedNodeCount()).toBe(completeNodeCount);
    const expandedClusters = explorer.collapsedClusterIds();
    explorer.setNeighborhoodOnly(true);
    fixture.detectChanges();
    expect(explorer.visibleNodeCount()).toBe(completeNodeCount);
    const collapseAllButton = Array.from(page.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.includes('Collapse all'),
    );
    expect(collapseAllButton?.disabled).toBe(true);
    explorer.collapseAllClusters();
    const moduleRoot = explorer.architectureClusters()[0];
    if (moduleRoot !== undefined) {
      explorer.toggleCluster(moduleRoot.rootNodeId);
    }
    expect(explorer.collapsedClusterIds()).toEqual(expandedClusters);
    explorer.setNeighborhoodOnly(false);
    const masterGraphNodes = explorer.masterNodes();
    const moduleRootId = explorer.architectureClusters()[0]?.rootNodeId;
    if (moduleRootId === undefined) {
      throw new Error('The fixture graph should provide an evidence-backed module root.');
    }
    explorer.openModule(moduleRootId);
    fixture.detectChanges();
    expect(explorer.mode()).toBe('neighborhood');
    expect(explorer.moduleExplorerRootId()).toBe(moduleRootId);
    expect(page.querySelector('.module-explorer-banner')).not.toBeNull();
    expect(explorer.masterNodes()).toBe(masterGraphNodes);
    explorer.collapsePreviousView();
    fixture.detectChanges();
    expect(explorer.mode()).toBe('overview');
    expect(explorer.moduleExplorerRootId()).toBeNull();

    const masterNodesBeforeCancel = explorer.masterNodes();
    explorer.setLayout('force');
    const previousWorkerCount = TestGraphLayoutWorker.instances.length;
    TestGraphLayoutWorker.autoRespond = false;
    explorer.resetLayout();
    await vi.waitFor(() =>
      expect(TestGraphLayoutWorker.instances.length).toBeGreaterThan(previousWorkerCount),
    );
    const cancellationWorker = TestGraphLayoutWorker.instances.at(-1);
    if (cancellationWorker === undefined) {
      throw new Error('The force-layout worker should be active before cancellation.');
    }
    expect(explorer.layoutProgress()).toBe(true);
    explorer.cancelLayout();
    expect(cancellationWorker.terminated).toBe(true);
    expect(explorer.layoutProgress()).toBe(false);
    expect(explorer.masterNodes()).toBe(masterNodesBeforeCancel);
    TestGraphLayoutWorker.autoRespond = true;

    const completeNodeIds = explorer.masterNodes().map((node) => node.id);
    explorer.showApplicationFlow();
    expect(explorer.layoutFallbackWarning()).toContain('No supported flow relationships');
    expect(explorer.nodes().map((node) => node.id)).toEqual(completeNodeIds);
    expect(graphService.neighborhood).not.toHaveBeenCalled();

    explorer.searchText.set('AppComponent');
    explorer.toggleNodeType('service', false);
    graphService.query
      .mockResolvedValueOnce(graphSearchPage)
      .mockResolvedValueOnce(graphSecondSearchPage);
    await explorer.searchGraph();
    fixture.detectChanges();
    expect(explorer.mode()).toBe('search');
    expect(explorer.searchLoaded()).toBe(2);
    expect(explorer.searchHasMore()).toBe(true);
    expect(graphService.query).toHaveBeenNthCalledWith(
      1,
      project.id,
      expect.objectContaining({
        search: 'AppComponent',
        limit: 100,
        offset: 0,
        types: expect.not.arrayContaining(['service']),
      }),
    );

    explorer.searchText.set('Unsubmitted search change');
    await explorer.loadMoreSearchResults();
    fixture.detectChanges();
    expect(explorer.searchLoaded()).toBe(3);
    expect(explorer.searchHasMore()).toBe(false);
    expect(explorer.nodes()).toHaveLength(3);
    expect(graphService.query).toHaveBeenNthCalledWith(
      2,
      project.id,
      expect.objectContaining({ search: 'AppComponent', offset: 2, limit: 100 }),
    );

    explorer.searchText.set('UserService');
    graphService.query.mockResolvedValueOnce(graphSearchPage);
    explorer.toggleNodeType('component', false);
    await vi.waitFor(() => expect(graphService.query).toHaveBeenCalledTimes(3));
    await vi.waitFor(() => expect(explorer.searchLoading()).toBe(false));
    expect(explorer.searchLoaded()).toBe(2);
    expect(graphService.query).toHaveBeenNthCalledWith(
      3,
      project.id,
      expect.objectContaining({
        search: 'UserService',
        offset: 0,
        limit: 100,
        types: expect.not.arrayContaining(['component']),
      }),
    );

    explorer.selectNodeById('file:src/index.ts');
    expect(explorer.isEdgeTypeVisible('contains')).toBe(true);
    explorer.toggleEdgeType('contains', false);
    expect(explorer.isEdgeTypeVisible('contains')).toBe(false);
    explorer.toggleEdgeType('contains', true);
    expect(explorer.isEdgeTypeVisible('contains')).toBe(true);
    explorer.setNeighborhoodDepth('2');
    explorer.setNeighborhoodDirection('incoming');
    await explorer.exploreSelectedNode();
    fixture.detectChanges();
    expect(explorer.mode()).toBe('neighborhood');
    expect(graphService.neighborhood).not.toHaveBeenCalled();
    expect(explorer.nodes().map((node) => node.id)).toContain(`project:${project.id}`);
  });

  it('browses grounded node categories, searches project paths, and inspects source-backed graph context', async () => {
    const fixture = TestBed.createComponent(ProjectDetailsPageComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    await vi.waitFor(() => expect(fixture.componentInstance.loading()).toBe(false));
    await fixture.componentInstance.startScan();
    await fixture.componentInstance.startAnalysis();
    await fixture.componentInstance.generateGraph();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const explorer = fixture.debugElement.query(By.directive(GraphVisualizationComponent))
      .componentInstance as GraphVisualizationComponent;
    const page = fixture.nativeElement as HTMLElement;
    await vi.waitFor(() => expect(explorer.masterGraphLoaded()).toBe(true));
    fixture.detectChanges();
    const fileCategory = page.querySelector(
      '.category-card[aria-label="Explore File, 1 nodes"]',
    ) as HTMLButtonElement | null;
    expect(fileCategory).not.toBeNull();
    fileCategory?.click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(explorer.mode()).toBe('category');
    expect(page.textContent).toContain('Category focus: all File nodes');
    expect(explorer.nodes().map((node) => node.type)).toEqual(['file']);
    expect(graphService.query).not.toHaveBeenCalled();

    explorer.toggleNodeType('file', false);
    expect(explorer.mode()).toBe('category');
    expect(explorer.isNodeTypeVisible('file')).toBe(false);
    expect(explorer.visibleNodeCount()).toBe(0);
    expect(graphService.query).not.toHaveBeenCalled();
    explorer.toggleNodeType('file', true);
    expect(explorer.isNodeTypeVisible('file')).toBe(true);
    expect(explorer.visibleNodeCount()).toBe(1);

    const fileNode = graphNodes.nodes.find((node) => node.id === 'file:src/index.ts');
    expect(fileNode).toBeDefined();
    if (fileNode === undefined) {
      throw new Error('The graph fixture must include its analyzed source file.');
    }
    explorer.selectSearchResult(fileNode);
    fixture.detectChanges();
    expect(explorer.parentNodeFor(fileNode)?.id).toBe('folder:src');
    expect(explorer.relationshipsForNode(fileNode)).toHaveLength(1);
    await explorer.revealNodeSource(fileNode);
    expect(projectService.revealSourceFile).toHaveBeenCalledWith(project.id, 'src/index.ts');

    const layoutSelect = page.querySelector('.layout-control select') as HTMLSelectElement | null;
    expect(layoutSelect).not.toBeNull();
    if (layoutSelect !== null) {
      layoutSelect.value = 'dependencies';
      layoutSelect.dispatchEvent(new Event('change'));
    }
    const showAllLabels = page.querySelector(
      '.display-toggle input[type="checkbox"]',
    ) as HTMLInputElement | null;
    expect(showAllLabels).not.toBeNull();
    if (showAllLabels !== null) {
      showAllLabels.checked = true;
      showAllLabels.dispatchEvent(new Event('change'));
    }
    fixture.detectChanges();
    expect(explorer.layoutMode()).toBe('dependencies');
    expect(explorer.showAllLabels()).toBe(true);

    explorer.searchText.set('index.ts');
    explorer.searchPath.set('src');
    await explorer.searchGraph();
    fixture.detectChanges();
    expect(graphService.query).toHaveBeenLastCalledWith(
      project.id,
      expect.objectContaining({
        search: 'index.ts',
        pathPrefix: 'src',
        limit: 100,
        offset: 0,
      }),
    );
    expect(page.querySelector('.result-path')?.textContent).toContain('src/index.ts');

    const masterNodeIds = explorer.masterNodes().map((node) => node.id);
    const masterEdgeIds = explorer.masterEdges().map((edge) => edge.id);
    explorer.toggleCustomNodeSelection('file:src/index.ts', true);
    explorer.showCustomGraph();
    fixture.detectChanges();
    expect(explorer.mode()).toBe('custom');
    expect(explorer.nodes().map((node) => node.id)).toEqual(['file:src/index.ts']);
    expect(explorer.masterNodes().map((node) => node.id)).toEqual(masterNodeIds);
    expect(explorer.masterEdges().map((edge) => edge.id)).toEqual(masterEdgeIds);
    expect(page.textContent).toContain('Custom graph focus');
    explorer.collapsePreviousView();
    fixture.detectChanges();
    expect(explorer.mode()).toBe('search');
  });

  it('allows graph generation when only the language-neutral adapters parsed source files', async () => {
    const fixture = TestBed.createComponent(ProjectDetailsPageComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    await vi.waitFor(() => expect(fixture.componentInstance.loading()).toBe(false));

    const component = fixture.componentInstance;
    const page = fixture.nativeElement as HTMLElement;
    await component.startScan();
    const pythonOnlyAnalysis = analysisResultWithCoverageSchema.parse({
      ...analysisResult,
      status: 'completed',
      filesSelected: 0,
      filesAnalyzed: 0,
      filesSkipped: 0,
      analyzedFiles: [],
      symbols: [],
      imports: [],
      exports: [],
      dependencies: [],
      diagnostics: [],
    });
    analysisService.start = vi.fn(async () => pythonOnlyAnalysis);

    await component.startAnalysis();
    fixture.detectChanges();

    expect(component.analyzedLanguageFiles()).toBe(1);
    const graphButton = Array.from(page.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Generate dependency graph'),
    );
    expect(graphButton).toBeDefined();
    expect(graphButton?.disabled).toBe(false);
  });

  it('shows analysis progress, cancels an in-flight worker, and surfaces worker errors', async () => {
    const fixture = TestBed.createComponent(ProjectDetailsPageComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    await vi.waitFor(() => expect(fixture.componentInstance.loading()).toBe(false));

    const component = fixture.componentInstance;
    const page = fixture.nativeElement as HTMLElement;
    await component.startScan();
    fixture.detectChanges();

    let finishAnalysis: ((value: AnalysisResultWithCoverage) => void) | undefined;
    analysisService.start = vi.fn(
      () => new Promise<AnalysisResultWithCoverage>((resolve) => (finishAnalysis = resolve)),
    );
    const startPromise = component.startAnalysis();
    fixture.detectChanges();
    expect(component.analyzing()).toBe(true);

    analysisProgressListener?.({
      analysisId: analysisResult.analysisId,
      scanId: result.id,
      projectId: project.id,
      phase: 'parsing',
      filesTotal: 1,
      filesProcessed: 0,
      currentPath: 'src/index.ts',
      percentage: 50,
    });
    fixture.detectChanges();
    expect(page.textContent).toContain('Parsing TypeScript and JavaScript syntax');
    expect(page.textContent).toContain('src/index.ts');
    expect(component.activeAnalysisId()).toBe(analysisResult.analysisId);

    await component.cancelAnalysis();
    fixture.detectChanges();
    expect(analysisService.cancel).toHaveBeenCalledWith(analysisResult.analysisId);
    expect(component.cancellingAnalysis()).toBe(true);
    finishAnalysis?.({ ...analysisResult, status: 'cancelled' });
    await startPromise;
    fixture.detectChanges();
    expect(component.currentAnalysis()?.status).toBe('cancelled');
    expect(component.analyzing()).toBe(false);

    analysisService.start = vi.fn(async () => {
      throw new Error('worker unavailable');
    });
    await component.startAnalysis();
    fixture.detectChanges();
    expect(page.querySelector('[role="alert"]')?.textContent).toContain(
      'RepoLens could not complete static analysis.',
    );
  });

  it('cancels a pending analysis if the project route changes before progress supplies its analysis ID', async () => {
    const fixture = TestBed.createComponent(ProjectDetailsPageComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    await vi.waitFor(() => expect(fixture.componentInstance.loading()).toBe(false));

    const component = fixture.componentInstance;
    await component.startScan();
    let finishAnalysis: ((value: AnalysisResultWithCoverage) => void) | undefined;
    analysisService.start = vi.fn(
      () => new Promise<AnalysisResultWithCoverage>((resolve) => (finishAnalysis = resolve)),
    );
    const request = component.startAnalysis();
    params.next(convertToParamMap({ projectId: 'b1b2c3d4-e5f6-47a8-9012-abcdef123456' }));
    await fixture.whenStable();
    expect(component.project()).toBe(project);
    expect(component.currentScan()).toBeNull();
    expect(component.currentAnalysis()).toBeNull();
    finishAnalysis?.(analysisResult);
    await request;
    await vi.waitFor(() =>
      expect(analysisService.cancel).toHaveBeenCalledWith(analysisResult.analysisId),
    );
    fixture.destroy();
  });

  it('does not start a scan until sensitive-file inclusion is explicitly acknowledged', async () => {
    const fixture = TestBed.createComponent(ProjectDetailsPageComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    await vi.waitFor(() => expect(fixture.componentInstance.loading()).toBe(false));

    const component = fixture.componentInstance;
    component.setSensitiveFileInclusion(true);
    expect(component.acknowledgeSensitiveFileRisk()).toBe(false);
    await component.startScan();
    expect(scanService.start).not.toHaveBeenCalled();

    component.acknowledgeSensitiveFileRisk.set(true);
    await component.startScan();
    expect(scanService.start).toHaveBeenCalledOnce();
    expect(scanService.start).toHaveBeenCalledWith(
      project.id,
      expect.objectContaining({
        includeSensitiveFiles: true,
        acknowledgeSensitiveFileRisk: true,
      }),
    );
  });
});
