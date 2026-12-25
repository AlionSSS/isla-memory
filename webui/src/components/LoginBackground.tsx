type NodeTone = 'primary' | 'signal' | 'episodic' | 'tentative';

interface GraphNode {
  id: string;
  x: number;
  y: number;
  r: number;
  tone: NodeTone;
  hub?: boolean;
  delay?: number;
  duration?: number;
}

interface GraphEdge {
  from: string;
  to: string;
  dashed?: boolean;
  soft?: boolean;
}

interface PulseEdge {
  id: string;
  d: string;
  tone: NodeTone;
  duration: number;
  delay: number;
}

const ARC_PATHS = {
  top: 'M422 142 Q720 34 1038 146',
  bot: 'M408 726 Q720 864 1004 748',
} as const;

// 环绕中心卡片区域（x: 470~970, y: 200~700 保持通透留白）的确定性记忆图谱拓扑
const GRAPH_NODES: GraphNode[] = [
  // 左侧主星群
  { id: 'l1', x: 108, y: 150, r: 4.5, tone: 'primary', hub: true, delay: 0, duration: 7.5 },
  { id: 'l2', x: 242, y: 108, r: 3, tone: 'signal' },
  { id: 'l3', x: 326, y: 214, r: 5, tone: 'primary', hub: true, delay: -1.8, duration: 8.5 },
  { id: 'l4', x: 176, y: 286, r: 3.5, tone: 'tentative' },
  { id: 'l5', x: 78, y: 392, r: 3, tone: 'signal' },
  { id: 'l6', x: 212, y: 454, r: 5.5, tone: 'primary', hub: true, delay: -0.9, duration: 9 },
  { id: 'l7', x: 368, y: 406, r: 3.2, tone: 'episodic' },
  { id: 'l8', x: 118, y: 584, r: 4, tone: 'tentative', hub: true, delay: -3.1, duration: 8 },
  { id: 'l9', x: 294, y: 632, r: 3.5, tone: 'signal' },
  { id: 'l10', x: 408, y: 726, r: 4.5, tone: 'primary', hub: true, delay: -2.4, duration: 7.8 },
  { id: 'l11', x: 224, y: 768, r: 2.8, tone: 'episodic' },
  { id: 'l12', x: 422, y: 142, r: 2.8, tone: 'tentative' },
  { id: 'l13', x: 86, y: 742, r: 2.6, tone: 'primary' },
  { id: 'l14', x: 318, y: 326, r: 2.4, tone: 'primary' },

  // 右侧主星群
  { id: 'r1', x: 1038, y: 146, r: 3, tone: 'signal' },
  { id: 'r2', x: 1178, y: 116, r: 4.8, tone: 'primary', hub: true, delay: -1.2, duration: 8.2 },
  { id: 'r3', x: 1338, y: 184, r: 3.4, tone: 'tentative' },
  { id: 'r4', x: 1094, y: 274, r: 5.2, tone: 'primary', hub: true, delay: -2.7, duration: 9.2 },
  { id: 'r5', x: 1252, y: 312, r: 3.2, tone: 'episodic' },
  { id: 'r6', x: 1372, y: 416, r: 4, tone: 'signal', hub: true, delay: -0.4, duration: 7.6 },
  { id: 'r7', x: 1204, y: 486, r: 5.4, tone: 'primary', hub: true, delay: -3.4, duration: 8.8 },
  { id: 'r8', x: 1054, y: 518, r: 3, tone: 'tentative' },
  { id: 'r9', x: 1324, y: 618, r: 3.5, tone: 'primary' },
  { id: 'r10', x: 1142, y: 668, r: 4.2, tone: 'signal', hub: true, delay: -1.6, duration: 8.1 },
  { id: 'r11', x: 1004, y: 748, r: 3.4, tone: 'episodic' },
  { id: 'r12', x: 1258, y: 774, r: 2.8, tone: 'tentative' },
  { id: 'r13', x: 1384, y: 742, r: 2.5, tone: 'primary' },
  { id: 'r14', x: 1148, y: 388, r: 2.4, tone: 'primary' },

  // 顶部与底部远距桥接微点
  { id: 't1', x: 604, y: 82, r: 2.8, tone: 'primary' },
  { id: 't2', x: 834, y: 74, r: 3.2, tone: 'tentative' },
  { id: 'b1', x: 584, y: 826, r: 3, tone: 'signal' },
  { id: 'b2', x: 856, y: 818, r: 2.8, tone: 'primary' },
];

