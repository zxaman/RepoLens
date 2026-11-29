import type cytoscape from 'cytoscape';

interface LayoutPoint {
  readonly x: number;
  readonly y: number;
}

interface LayoutNodeBounds extends LayoutPoint {
  readonly width: number;
  readonly height: number;
}

interface LayoutEdgeBounds {
  readonly startX: number;
  readonly startY: number;
  readonly endX: number;
  readonly endY: number;
}

interface LayoutSubgraph {
  readonly nodes: readonly LayoutNodeBounds[];
  readonly edges: readonly LayoutEdgeBounds[];
}

interface ComponentShift {
  readonly dx: number;
  readonly dy: number;
}

interface LayoutUtilities {
  packComponents(
    components: readonly LayoutSubgraph[],
    randomize?: boolean,
  ): { readonly shifts: readonly ComponentShift[] };
}

interface LayoutUtilitiesScratch {
  readonly instance?: LayoutUtilities;
}

interface ComponentBounds {
  readonly index: number;
  readonly minX: number;
  readonly minY: number;
  readonly width: number;
  readonly height: number;
}

const COMPONENT_SPACING = 180;

/**
 * Supplies fCoSE's optional component-packing hook without another large layout dependency.
 * Components are discovered from the real visible Cytoscape relationships; this only separates
 * their resulting bounds and never creates or changes graph nodes or edges.
 */
export const cytoscapeComponentPacker: cytoscape.Ext = (cy) => {
  cy(
    'core',
    'layoutUtilities',
    function (this: cytoscape.Core, options?: unknown): LayoutUtilities | null {
      const scratch = this.scratch('repolensComponentPacker') as LayoutUtilitiesScratch | undefined;
      if (options === 'get') {
        return scratch?.instance ?? null;
      }

      if (scratch?.instance !== undefined) {
        return scratch.instance;
      }

      const instance: LayoutUtilities = { packComponents: packComponents };
      this.scratch('repolensComponentPacker', { instance } satisfies LayoutUtilitiesScratch);
      return instance;
    },
  );
};

function packComponents(components: readonly LayoutSubgraph[]): {
  readonly shifts: readonly ComponentShift[];
} {
  const bounds = components.map((component, index) => componentBounds(component, index));
  if (bounds.length <= 1) {
    return { shifts: bounds.map(() => ({ dx: 0, dy: 0 })) };
  }

  const totalArea = bounds.reduce(
    (total, component) =>
      total + (component.width + COMPONENT_SPACING) * (component.height + COMPONENT_SPACING),
    0,
  );
  const targetWidth = Math.max(
    ...bounds.map((component) => component.width),
    Math.sqrt(totalArea * 1.35),
  );
  const placements = new Map<number, LayoutPoint>();
  const ordered = [...bounds].sort(
    (left, right) =>
      right.width * right.height - left.width * left.height ||
      right.height - left.height ||
      left.index - right.index,
  );

  let cursorX = 0;
  let cursorY = 0;
  let rowHeight = 0;
  let packedWidth = 0;
  for (const component of ordered) {
    if (cursorX > 0 && cursorX + component.width > targetWidth) {
      cursorY += rowHeight + COMPONENT_SPACING;
      cursorX = 0;
      rowHeight = 0;
    }
    placements.set(component.index, { x: cursorX, y: cursorY });
    cursorX += component.width + COMPONENT_SPACING;
    rowHeight = Math.max(rowHeight, component.height);
    packedWidth = Math.max(packedWidth, cursorX - COMPONENT_SPACING);
  }
  const packedHeight = cursorY + rowHeight;

  return {
    shifts: bounds.map((component) => {
      const placement = placements.get(component.index);
      if (placement === undefined) {
        return { dx: 0, dy: 0 };
      }
      return {
        dx:
          placement.x +
          component.width / 2 -
          packedWidth / 2 -
          (component.minX + component.width / 2),
        dy:
          placement.y +
          component.height / 2 -
          packedHeight / 2 -
          (component.minY + component.height / 2),
      };
    }),
  };
}

function componentBounds(component: LayoutSubgraph, index: number): ComponentBounds {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  const includePoint = (x: number, y: number): void => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return;
    }
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  };

  for (const node of component.nodes) {
    const width = Number.isFinite(node.width) ? Math.max(0, node.width) : 0;
    const height = Number.isFinite(node.height) ? Math.max(0, node.height) : 0;
    if (Number.isFinite(node.x) && Number.isFinite(node.y)) {
      minX = Math.min(minX, node.x);
      minY = Math.min(minY, node.y);
      maxX = Math.max(maxX, node.x + width);
      maxY = Math.max(maxY, node.y + height);
    }
  }
  for (const edge of component.edges) {
    includePoint(edge.startX, edge.startY);
    includePoint(edge.endX, edge.endY);
  }

  if (![minX, minY, maxX, maxY].every(Number.isFinite)) {
    return { index, minX: 0, minY: 0, width: 1, height: 1 };
  }
  return {
    index,
    minX,
    minY,
    width: Math.max(1, maxX - minX),
    height: Math.max(1, maxY - minY),
  };
}
