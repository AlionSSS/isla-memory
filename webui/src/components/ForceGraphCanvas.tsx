import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  buildEdgeSlotMap,
  computeEdgeGeometry,
  type GraphCanvasEdge,
  type GraphCanvasNode,
  initializeSimNodes,
  LARGE_EDGE_THRESHOLD,
  LARGE_NODE_THRESHOLD,
  type SimNode,
  SVG_HEIGHT,
  SVG_WIDTH,
  sortEdgesForDraw,
  stepForceSimulation,
  type TransformState,
  zoomAtPoint,
} from '../utils/forceGraphLayout.ts';
import { ForceGraphControls, LargeGraphNotice } from './ForceGraphControls.tsx';

export type { GraphCanvasEdge, GraphCanvasNode };

function clientToSvgPoint(svg: SVGSVGElement, clientX: number, clientY: number): { x: number; y: number } {
  const ctm = svg.getScreenCTM();
  if (ctm) {
    const inv = ctm.inverse();
    return {
      x: clientX * inv.a + clientY * inv.c + inv.e,
      y: clientX * inv.b + clientY * inv.d + inv.f,
    };
  }
  const rect = svg.getBoundingClientRect();
  const scale = Math.min(rect.width / SVG_WIDTH, rect.height / SVG_HEIGHT) || 1;
  const offsetX = (rect.width - SVG_WIDTH * scale) / 2;
  const offsetY = (rect.height - SVG_HEIGHT * scale) / 2;
  return {
    x: (clientX - rect.left - offsetX) / scale,
    y: (clientY - rect.top - offsetY) / scale,
  };
}

