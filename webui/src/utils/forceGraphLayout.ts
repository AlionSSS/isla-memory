export interface GraphCanvasNode {
  id: string;
  label: string;
  group: string;
  radius: number;
  color: string;
  meta?: string;
}

export interface GraphCanvasEdge {
  id: string;
  source: string;
  target: string;
  label: string;
  weight: number;
  dashed?: boolean;
  directed?: boolean;
  color?: string;
}

export interface SimNode extends GraphCanvasNode {
  x: number;
  y: number;
  vx: number;
  vy: number;
}

export interface TransformState {
  x: number;
  y: number;
  k: number;
}

export interface EdgeSlot {
  index: number;
  total: number;
}

export interface EdgeGeometry {
  pathD: string;
  labelX: number;
  labelY: number;
  textAnchor: 'start' | 'middle' | 'end';
}

export const SVG_WIDTH = 880;
export const SVG_HEIGHT = 540;
export const MIN_SCALE = 0.35;
export const MAX_SCALE = 3;
export const LARGE_NODE_THRESHOLD = 120;
export const LARGE_EDGE_THRESHOLD = 250;

export function zoomAtPoint(prev: TransformState, svgX: number, svgY: number, factor: number): TransformState {
  const nextK = Math.min(MAX_SCALE, Math.max(MIN_SCALE, prev.k * factor));
  if (nextK === prev.k) return prev;
  const ratio = nextK / prev.k;
  return {
    x: svgX - (svgX - prev.x) * ratio,
    y: svgY - (svgY - prev.y) * ratio,
    k: nextK,
  };
}

/**
 * Group edges between the same pair of nodes so parallel/bidirectional relations curve apart cleanly.
 */
export function buildEdgeSlotMap(edges: readonly GraphCanvasEdge[]): Map<string, EdgeSlot> {
  const pairGroups = new Map<string, GraphCanvasEdge[]>();
  for (const edge of edges) {
    const key = edge.source < edge.target ? `${edge.source}\0${edge.target}` : `${edge.target}\0${edge.source}`;
    const list = pairGroups.get(key);
    if (list) list.push(edge);
    else pairGroups.set(key, [edge]);
  }
  const map = new Map<string, EdgeSlot>();
  for (const list of pairGroups.values()) {
    const total = list.length;
    for (let i = 0; i < total; i += 1) {
      map.set(list[i]!.id, { index: i, total });
    }
  }
  return map;
}

export function computeEdgeGeometry(
  edge: GraphCanvasEdge,
  src: SimNode,
  tgt: SimNode,
  slot: EdgeSlot,
): EdgeGeometry | null {
  if (src.id === tgt.id) {
    const angle = -Math.PI / 4 + slot.index * 0.65;
    const spreadR = src.radius + 28 + slot.index * 14;
    const startA = angle - 0.42;
    const endA = angle + 0.42;
    const sx = src.x + Math.cos(startA) * (src.radius + 2);
    const sy = src.y + Math.sin(startA) * (src.radius + 2);
    const ex = src.x + Math.cos(endA) * (src.radius + (edge.directed ? 5 : 2));
    const ey = src.y + Math.sin(endA) * (src.radius + (edge.directed ? 5 : 2));
    const c1x = src.x + Math.cos(startA - 0.35) * spreadR;
    const c1y = src.y + Math.sin(startA - 0.35) * spreadR;
    const c2x = src.x + Math.cos(endA + 0.35) * spreadR;
    const c2y = src.y + Math.sin(endA + 0.35) * spreadR;
    return {
      pathD: `M ${sx} ${sy} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${ex} ${ey}`,
      labelX: src.x + Math.cos(angle) * (spreadR + 4),
      labelY: src.y + Math.sin(angle) * (spreadR + 4),
      textAnchor: Math.cos(angle) > 0.3 ? 'start' : Math.cos(angle) < -0.3 ? 'end' : 'middle',
    };
  }

  const forward = src.id < tgt.id;
  const ax = forward ? src.x : tgt.x;
  const ay = forward ? src.y : tgt.y;
  const bx = forward ? tgt.x : src.x;
  const by = forward ? tgt.y : src.y;
  const abDx = bx - ax;
  const abDy = by - ay;
  const dist = Math.hypot(abDx, abDy);
  if (dist < 1) return null;

  const nx = -abDy / dist;
  const ny = abDx / dist;
  const mx = (src.x + tgt.x) / 2;
  const my = (src.y + tgt.y) / 2;

  const spread = slot.total === 2 ? 64 : slot.total === 3 ? 56 : Math.max(44, 140 / slot.total);
  const curveOffset = slot.total > 1 ? (slot.index - (slot.total - 1) / 2) * spread : 0;
  const cx = mx + nx * curveOffset;
  const cy = my + ny * curveOffset;

  const sDx = cx - src.x;
  const sDy = cy - src.y;
  const sLen = Math.max(Math.hypot(sDx, sDy), 1);
  const startX = src.x + (sDx / sLen) * (src.radius + 2);
  const startY = src.y + (sDy / sLen) * (src.radius + 2);

  const eDx = tgt.x - cx;
  const eDy = tgt.y - cy;
  const eLen = Math.max(Math.hypot(eDx, eDy), 1);
  const endX = tgt.x - (eDx / eLen) * (tgt.radius + (edge.directed ? 5 : 2));
  const endY = tgt.y - (eDy / eLen) * (tgt.radius + (edge.directed ? 5 : 2));

  const pathD =
    Math.abs(curveOffset) < 0.5
      ? `M ${startX} ${startY} L ${endX} ${endY}`
      : `M ${startX} ${startY} Q ${cx} ${cy} ${endX} ${endY}`;

  if (Math.abs(curveOffset) < 0.5) {
    return {
      pathD,
      labelX: (startX + endX) / 2,
      labelY: (startY + endY) / 2 - 5,
      textAnchor: 'middle',
    };
  }

  const t = Math.min(0.62, Math.max(0.38, 0.5 + (slot.index - (slot.total - 1) / 2) * 0.08));
  const omt = 1 - t;
  const ptX = omt * omt * startX + 2 * omt * t * cx + t * t * endX;
  const ptY = omt * omt * startY + 2 * omt * t * cy + t * t * endY;
  const sign = Math.sign(curveOffset);
  const sideX = nx * sign;
  const sideY = ny * sign;
  const labelX = ptX + sideX * 7;

  if (sideX > 0.35) {
    return { pathD, labelX, labelY: ptY + sideY * 5 + 3, textAnchor: 'start' };
  }
  if (sideX < -0.35) {
    return { pathD, labelX, labelY: ptY + sideY * 5 + 3, textAnchor: 'end' };
  }
  return { pathD, labelX, labelY: ptY + (sideY < 0 ? -6 : 11), textAnchor: 'middle' };
}

