import type { GraphEdge, GraphNode } from '@repolens/shared';
import { describe, expect, it } from 'vitest';
import { prepareGraphLayout } from './graph-layout.service';
import {
  createCytoscapeElements,
  createGraphSvgDocument,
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
  it('maps every validated graph identity once and uses only evidence-backed visual parents', () => {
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
    expect(folderElement?.data.label).toContain('4 items');
    expect(componentElement?.data.parent).toBe(
      bundle.nodeElementIdByGraphId.get('file:src/app.component.ts'),
    );
    expect(nodes).toHaveLength(5);
    expect(edges).toHaveLength(4);
  });

  it('exports all graph nodes and relationships as escaped SVG with grouped-record disclosure', () => {
    const document = createGraphSvgDocument(exportModel(), true, true);

    expect(document.svg.startsWith('<svg')).toBe(true);
    expect(document.svg.match(/class="architecture-node"/g)).toHaveLength(nodes.length);
    expect(document.svg.match(/class="relationship"/g)).toHaveLength(edges.length);
    expect(document.svg).toContain('A &lt;component&gt; &amp; B');
    expect(document.svg).toContain('./util&lt;&amp;');
    expect(document.svg).toContain('4 actual records');
    expect(document.svg).toContain(`${nodes.length.toLocaleString()}-node architecture graph`);
    expect(document.width).toBeGreaterThan(0);
    expect(document.height).toBeGreaterThan(0);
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
