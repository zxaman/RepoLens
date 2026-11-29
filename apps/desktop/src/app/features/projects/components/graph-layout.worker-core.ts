import cytoscape from 'cytoscape';
import type {
  GraphLayoutWorkerRequest,
  GraphLayoutWorkerResponse,
} from './graph-layout.worker.types';
import './cytoscape-layout.extensions';
import { forceLayoutOptions } from './graph-layout.options';

/** Runs force layout on a headless Cytoscape copy; the renderer's validated graph is untouched. */
export function calculateGraphLayout(request: GraphLayoutWorkerRequest): GraphLayoutWorkerResponse {
  const nodeIds = new Set<string>();
  for (const node of request.nodes) {
    if (
      node.id.length === 0 ||
      nodeIds.has(node.id) ||
      !Number.isFinite(node.width) ||
      !Number.isFinite(node.height) ||
      node.width <= 0 ||
      node.height <= 0
    ) {
      throw new Error('The background layout received invalid or duplicate node geometry.');
    }
    nodeIds.add(node.id);
  }
  for (const edge of request.edges) {
    if (edge.id.length === 0 || !nodeIds.has(edge.source) || !nodeIds.has(edge.target)) {
      throw new Error(
        `The background layout received an invalid endpoint for ${edge.id || 'an edge'}.`,
      );
    }
  }

  if (request.nodes.length === 0) {
    return { requestId: request.requestId, positions: [] };
  }

  const elements: cytoscape.ElementDefinition[] = [
    ...request.nodes.map((node) => ({
      group: 'nodes' as const,
      data: {
        id: node.id,
        type: node.type,
        layoutWidth: node.width,
        layoutHeight: node.height,
      },
    })),
    ...request.edges.map((edge) => ({
      group: 'edges' as const,
      data: {
        id: edge.id,
        source: edge.source,
        target: edge.target,
        type: edge.type,
      },
    })),
  ];
  const cy = cytoscape({
    headless: true,
    styleEnabled: true,
    elements,
    style: [
      {
        selector: 'node',
        style: {
          width: 'data(layoutWidth)',
          height: 'data(layoutHeight)',
        },
      },
      { selector: 'edge', style: { width: 1 } },
    ],
    layout: { name: 'null' },
  });

  try {
    cy.layout(forceLayoutOptions(request.layout, request.nodes.length)).run();
    const positions = cy.nodes().map((node) => ({
      id: node.id(),
      x: node.position('x'),
      y: node.position('y'),
    }));
    if (
      positions.length !== request.nodes.length ||
      positions.some((position) => !Number.isFinite(position.x) || !Number.isFinite(position.y))
    ) {
      throw new Error(
        `The background layout did not place every visible graph node (${positions.length}/${request.nodes.length}; ${positions.filter((position) => !Number.isFinite(position.x) || !Number.isFinite(position.y)).length} non-finite).`,
      );
    }
    return { requestId: request.requestId, positions };
  } finally {
    cy.destroy();
  }
}
