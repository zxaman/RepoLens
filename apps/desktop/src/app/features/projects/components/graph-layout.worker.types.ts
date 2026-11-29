import type { GraphEdgeType, GraphNodeType } from '@repolens/shared';
import type { ForceLayoutName } from './graph-layout.options';

export interface GraphLayoutWorkerNode {
  readonly id: string;
  readonly type: GraphNodeType;
  readonly width: number;
  readonly height: number;
}

export interface GraphLayoutWorkerEdge {
  readonly id: string;
  readonly source: string;
  readonly target: string;
  readonly type: GraphEdgeType;
}

export interface GraphLayoutWorkerRequest {
  readonly requestId: number;
  readonly layout: ForceLayoutName;
  readonly nodes: readonly GraphLayoutWorkerNode[];
  readonly edges: readonly GraphLayoutWorkerEdge[];
}

export interface GraphLayoutWorkerPosition {
  readonly id: string;
  readonly x: number;
  readonly y: number;
}

export type GraphLayoutWorkerResponse =
  | {
      readonly requestId: number;
      readonly positions: readonly GraphLayoutWorkerPosition[];
    }
  | {
      readonly requestId: number;
      readonly error: string;
    };
