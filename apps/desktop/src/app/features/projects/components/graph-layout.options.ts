import type cytoscape from 'cytoscape';
import type { GraphEdgeType, GraphNodeType } from '@repolens/shared';

export type ForceLayoutName = 'cose' | 'fcose';

/** Shared tuning for background and last-resort in-renderer force layouts. */
export function forceLayoutOptions(
  name: ForceLayoutName,
  nodeCount: number,
): cytoscape.LayoutOptions {
  const nodeRepulsion = (node: cytoscape.NodeSingular): number =>
    nodeRepulsionForType(node.data('type') as GraphNodeType);
  const idealEdgeLength = (edge: cytoscape.EdgeSingular): number =>
    idealLengthForType(edge.data('type') as GraphEdgeType);
  const edgeElasticity = (edge: cytoscape.EdgeSingular): number =>
    edge.data('type') === 'contains' ? 0.3 : 0.42;

  if (name === 'fcose') {
    return {
      name: 'fcose',
      quality: 'default',
      randomize: true,
      animate: false,
      fit: false,
      padding: 88,
      nodeDimensionsIncludeLabels: false,
      uniformNodeDimensions: false,
      nodeRepulsion,
      idealEdgeLength,
      edgeElasticity,
      gravity: 0.1,
      gravityRange: 4.5,
      nodeSeparation: 100,
      sampleSize: 40,
      numIter: nodeCount > 4_000 ? 200 : nodeCount > 2_000 ? 260 : 320,
      tile: true,
      tilingPaddingHorizontal: 28,
      tilingPaddingVertical: 28,
      packComponents: true,
    } as unknown as cytoscape.LayoutOptions;
  }

  return {
    name: 'cose',
    fit: false,
    animate: false,
    randomize: true,
    refresh: 8,
    padding: 72,
    numIter: nodeCount > 1_000 ? 120 : 180,
    nodeRepulsion,
    nodeOverlap: 26,
    idealEdgeLength,
    edgeElasticity,
    componentSpacing: 210,
    gravity: 0.09,
  };
}

function nodeRepulsionForType(type: GraphNodeType): number {
  switch (type) {
    case 'project':
      return 16_000;
    case 'folder':
      return 14_000;
    case 'file':
      return 12_000;
    default:
      return 10_500;
  }
}

function idealLengthForType(type: GraphEdgeType): number {
  switch (type) {
    case 'contains':
      return 96;
    case 'imports':
      return 158;
    case 'calls':
    case 'api-call':
      return 144;
    case 'exports':
    case 'implements':
    case 'extends':
    case 'uses-model':
      return 136;
  }
}