export function initializeSimNodes(
  nodes: readonly GraphCanvasNode[],
  prevById: ReadonlyMap<string, SimNode>,
): SimNode[] {
  const count = Math.max(nodes.length, 1);
  return nodes.map((n, idx) => {
    const prev = prevById.get(n.id);
    if (prev) return { ...n, x: prev.x, y: prev.y, vx: 0, vy: 0 };
    const angle = (idx / count) * Math.PI * 2;
    const dist = 130 + (idx % 4) * 58;
    return {
      ...n,
      x: SVG_WIDTH / 2 + Math.cos(angle) * dist,
      y: SVG_HEIGHT / 2 + Math.sin(angle) * dist,
      vx: 0,
      vy: 0,
    };
  });
}

export function stepForceSimulation(
  list: SimNode[],
  byId: ReadonlyMap<string, SimNode>,
  edges: readonly GraphCanvasEdge[],
  alpha: number,
  pinnedNodeIds: { draggedNodeId?: string | null; pinnedNodeId?: string | null } = {},
): void {
  for (let i = 0; i < list.length; i += 1) {
    const a = list[i]!;
    a.vx += (SVG_WIDTH / 2 - a.x) * 0.0025 * alpha;
    a.vy += (SVG_HEIGHT / 2 - a.y) * 0.0025 * alpha;
    for (let j = i + 1; j < list.length; j += 1) {
      const b = list[j]!;
      let dx = b.x - a.x;
      let dy = b.y - a.y;
      const distSq = Math.max(dx * dx + dy * dy, 64);
      const dist = Math.sqrt(distSq);
      let force = (3600 * alpha) / distSq;
      const minDist = a.radius + b.radius + 36;
      if (dist < minDist) {
        force += (minDist - dist) * 0.14 * alpha;
      }
      dx /= dist;
      dy /= dist;
      a.vx -= dx * force;
      a.vy -= dy * force;
      b.vx += dx * force;
      b.vy += dy * force;
    }
  }

  for (let i = 0; i < edges.length; i += 1) {
    const edge = edges[i]!;
    const src = byId.get(edge.source);
    const tgt = byId.get(edge.target);
    if (!src || !tgt) continue;
    const dx = tgt.x - src.x;
    const dy = tgt.y - src.y;
    const dist = Math.max(Math.sqrt(dx * dx + dy * dy), 1);
    const targetLen = 175;
    const spring = ((dist - targetLen) / dist) * 0.045 * alpha;
    src.vx += dx * spring;
    src.vy += dy * spring;
    tgt.vx -= dx * spring;
    tgt.vy -= dy * spring;
  }

  for (let i = 0; i < list.length; i += 1) {
    const n = list[i]!;
    if (n.id === pinnedNodeIds.draggedNodeId || n.id === pinnedNodeIds.pinnedNodeId) {
      n.vx = 0;
      n.vy = 0;
      continue;
    }
    n.vx *= 0.82;
    n.vy *= 0.82;
    n.x += n.vx;
    n.y += n.vy;
  }
}

/**
 * Draw active/hovered edges last so their curves and labels sit on top.
 */
export function sortEdgesForDraw(
  edges: readonly GraphCanvasEdge[],
  selectedEdgeId: string | null,
  hoveredEdgeId: string | null,
  selectedNodeId: string | null,
): GraphCanvasEdge[] {
  const score = (e: GraphCanvasEdge) =>
    e.id === selectedEdgeId
      ? 3
      : e.id === hoveredEdgeId
        ? 2
        : e.source === selectedNodeId || e.target === selectedNodeId
          ? 1
          : 0;
  return [...edges].sort((a, b) => score(a) - score(b));
}
