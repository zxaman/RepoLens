import type { GraphEdge, GraphNode } from '@repolens/shared';
import cytoscape from 'cytoscape';
import { describe, expect, it } from 'vitest';
import { prepareGraphLayout } from './graph-layout.service';
import {
  buildSelectedGraphScope,
  createCytoscapeElements,
  createGraphSvgDocument,
  projectGraphRepresentation,
  type GraphExportModel,
} from './graph-visualization.component';

const projectId = 'a1b2c3d4-e5f6-47a8-9012-abcdef123456';
const sourceLocation = {
  filePath: 'src/app.component.ts',
  startLine: 1,
  startColumn: 1,
  endLine: 1,
  endColumn: 10,
} as const;
const nodes: GraphNode[] = [
  { id: `project:${projectId}`, projectId, type: 'project', name: 'fixture' },
  { id: 'folder:src', projectId, type: 'folder', name: 'src', relativePath: 'src' },
  {
    id: 'file:src/app.component.ts',
    projectId,
    type: 'file',
    name: 'app.component.ts',
    relativePath: 'src/app.component.ts',
  },
  {
    id: 'file:src/util.ts',
    projectId,
    type: 'file',
    name: 'util.ts',
    relativePath: 'src/util.ts',
  },
  {
    id: 'symbol:src/app.component.ts#class:AppComponent',
    projectId,
    type: 'component',
    name: 'A <component> & B',
    filePath: 'src/app.component.ts',
    symbolId: 'src/app.component.ts#class:AppComponent',
    symbolKind: 'class',
    location: sourceLocation,
  },
];
const edges: GraphEdge[] = [
  {
    id: 'contains:project-src',
    projectId,
    type: 'contains',
    sourceId: `project:${projectId}`,
    targetId: 'folder:src',
  },
  {
    id: 'contains:src-app',
    projectId,
    type: 'contains',
    sourceId: 'folder:src',
    targetId: 'file:src/app.component.ts',
  },
  {
    id: 'contains:src-util',
    projectId,
    type: 'contains',
    sourceId: 'folder:src',
    targetId: 'file:src/util.ts',
  },
  {
    id: 'contains:app-component',
    projectId,
    type: 'contains',
    sourceId: 'file:src/app.component.ts',
    targetId: 'symbol:src/app.component.ts#class:AppComponent',
    evidenceId: 'src/app.component.ts#class:AppComponent',
    sourceLocation,
  },
  {
    id: 'imports:app-util',
    projectId,
    type: 'imports',
    sourceId: 'file:src/app.component.ts',
    targetId: 'file:src/util.ts',
    evidenceId: 'src/app.component.ts#import:static:1:1',
    sourceLocation,
    dependencyKind: 'local',
    specifier: './util<&',
  },
];

function exportModel(): GraphExportModel {
  return {
    nodes,
    edges,
    positions: prepareGraphLayout(nodes, edges, 'architecture').positions,
  };
}

