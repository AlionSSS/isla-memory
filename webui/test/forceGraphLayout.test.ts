import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildEdgeSlotMap,
  computeEdgeGeometry,
  type GraphCanvasEdge,
  type GraphCanvasNode,
  initializeSimNodes,
  MAX_SCALE,
  MIN_SCALE,
  sortEdgesForDraw,
  stepForceSimulation,
  zoomAtPoint,
} from '../src/utils/forceGraphLayout.ts';

const nodeA: GraphCanvasNode = { id: 'a', label: 'A', group: 'user', radius: 14, color: '#fff' };
const nodeB: GraphCanvasNode = { id: 'b', label: 'B', group: 'user', radius: 14, color: '#fff' };

test('zoomAtPoint keeps anchor point fixed and clamps scale bounds', () => {
  const start = { x: 20, y: -10, k: 1 };
  const zoomed = zoomAtPoint(start, 200, 150, 2);
  assert.equal(zoomed.k, 2);
  const worldBeforeX = (200 - start.x) / start.k;
  const worldAfterX = (200 - zoomed.x) / zoomed.k;
  assert.ok(Math.abs(worldBeforeX - worldAfterX) < 1e-6);

  assert.equal(zoomAtPoint(start, 0, 0, 100).k, MAX_SCALE);
  assert.equal(zoomAtPoint(start, 0, 0, 0.001).k, MIN_SCALE);
});

test('buildEdgeSlotMap groups bidirectional and parallel edges consistently', () => {
  const edges: GraphCanvasEdge[] = [
    { id: 'e1', source: 'a', target: 'b', label: 'knows', weight: 1 },
    { id: 'e2', source: 'b', target: 'a', label: 'follows', weight: 1 },
    { id: 'e3', source: 'a', target: 'a', label: 'self', weight: 1 },
  ];
  const slots = buildEdgeSlotMap(edges);
  assert.deepEqual(slots.get('e1'), { index: 0, total: 2 });
  assert.deepEqual(slots.get('e2'), { index: 1, total: 2 });
  assert.deepEqual(slots.get('e3'), { index: 0, total: 1 });
});

test('computeEdgeGeometry produces straight line, curve, and self-loop paths', () => {
  const simA = { ...nodeA, x: 100, y: 100, vx: 0, vy: 0 };
  const simB = { ...nodeB, x: 300, y: 100, vx: 0, vy: 0 };

  const straight = computeEdgeGeometry({ id: 'e1', source: 'a', target: 'b', label: '', weight: 1 }, simA, simB, {
    index: 0,
    total: 1,
  });
  assert.ok(straight?.pathD.includes(' L '));

  const curved = computeEdgeGeometry({ id: 'e2', source: 'b', target: 'a', label: '', weight: 1 }, simB, simA, {
    index: 1,
    total: 2,
  });
  assert.ok(curved?.pathD.includes(' Q '));

  const selfLoop = computeEdgeGeometry(
    { id: 'e3', source: 'a', target: 'a', label: '', weight: 1, directed: true },
    simA,
    simA,
    { index: 0, total: 1 },
  );
  assert.ok(selfLoop?.pathD.includes(' C '));
});

test('initializeSimNodes reuses previous coordinates and stepForceSimulation respects pinned nodes', () => {
  const prev = new Map([['a', { ...nodeA, x: 42, y: 84, vx: 5, vy: -5 }]]);
  const initialized = initializeSimNodes([nodeA, nodeB], prev);
  assert.equal(initialized[0]!.x, 42);
  assert.equal(initialized[0]!.y, 84);
  assert.equal(initialized[0]!.vx, 0);

  const byId = new Map(initialized.map((n) => [n.id, n]));
  const edges: GraphCanvasEdge[] = [{ id: 'e1', source: 'a', target: 'b', label: '', weight: 1 }];
  stepForceSimulation(initialized, byId, edges, 1, { pinnedNodeId: 'a' });
  assert.equal(initialized[0]!.x, 42);
  assert.equal(initialized[0]!.y, 84);
  assert.equal(initialized[0]!.vx, 0);
  assert.ok(Number.isFinite(initialized[1]!.x) && Number.isFinite(initialized[1]!.y));
});

test('sortEdgesForDraw places selected and hovered edges last', () => {
  const edges: GraphCanvasEdge[] = [
    { id: 'sel', source: 'a', target: 'b', label: '', weight: 1 },
    { id: 'plain', source: 'c', target: 'd', label: '', weight: 1 },
    { id: 'hov', source: 'c', target: 'd', label: '', weight: 1 },
    { id: 'adj', source: 'a', target: 'c', label: '', weight: 1 },
  ];
  const sorted = sortEdgesForDraw(edges, 'sel', 'hov', 'a').map((e) => e.id);
  assert.deepEqual(sorted, ['plain', 'adj', 'hov', 'sel']);
});