const NODE_MAP = new Map<string, GraphNode>(GRAPH_NODES.map((n) => [n.id, n]));

const GRAPH_EDGES: GraphEdge[] = [
  // 左星群连线
  { from: 'l1', to: 'l2' },
  { from: 'l1', to: 'l4' },
  { from: 'l1', to: 'l5', soft: true },
  { from: 'l2', to: 'l3' },
  { from: 'l2', to: 'l12', dashed: true },
  { from: 'l3', to: 'l4' },
  { from: 'l3', to: 'l12' },
  { from: 'l3', to: 'l14', soft: true },
  { from: 'l4', to: 'l5' },
  { from: 'l4', to: 'l6' },
  { from: 'l4', to: 'l14', soft: true },
  { from: 'l5', to: 'l6' },
  { from: 'l5', to: 'l8', soft: true },
  { from: 'l6', to: 'l7' },
  { from: 'l6', to: 'l8' },
  { from: 'l6', to: 'l9' },
  { from: 'l7', to: 'l14', dashed: true },
  { from: 'l7', to: 'l9', soft: true },
  { from: 'l8', to: 'l9' },
  { from: 'l8', to: 'l13', soft: true },
  { from: 'l9', to: 'l10' },
  { from: 'l9', to: 'l11' },
  { from: 'l10', to: 'l11', soft: true },
  { from: 'l11', to: 'l13', dashed: true },

  // 右星群连线
  { from: 'r1', to: 'r2' },
  { from: 'r1', to: 'r4' },
  { from: 'r2', to: 'r3' },
  { from: 'r2', to: 'r4' },
  { from: 'r2', to: 'r5', soft: true },
  { from: 'r3', to: 'r5' },
  { from: 'r3', to: 'r6', soft: true },
  { from: 'r4', to: 'r5' },
  { from: 'r4', to: 'r14', soft: true },
  { from: 'r5', to: 'r6' },
  { from: 'r5', to: 'r7' },
  { from: 'r6', to: 'r7' },
  { from: 'r6', to: 'r9', soft: true },
  { from: 'r7', to: 'r8' },
  { from: 'r7', to: 'r9' },
  { from: 'r7', to: 'r10' },
  { from: 'r7', to: 'r14', soft: true },
  { from: 'r8', to: 'r10', soft: true },
  { from: 'r8', to: 'r14', dashed: true },
  { from: 'r9', to: 'r10' },
  { from: 'r9', to: 'r13', soft: true },
  { from: 'r10', to: 'r11' },
  { from: 'r10', to: 'r12' },
  { from: 'r11', to: 'r12', soft: true },
  { from: 'r12', to: 'r13', dashed: true },

  // 顶部与底部远距弧形桥接（绕开中心卡片区域）
  { from: 'l12', to: 't1', dashed: true, soft: true },
  { from: 't1', to: 't2', dashed: true, soft: true },
  { from: 't2', to: 'r1', dashed: true, soft: true },
  { from: 'l10', to: 'b1', dashed: true, soft: true },
  { from: 'b1', to: 'b2', dashed: true, soft: true },
  { from: 'b2', to: 'r11', dashed: true, soft: true },
];

function buildNodePath(nodeIds: string[]): string {
  return nodeIds
    .map((id, idx) => {
      const node = NODE_MAP.get(id);
      if (!node) throw new Error(`Unknown graph node: ${id}`);
      return `${idx === 0 ? 'M' : 'L'}${node.x} ${node.y}`;
    })
    .join(' ');
}