describe('graph visualization integrity and exports', () => {
  it('maps the complete architecture as actual flat nodes and relationships, retaining path metadata', () => {
    const plan = prepareGraphLayout(nodes, edges, 'architecture');
    const bundle = createCytoscapeElements(nodes, edges, plan);

    expect(bundle.nodeElementIdByGraphId.size).toBe(nodes.length);
    expect(bundle.edgeElementIdByGraphId.size).toBe(edges.length);
    expect(bundle.elements).toHaveLength(nodes.length + edges.length);
    expect(
      bundle.elements
        .filter((element) => element.group === 'nodes')
        .map((element) => element.data.graphId)
        .sort(),
    ).toEqual(nodes.map((node) => node.id).sort());
    expect(
      bundle.elements
        .filter((element) => element.group === 'edges')
        .map((element) => element.data.graphId)
        .sort(),
    ).toEqual(edges.map((edge) => edge.id).sort());

    const folderElement = bundle.elements.find((element) => element.data.graphId === 'folder:src');
    const componentElement = bundle.elements.find(
      (element) => element.data.graphId === 'symbol:src/app.component.ts#class:AppComponent',
    );
    expect(folderElement?.data).toMatchObject({ type: 'folder', groupedCount: 4 });
    expect(folderElement?.data.parent).toBeUndefined();
    expect(folderElement?.data.label).toContain('4 items');
    expect(componentElement?.data.parent).toBeUndefined();
    expect(
      bundle.elements
        .filter((element) => element.group === 'nodes')
        .every((element) => element.data.parent === undefined),
    ).toBe(true);

    const hierarchyPlan = prepareGraphLayout(nodes, edges, 'hierarchical');
    const hierarchyBundle = createCytoscapeElements(nodes, edges, hierarchyPlan);
    const hierarchyComponent = hierarchyBundle.elements.find(
      (element) => element.data.graphId === 'symbol:src/app.component.ts#class:AppComponent',
    );
    expect(hierarchyComponent?.data.parent).toBe(
      hierarchyBundle.nodeElementIdByGraphId.get('file:src/app.component.ts'),
    );
    expect(nodes).toHaveLength(5);
    expect(edges).toHaveLength(5);
  });

  it('keeps the optional Hierarchical view compound bounds around labels and separates siblings', () => {
    const plan = prepareGraphLayout(nodes, edges, 'hierarchical');
    const bundle = createCytoscapeElements(nodes, edges, plan);
    const cy = cytoscape({
      headless: true,
      styleEnabled: true,
      elements: [],
      style: [
        {
          selector: 'node',
          style: {
            label: 'data(shortLabel)',
            width: 'data(size)',
            height: 'data(size)',
            'font-size': 12,
            'text-max-width': '220px',
            'text-valign': 'bottom',
            'text-margin-y': 6,
          },
        },
        {
          selector: 'node:parent',
          style: {
            'compound-sizing-wrt-labels': 'include',
            padding: '42px',
            'min-width': '220px',
            'min-height': '48px',
            'text-valign': 'top',
          },
        },
        { selector: 'edge', style: { width: 1, 'curve-style': 'taxi' } },
      ],
      layout: { name: 'null' },
    });
    try {
      cy.add(bundle.elements);
      cy.nodes().forEach((element) => {
        if (element.isParent()) {
          return;
        }
        const graphId = element.data('graphId') as string;
        const position = plan.positions.get(graphId);
        if (position !== undefined) {
          element.position({ x: position.x, y: position.y });
        }
      });
      cy.layout({ name: 'preset', fit: false, animate: false }).run();

      const folder = cy.nodes().filter((node) => node.data('graphId') === 'folder:src');
      const appFile = cy
        .nodes()
        .filter((node) => node.data('graphId') === 'file:src/app.component.ts');
      const utilFile = cy.nodes().filter((node) => node.data('graphId') === 'file:src/util.ts');
      expect(folder.isParent()).toBe(true);
      const folderBounds = folder.boundingBox({ includeLabels: true });
      const appBounds = appFile.boundingBox({ includeLabels: true });
      const utilBounds = utilFile.boundingBox({ includeLabels: true });
      expect(folderBounds.x1).toBeLessThanOrEqual(appBounds.x1);
      expect(folderBounds.x2).toBeGreaterThanOrEqual(appBounds.x2);
      expect(folderBounds.y1).toBeLessThanOrEqual(appBounds.y1);
      expect(folderBounds.y2).toBeGreaterThanOrEqual(appBounds.y2);
      expect(
        appBounds.x2 < utilBounds.x1 ||
          utilBounds.x2 < appBounds.x1 ||
          appBounds.y2 < utilBounds.y1 ||
          utilBounds.y2 < appBounds.y1,
      ).toBe(true);
      const edgeEndpointsValid: boolean[] = [];
      cy.edges().forEach((edge) => {
        edgeEndpointsValid.push(edge.source().length > 0 && edge.target().length > 0);
      });
      expect(edgeEndpointsValid.every(Boolean)).toBe(true);
    } finally {
      cy.destroy();
    }
  });

  it('projects Detailed Dependency from actual file/import records without mutating the master data', () => {
    const projection = projectGraphRepresentation(nodes, edges, 'dependencies');

    expect(projection.nodes.map((node) => node.id).sort()).toEqual(
      ['file:src/app.component.ts', 'file:src/util.ts'].sort(),
    );
    expect(projection.edges.map((edge) => edge.id)).toEqual(['imports:app-util']);
    expect(nodes).toHaveLength(5);
    expect(edges).toHaveLength(5);
  });

  it('focuses a folder on its real descendants and only one-hop direct/reverse dependencies', () => {
    const focusNodes: GraphNode[] = [
      { id: `project:${projectId}`, projectId, type: 'project', name: 'fixture' },
      { id: 'folder:src', projectId, type: 'folder', name: 'src', relativePath: 'src' },
      {
        id: 'folder:src/features',
        projectId,
        type: 'folder',
        name: 'features',
        relativePath: 'src/features',
      },
      {
        id: 'file:src/features/app.ts',
        projectId,
        type: 'file',
        name: 'app.ts',
        relativePath: 'src/features/app.ts',
      },
      {
        id: 'symbol:src/features/app.ts#class:App',
        projectId,
        type: 'component',
        name: 'App',
        filePath: 'src/features/app.ts',
        symbolId: 'src/features/app.ts#class:App',
        symbolKind: 'class',
        location: { ...sourceLocation, filePath: 'src/features/app.ts' },
      },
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
      { id: 'folder:tests', projectId, type: 'folder', name: 'tests', relativePath: 'tests' },
      {
        id: 'file:tests/app.spec.ts',
        projectId,
        type: 'file',
        name: 'app.spec.ts',
        relativePath: 'tests/app.spec.ts',
      },
    ];
    const focusEdges: GraphEdge[] = [
      {
        id: 'contains:p-src',
        projectId,
        type: 'contains',
        sourceId: `project:${projectId}`,
        targetId: 'folder:src',
      },
      {
        id: 'contains:src-features',
        projectId,
        type: 'contains',
        sourceId: 'folder:src',
        targetId: 'folder:src/features',
      },
      {
        id: 'contains:features-app',
        projectId,
        type: 'contains',
        sourceId: 'folder:src/features',
        targetId: 'file:src/features/app.ts',
      },
      {
        id: 'contains:app-symbol',
        projectId,
        type: 'contains',
        sourceId: 'file:src/features/app.ts',
        targetId: 'symbol:src/features/app.ts#class:App',
      },
      {
        id: 'contains:src-services',
        projectId,
        type: 'contains',
        sourceId: 'folder:src',
        targetId: 'folder:src/services',
      },
      {
        id: 'contains:services-api',
        projectId,
        type: 'contains',
        sourceId: 'folder:src/services',
        targetId: 'file:src/services/api.ts',
      },
      {
        id: 'contains:p-tests',
        projectId,
        type: 'contains',
        sourceId: `project:${projectId}`,
        targetId: 'folder:tests',
      },
      {
        id: 'contains:tests-spec',
        projectId,
        type: 'contains',
        sourceId: 'folder:tests',
        targetId: 'file:tests/app.spec.ts',
      },
      {
        id: 'imports:app-api',
        projectId,
        type: 'imports',
        sourceId: 'file:src/features/app.ts',
        targetId: 'file:src/services/api.ts',
        evidenceId: 'imports:app-api:evidence',
        sourceLocation: { ...sourceLocation, filePath: 'src/features/app.ts' },
        dependencyKind: 'local',
        specifier: '../services/api',
      },
      {
        id: 'imports:api-app',
        projectId,
        type: 'imports',
        sourceId: 'file:src/services/api.ts',
        targetId: 'file:src/features/app.ts',
        evidenceId: 'imports:api-app:evidence',
        sourceLocation: { ...sourceLocation, filePath: 'src/services/api.ts' },
        dependencyKind: 'local',
        specifier: '../features/app',
      },
      {
        id: 'imports:api-test',
        projectId,
        type: 'imports',
        sourceId: 'file:src/services/api.ts',
        targetId: 'file:tests/app.spec.ts',
        evidenceId: 'imports:api-test:evidence',
        sourceLocation: { ...sourceLocation, filePath: 'src/services/api.ts' },
        dependencyKind: 'local',
        specifier: '../../tests/app.spec',
      },
    ];
    const plan = prepareGraphLayout(focusNodes, focusEdges, 'architecture');
    const scope = buildSelectedGraphScope(
      focusNodes,
      focusEdges,
      'folder:src/features',
      plan.parentByNodeId,
    );

    expect(scope.nodes.map((node) => node.id).sort()).toEqual(
      [
        'folder:src/features',
        'file:src/features/app.ts',
        'symbol:src/features/app.ts#class:App',
        'file:src/services/api.ts',
      ].sort(),
    );
    expect(scope.edges.map((edge) => edge.id).sort()).toEqual(
      ['contains:features-app', 'contains:app-symbol', 'imports:app-api', 'imports:api-app'].sort(),
    );
    expect(scope.nodesTruncated).toBe(false);
    expect(scope.edgesTruncated).toBe(false);
    expect(focusNodes).toHaveLength(9);
    expect(focusEdges).toHaveLength(11);

    const capped = buildSelectedGraphScope(
      focusNodes,
      focusEdges,
      'folder:src/features',
      plan.parentByNodeId,
      3,
    );
    expect(capped.nodesTruncated).toBe(true);
    expect(capped.nodes.map((node) => node.id)).not.toContain('file:src/services/api.ts');
  });

  it('exports all graph nodes, omits structural links by default, and allows explicit containment export', () => {
    const document = createGraphSvgDocument(exportModel(), true, true);
    const explicitStructuralExport = createGraphSvgDocument(exportModel(), true, true, true);

    expect(document.svg.startsWith('<svg')).toBe(true);
    expect(document.svg.match(/class="architecture-node"/g)).toHaveLength(nodes.length);
    expect(document.svg.match(/class="relationship"/g)).toHaveLength(
      edges.filter((edge) => edge.type !== 'contains').length,
    );
    expect(explicitStructuralExport.svg.match(/class="relationship"/g)).toHaveLength(edges.length);
    expect(document.svg).not.toContain(' contains ');
    expect(document.svg).toContain('A &lt;component&gt; &amp; B');
    expect(document.svg).toContain('./util&lt;&amp;');
    expect(document.svg).toContain('4 actual records');
    expect(document.svg).toContain(`${nodes.length.toLocaleString()}-node architecture graph`);
    expect(document.width).toBeGreaterThan(0);
    expect(document.height).toBeGreaterThan(0);
  });

  it('exports collapsed module regions and aggregated actual links in the current-view SVG', () => {
    const model = exportModel();
    const document = createGraphSvgDocument(
      {
        ...model,
        clusterRegions: [
          {
            rootNodeId: 'folder:src',
            x1: -180,
            y1: -70,
            x2: -20,
            y2: 60,
            label: 'src/core/auth',
            count: 12,
            color: '#60a5fa',
          },
          {
            rootNodeId: 'file:src/util.ts',
            x1: 40,
            y1: -70,
            x2: 200,
            y2: 60,
            label: 'src/features/orders',
            count: 8,
            color: '#34d399',
          },
        ],
        clusterLinks: [
          {
            sourceClusterId: 'folder:src',
            targetClusterId: 'file:src/util.ts',
            count: 3,
            type: 'imports',
            countsByType: { imports: 2, exports: 1 },
          },
        ],
      },
      true,
      false,
    );

    expect(document.svg.match(/class="cluster-region"/g)).toHaveLength(2);
    expect(document.svg.match(/class="cluster-relationship"/g)).toHaveLength(1);
    expect(document.svg).toContain('src/core/auth · 12');
    expect(document.svg).toContain('3 actual relationships (2 imports, 1 exports)');
  });

  it('derives export positions when absent and rejects an empty graph', () => {
    const model = exportModel();
    const document = createGraphSvgDocument({ ...model, positions: new Map() }, false, false);
    expect(document.svg.match(/class="architecture-node"/g)).toHaveLength(nodes.length);
    expect(() =>
      createGraphSvgDocument({ nodes: [], edges: [], positions: new Map() }, false, false),
    ).toThrow('There are no graph nodes available to export.');
  });
});