export function ForceGraphCanvas({
  nodes,
  edges,
  selectedNodeId,
  selectedEdgeId,
  searchQuery = '',
  onSelectNode,
  onSelectEdge,
  onSwitchToTable,
}: {
  nodes: GraphCanvasNode[];
  edges: GraphCanvasEdge[];
  selectedNodeId: string | null;
  selectedEdgeId: string | null;
  searchQuery?: string;
  onSelectNode: (id: string) => void;
  onSelectEdge: (id: string) => void;
  onSwitchToTable?: () => void;
}) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [simNodes, setSimNodes] = useState<SimNode[]>([]);
  const [transform, setTransform] = useState<TransformState>({ x: 0, y: 0, k: 1 });
  const transformRef = useRef<TransformState>(transform);
  transformRef.current = transform;
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [labelMode, setLabelMode] = useState<'auto' | 'all'>('auto');
  const [helpOpen, setHelpOpen] = useState(false);
  const [denseNoticeDismissed, setDenseNoticeDismissed] = useState(false);

  const dragRef = useRef<{
    kind: 'pan' | 'node';
    pointerId: number;
    nodeId?: string;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    moved: boolean;
  } | null>(null);

  const nodesRef = useRef<SimNode[]>([]);
  const nodeByIdRef = useRef<Map<string, SimNode>>(new Map());
  const edgesRef = useRef<GraphCanvasEdge[]>(edges);
  edgesRef.current = edges;
  const rafRef = useRef(0);

  const nodeGroupElsRef = useRef<Map<string, SVGGElement>>(new Map());
  const edgeHitElsRef = useRef<Map<string, SVGPathElement>>(new Map());
  const edgeLineElsRef = useRef<Map<string, SVGPathElement>>(new Map());
  const edgeLabelElsRef = useRef<Map<string, SVGTextElement>>(new Map());

  const slotMap = useMemo(() => buildEdgeSlotMap(edges), [edges]);
  const slotMapRef = useRef(slotMap);
  slotMapRef.current = slotMap;

  const applyPositionsToDom = useCallback(() => {
    const list = nodesRef.current;
    const byId = nodeByIdRef.current;
    for (let i = 0; i < list.length; i += 1) {
      const n = list[i]!;
      const g = nodeGroupElsRef.current.get(n.id);
      if (g) g.setAttribute('transform', `translate(${n.x}, ${n.y})`);
    }
    const currentEdges = edgesRef.current;
    const currentSlots = slotMapRef.current;
    for (let i = 0; i < currentEdges.length; i += 1) {
      const edge = currentEdges[i]!;
      const src = byId.get(edge.source);
      const tgt = byId.get(edge.target);
      if (!src || !tgt) continue;
      const geom = computeEdgeGeometry(edge, src, tgt, currentSlots.get(edge.id) ?? { index: 0, total: 1 });
      if (!geom) continue;
      const hitEl = edgeHitElsRef.current.get(edge.id);
      if (hitEl) hitEl.setAttribute('d', geom.pathD);
      const lineEl = edgeLineElsRef.current.get(edge.id);
      if (lineEl) lineEl.setAttribute('d', geom.pathD);
      const labelEl = edgeLabelElsRef.current.get(edge.id);
      if (labelEl) {
        labelEl.setAttribute('x', String(geom.labelX));
        labelEl.setAttribute('y', String(geom.labelY));
        labelEl.setAttribute('text-anchor', geom.textAnchor);
      }
    }
  }, []);

  const startSimulation = useCallback(
    (options?: { maxTicks?: number; initialAlpha?: number; pinnedNodeId?: string | null }) => {
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
      if (nodesRef.current.length === 0) return;

      const maxTicks = options?.maxTicks ?? 150;
      const initialAlpha = options?.initialAlpha ?? 1;
      const pinnedNodeId = options?.pinnedNodeId ?? null;
      let tick = 0;

      const step = () => {
        const list = nodesRef.current;
        const alpha = Math.max(0.06, initialAlpha * (1 - tick / maxTicks));
        const draggedNodeId = dragRef.current?.kind === 'node' ? dragRef.current.nodeId : null;
        stepForceSimulation(list, nodeByIdRef.current, edgesRef.current, alpha, {
          draggedNodeId,
          pinnedNodeId,
        });
        applyPositionsToDom();
        tick += 1;
        if (tick < maxTicks) {
          rafRef.current = requestAnimationFrame(step);
        } else {
          rafRef.current = 0;
          setSimNodes([...list]);
        }
      };

      rafRef.current = requestAnimationFrame(step);
    },
    [applyPositionsToDom],
  );

  useEffect(() => {
    setDenseNoticeDismissed(false);
    const initialized = initializeSimNodes(nodes, nodeByIdRef.current);
    nodesRef.current = initialized;
    nodeByIdRef.current = new Map(initialized.map((n) => [n.id, n]));
    setSimNodes(initialized);

    if (initialized.length > 0) {
      startSimulation({ maxTicks: 150, initialAlpha: 1 });
    }
    return () => {
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
    };
  }, [nodes, edges, startSimulation]);

  // Keep DOM synchronized with live simulation coordinates whenever React re-renders.
  useLayoutEffect(() => {
    applyPositionsToDom();
  });

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      const pt = clientToSvgPoint(svg, e.clientX, e.clientY);
      setTransform((prev) => zoomAtPoint(prev, pt.x, pt.y, factor));
    };
    svg.addEventListener('wheel', handleWheel, { passive: false });
    return () => svg.removeEventListener('wheel', handleWheel);
  }, []);

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const matchedNodeIds = useMemo(
    () =>
      normalizedQuery
        ? new Set(nodes.filter((n) => n.label.toLowerCase().includes(normalizedQuery)).map((n) => n.id))
        : null,
    [nodes, normalizedQuery],
  );
  const denseGraph = edges.length > 20 && transform.k < 1.35;
  const isLargeGraph = nodes.length >= LARGE_NODE_THRESHOLD || edges.length >= LARGE_EDGE_THRESHOLD;

  const posMap = useMemo(() => new Map(simNodes.map((n) => [n.id, n])), [simNodes]);
  const selectedNeighborIds = useMemo(() => {
    const focus = hoveredNodeId ?? selectedNodeId;
    if (!focus) return null;
    const set = new Set<string>([focus]);
    for (const e of edges) {
      if (e.source === focus) set.add(e.target);
      else if (e.target === focus) set.add(e.source);
    }
    return set;
  }, [edges, hoveredNodeId, selectedNodeId]);

  const visibleNodeLabelIds = useMemo(() => {
    if (labelMode === 'all') return null;
    const visible = new Set<string>();
    const placed: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    const priority = (n: SimNode) => {
      if (n.id === hoveredNodeId || n.id === selectedNodeId) return 3;
      if (matchedNodeIds?.has(n.id)) return 2;
      if (selectedNeighborIds?.has(n.id)) return 1;
      return 0;
    };
    const sorted = [...simNodes].sort((a, b) => priority(b) - priority(a) || b.radius - a.radius);
    const scale = Math.max(transform.k, 0.35);
    for (const n of sorted) {
      const text = n.label.length > 14 ? `${n.label.slice(0, 13)}…` : n.label;
      let width = 0;
      for (const ch of text) {
        width += ch.charCodeAt(0) > 127 ? 11.5 : 6.8;
      }
      const halfW = (width / 2 + 5) / scale;
      const topY = n.y + n.radius + 2 / scale;
      const box = {
        x1: n.x - halfW,
        x2: n.x + halfW,
        y1: topY,
        y2: topY + 15 / scale,
      };
      const mustShow = priority(n) >= 2;
      const collides =
        !mustShow && placed.some((b) => box.x1 < b.x2 && box.x2 > b.x1 && box.y1 < b.y2 && box.y2 > b.y1);
      if (!collides) {
        visible.add(n.id);
        placed.push(box);
      }
    }
    return visible;
  }, [hoveredNodeId, labelMode, matchedNodeIds, selectedNeighborIds, selectedNodeId, simNodes, transform.k]);

  const orderedEdges = useMemo(
    () => sortEdgesForDraw(edges, selectedEdgeId, hoveredEdgeId, selectedNodeId),
    [edges, selectedEdgeId, hoveredEdgeId, selectedNodeId],
  );

  return (
    <div className="relative h-full w-full overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
      {isLargeGraph && !denseNoticeDismissed && (
        <LargeGraphNotice
          nodeCount={nodes.length}
          edgeCount={edges.length}
          onSwitchToTable={onSwitchToTable}
          onDismiss={() => setDenseNoticeDismissed(true)}
        />
      )}

      {nodes.length === 0 && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-xs text-[var(--text-muted)]">
          当前筛选条件下暂无图谱节点与关系
        </div>
      )}

      <svg
        ref={svgRef}
        role="img"
        aria-label="关系拓扑画布"
        viewBox={`0 0 ${SVG_WIDTH} ${SVG_HEIGHT}`}
        className="h-full w-full cursor-grab select-none touch-none active:cursor-grabbing"
        onPointerDown={(e) => {
          const svg = svgRef.current;
          if (!svg || e.button !== 0 || e.target !== svg) return;
          const pt = clientToSvgPoint(svg, e.clientX, e.clientY);
          const t = transformRef.current;
          try {
            svg.setPointerCapture?.(e.pointerId);
          } catch {
            // Ignore synthetic pointer events without active pointerId
          }
          dragRef.current = {
            kind: 'pan',
            pointerId: e.pointerId,
            startX: pt.x,
            startY: pt.y,
            origX: t.x,
            origY: t.y,
            moved: false,
          };
        }}
        onPointerMove={(e) => {
          const svg = svgRef.current;
          const drag = dragRef.current;
          if (!svg || !drag || drag.pointerId !== e.pointerId) return;
          const pt = clientToSvgPoint(svg, e.clientX, e.clientY);
          if (drag.kind === 'pan') {
            setTransform((prev) => ({
              ...prev,
              x: drag.origX + (pt.x - drag.startX),
              y: drag.origY + (pt.y - drag.startY),
            }));
          } else if (drag.kind === 'node' && drag.nodeId) {
            const target = nodeByIdRef.current.get(drag.nodeId);
            if (!target) return;
            const t = transformRef.current;
            const worldX = (pt.x - t.x) / t.k;
            const worldY = (pt.y - t.y) / t.k;
            const dx = worldX - drag.startX;
            const dy = worldY - drag.startY;
            if (Math.hypot(dx, dy) > 2) drag.moved = true;
            target.x = drag.origX + dx;
            target.y = drag.origY + dy;
            target.vx = 0;
            target.vy = 0;
            applyPositionsToDom();
          }
        }}
        onPointerUp={(e) => {
          const drag = dragRef.current;
          if (!drag || drag.pointerId !== e.pointerId) return;
          const svg = svgRef.current;
          try {
            if (svg?.hasPointerCapture?.(e.pointerId)) svg.releasePointerCapture(e.pointerId);
          } catch {
            // Ignore release errors
          }
          dragRef.current = null;
          if (drag.kind === 'node') {
            setSimNodes([...nodesRef.current]);
            if (drag.moved && drag.nodeId) {
              startSimulation({ maxTicks: 55, initialAlpha: 0.32, pinnedNodeId: drag.nodeId });
            }
          }
        }}
        onPointerCancel={(e) => {
          const drag = dragRef.current;
          if (!drag || drag.pointerId !== e.pointerId) return;
          dragRef.current = null;
          if (drag.kind === 'node') setSimNodes([...nodesRef.current]);
        }}
        onLostPointerCapture={() => {
          const drag = dragRef.current;
          dragRef.current = null;
          if (drag?.kind === 'node') setSimNodes([...nodesRef.current]);
        }}
      >
        <defs>
          <marker
            id="arrow"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--text-muted)" />
          </marker>
          <marker
            id="arrow-active"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--accent-primary)" />
          </marker>
        </defs>
        <g transform={`translate(${transform.x} ${transform.y}) scale(${transform.k})`}>
          {orderedEdges.map((edge) => {
            const src = posMap.get(edge.source);
            const tgt = posMap.get(edge.target);
            if (!src || !tgt) return null;
            const slot = slotMap.get(edge.id) ?? { index: 0, total: 1 };
            const hovered = edge.id === hoveredEdgeId;
            const matchesSearch = matchedNodeIds
              ? matchedNodeIds.has(edge.source) || matchedNodeIds.has(edge.target)
              : false;
            const active =
              hovered ||
              edge.id === selectedEdgeId ||
              edge.source === selectedNodeId ||
              edge.target === selectedNodeId ||
              matchesSearch;
            const highlighted = hovered || edge.id === selectedEdgeId;
            const showEdgeLabel = Boolean(edge.label) && (labelMode === 'all' || !denseGraph || active);
            const dimmed = Boolean(matchedNodeIds && matchedNodeIds.size > 0 && !active);
            const geom = computeEdgeGeometry(edge, src, tgt, slot);
            if (!geom) return null;

            const displayLabel = edge.label.length > 16 ? `${edge.label.slice(0, 15)}…` : edge.label;

            return (
              <g
                key={edge.id}
                className="cursor-pointer"
                onMouseEnter={() => setHoveredEdgeId(edge.id)}
                onMouseLeave={() => setHoveredEdgeId((prev) => (prev === edge.id ? null : prev))}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectEdge(edge.id);
                }}
              >
                <path
                  ref={(el) => {
                    if (el) edgeHitElsRef.current.set(edge.id, el);
                    else edgeHitElsRef.current.delete(edge.id);
                  }}
                  d={geom.pathD}
                  fill="none"
                  stroke="transparent"
                  strokeWidth={14}
                />
                <path
                  ref={(el) => {
                    if (el) edgeLineElsRef.current.set(edge.id, el);
                    else edgeLineElsRef.current.delete(edge.id);
                  }}
                  d={geom.pathD}
                  fill="none"
                  stroke={active ? 'var(--accent-primary)' : (edge.color ?? 'var(--border-strong)')}
                  strokeWidth={
                    highlighted
                      ? Math.max(2.4, edge.weight)
                      : active
                        ? Math.max(1.8, edge.weight)
                        : Math.min(3.5, Math.max(1.1, edge.weight * 0.7))
                  }
                  strokeDasharray={edge.dashed ? '5 4' : undefined}
                  strokeOpacity={dimmed ? 0.14 : highlighted ? 1 : active ? 0.9 : 0.6}
                  markerEnd={edge.directed ? (active ? 'url(#arrow-active)' : 'url(#arrow)') : undefined}
                />
                {showEdgeLabel && (
                  <text
                    ref={(el) => {
                      if (el) edgeLabelElsRef.current.set(edge.id, el);
                      else edgeLabelElsRef.current.delete(edge.id);
                    }}
                    x={geom.labelX}
                    y={geom.labelY}
                    textAnchor={geom.textAnchor}
                    fontSize="10"
                    fontWeight={highlighted ? 600 : 500}
                    fill={active ? 'var(--text-primary)' : 'var(--text-muted)'}
                    style={{
                      paintOrder: 'stroke',
                      stroke: 'var(--bg-canvas)',
                      strokeWidth: 4,
                      strokeLinejoin: 'round',
                    }}
                  >
                    {displayLabel}
                  </text>
                )}
              </g>
            );
          })}

          {simNodes.map((node) => {
            const isSelected = node.id === selectedNodeId;
            const isHovered = node.id === hoveredNodeId;
            const isMatched = matchedNodeIds ? matchedNodeIds.has(node.id) : false;
            const isDimmed = Boolean(matchedNodeIds && matchedNodeIds.size > 0 && !isMatched && !isSelected);
            const showNodeLabel = !visibleNodeLabelIds || visibleNodeLabelIds.has(node.id) || isHovered;
            return (
              <g
                key={node.id}
                ref={(el) => {
                  if (el) nodeGroupElsRef.current.set(node.id, el);
                  else nodeGroupElsRef.current.delete(node.id);
                }}
                transform={`translate(${node.x}, ${node.y})`}
                opacity={isDimmed ? 0.25 : 1}
                className="cursor-pointer"
                onMouseEnter={() => setHoveredNodeId(node.id)}
                onMouseLeave={() => setHoveredNodeId((prev) => (prev === node.id ? null : prev))}
                onPointerDown={(e) => {
                  if (e.button !== 0) return;
                  e.stopPropagation();
                  const live = nodeByIdRef.current.get(node.id) ?? node;
                  const svg = svgRef.current;
                  const pt = svg ? clientToSvgPoint(svg, e.clientX, e.clientY) : { x: e.clientX, y: e.clientY };
                  const t = transformRef.current;
                  try {
                    svg?.setPointerCapture?.(e.pointerId);
                  } catch {
                    // Ignore synthetic pointer events without active pointerId
                  }
                  dragRef.current = {
                    kind: 'node',
                    pointerId: e.pointerId,
                    nodeId: node.id,
                    startX: (pt.x - t.x) / t.k,
                    startY: (pt.y - t.y) / t.k,
                    origX: live.x,
                    origY: live.y,
                    moved: false,
                  };
                  onSelectNode(node.id);
                }}
              >
                <circle
                  r={node.radius}
                  fill={node.color}
                  fillOpacity={isMatched ? 0.35 : 0.22}
                  stroke={isSelected || isMatched ? 'var(--text-primary)' : node.color}
                  strokeWidth={isSelected || isMatched ? 2.5 : 1.6}
                />
                <circle r={4} fill={node.color} />
                {showNodeLabel && (
                  <text
                    y={node.radius + 13}
                    textAnchor="middle"
                    fontSize="11"
                    fontWeight={isSelected || isMatched || isHovered ? 600 : 500}
                    fill="var(--text-primary)"
                    style={{
                      paintOrder: 'stroke',
                      stroke: 'var(--bg-canvas)',
                      strokeWidth: 3.5,
                      strokeLinejoin: 'round',
                    }}
                  >
                    {node.label.length > 14 ? `${node.label.slice(0, 13)}…` : node.label}
                  </text>
                )}
              </g>
            );
          })}
        </g>
      </svg>

      <ForceGraphControls
        helpOpen={helpOpen}
        labelMode={labelMode}
        scale={transform.k}
        onToggleHelp={() => setHelpOpen((v) => !v)}
        onToggleLabelMode={() => setLabelMode((m) => (m === 'auto' ? 'all' : 'auto'))}
        onZoomOut={() => setTransform((p) => zoomAtPoint(p, SVG_WIDTH / 2, SVG_HEIGHT / 2, 0.82))}
        onZoomIn={() => setTransform((p) => zoomAtPoint(p, SVG_WIDTH / 2, SVG_HEIGHT / 2, 1.22))}
        onResetView={() => setTransform({ x: 0, y: 0, k: 1 })}
      />
    </div>
  );
}