const PULSE_EDGES: PulseEdge[] = [
  { id: 'p-l1', d: buildNodePath(['l1', 'l2', 'l3']), tone: 'signal', duration: 9, delay: -0.4 },
  { id: 'p-l2', d: buildNodePath(['l4', 'l6', 'l9', 'l10']), tone: 'primary', duration: 11, delay: -2.2 },
  { id: 'p-l3', d: buildNodePath(['l5', 'l6', 'l7']), tone: 'episodic', duration: 10.5, delay: -5.1 },
  { id: 'p-r1', d: buildNodePath(['r1', 'r2', 'r5']), tone: 'tentative', duration: 9.8, delay: -1.5 },
  { id: 'p-r2', d: buildNodePath(['r4', 'r14', 'r7', 'r10', 'r11']), tone: 'primary', duration: 11.6, delay: -3.6 },
  { id: 'p-r3', d: buildNodePath(['r6', 'r7', 'r9']), tone: 'signal', duration: 9.4, delay: -6.2 },
  { id: 'p-top', d: ARC_PATHS.top, tone: 'primary', duration: 14, delay: -0.8 },
  { id: 'p-bot', d: ARC_PATHS.bot, tone: 'signal', duration: 15, delay: -4.3 },
];

const TONE_COLOR: Record<NodeTone, string> = {
  primary: 'var(--accent-primary)',
  signal: 'var(--accent-signal)',
  episodic: 'var(--accent-episodic)',
  tentative: 'var(--accent-tentative)',
};

export function LoginBackground() {
  return (
    <div className="pointer-events-none fixed inset-0 overflow-hidden select-none" aria-hidden="true">
      {/* 柔光弥散光晕层 */}
      <div className="login-ambient-blob login-ambient-blob--1" />
      <div className="login-ambient-blob login-ambient-blob--2" />
      <div className="login-ambient-blob login-ambient-blob--3" />

      {/* 细腻点阵网格层 */}
      <div className="login-dot-grid" />

      {/* 环绕式记忆图谱拓扑层 */}
      <div className="login-graph-layer">
        <svg viewBox="0 0 1440 900" preserveAspectRatio="xMidYMid slice" className="h-full w-full" aria-hidden="true">
          {/* 远距轻柔弧线 */}
          <path d={ARC_PATHS.top} fill="none" className="login-graph-arc" />
          <path d={ARC_PATHS.bot} fill="none" className="login-graph-arc" />

          {/* 主干与关联连线 */}
          <g>
            {GRAPH_EDGES.map((edge) => {
              const a = NODE_MAP.get(edge.from);
              const b = NODE_MAP.get(edge.to);
              if (!a || !b) return null;
              return (
                <line
                  key={`${edge.from}-${edge.to}`}
                  x1={a.x}
                  y1={a.y}
                  x2={b.x}
                  y2={b.y}
                  className={edge.soft ? 'login-graph-edge login-graph-edge--soft' : 'login-graph-edge'}
                  strokeDasharray={edge.dashed ? '4 7' : undefined}
                />
              );
            })}
          </g>

          {/* 沿记忆连线缓慢游走的微光脉冲 */}
          <g fill="none" strokeLinecap="round">
            {PULSE_EDGES.map((pulse) => (
              <path
                key={pulse.id}
                d={pulse.d}
                pathLength={100}
                stroke={TONE_COLOR[pulse.tone]}
                className="login-graph-pulse"
                style={{
                  animationDuration: `${pulse.duration}s`,
                  animationDelay: `${pulse.delay}s`,
                }}
              />
            ))}
          </g>

          {/* 记忆节点 */}
          <g>
            {GRAPH_NODES.map((node) => {
              const color = TONE_COLOR[node.tone];
              return (
                <g key={node.id}>
                  {node.hub && (
                    <>
                      <circle
                        cx={node.x}
                        cy={node.y}
                        r={node.r * 3.1}
                        fill={color}
                        className="login-node-halo"
                        style={{
                          animationDuration: `${node.duration ?? 8}s`,
                          animationDelay: `${node.delay ?? 0}s`,
                        }}
                      />
                      <circle
                        cx={node.x}
                        cy={node.y}
                        r={node.r * 1.85}
                        fill="none"
                        stroke={color}
                        className="login-node-ring"
                      />
                    </>
                  )}
                  <circle cx={node.x} cy={node.y} r={node.r} fill={color} className="login-node-core" />
                </g>
              );
            })}
          </g>
        </svg>
      </div>

      {/* 极微弱中心提亮，承托毛玻璃卡片 */}
      <div className="login-center-vignette" />
    </div>
  );
}
