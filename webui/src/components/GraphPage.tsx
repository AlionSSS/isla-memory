import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import { Network, Activity, Table2, Focus, RotateCcw, Search } from 'lucide-react';
import { apiFetch, botApiPath, getErrorMessage } from '../api.ts';
import { useApiQuery } from '../hooks/useApiQuery.ts';
import type { ChatSummary, GroupTopologyResponse, SemanticGraphResponse } from '../types.ts';
import type { UrlGraphState } from '../utils/urlState.ts';
import { Badge } from './Badge.tsx';
import type { GraphCanvasEdge, GraphCanvasNode } from './ForceGraphCanvas.tsx';
import { useToast } from './Toast.tsx';
import { formatNumber, statusLabel, statusTone } from '../utils/format.ts';
import { Button, EmptyState, SegmentedControl } from './ui/index.ts';

const ForceGraphCanvas = lazy(() =>
  import('./ForceGraphCanvas.tsx').then((m) => ({ default: m.ForceGraphCanvas })),
);

const NODE_COLORS: Record<string, string> = {
  User: 'var(--accent-signal)',
  Group: 'var(--accent-episodic)',
  Entity: 'var(--accent-tentative)',
  Role: 'var(--accent-success)',
};

const NODE_TYPE_LABELS: Record<string, string> = {
  User: '用户',
  Group: '群聊',
  Entity: '实体',
  Role: '角色',
};

const COMMUNITY_PALETTE = [
  'var(--accent-primary)',
  'var(--accent-episodic)',
  'var(--accent-success)',
  'var(--accent-tentative)',
  'var(--accent-danger)',
  'var(--accent-signal)',
];

function toChatKey(chat: ChatSummary): string {
  return `${chat.scope}:${chat.chatId}`;
}

function parseChatKey(key: string): { scope: 'private' | 'group'; chatId: string } | null {
  if (key.startsWith('private:')) return { scope: 'private', chatId: key.slice('private:'.length) };
  if (key.startsWith('group:')) return { scope: 'group', chatId: key.slice('group:'.length) };
  return null;
}

export function GraphPage({
  bot,
  chats,
  chatsLoaded,
  urlParams,
  onUrlParamsChange,
  onOpenEvidence,
}: {
  bot: { botId: string };
  chats: ChatSummary[];
  chatsLoaded: boolean;
  urlParams: UrlGraphState;
  onUrlParamsChange: (patch: Partial<UrlGraphState>, options?: { replace?: boolean }) => void;
  onOpenEvidence: (id: string) => void;
}) {
  const toast = useToast();
  const botKey = bot.botId;

  const {
    layer,
    view: viewMode,
    chat: chatKey,
    status: statusFilter,
    center: centerNodeId,
    hops,
    gid: interactionGroupId,
  } = urlParams;
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [nodeSearch, setNodeSearch] = useState('');

  const groupChats = useMemo(() => chats.filter((c) => c.scope === 'group'), [chats]);

  const prevBotKeyRef = useRef(botKey);
  useEffect(() => {
    if (prevBotKeyRef.current !== botKey) {
      prevBotKeyRef.current = botKey;
      setSelectedNodeId(null);
      setSelectedEdgeId(null);
      setNodeSearch('');
    }
  }, [botKey]);

  useEffect(() => {
    if (!chatsLoaded) return;
    if (chats.length === 0) {
      if (chatKey !== '' || centerNodeId !== null) {
        onUrlParamsChange({ chat: '', center: null }, { replace: true });
        setSelectedNodeId(null);
        setSelectedEdgeId(null);
      }
      return;
    }
    if (!chats.some((c) => toChatKey(c) === chatKey)) {
      onUrlParamsChange({ chat: toChatKey(chats[0]!), center: null }, { replace: true });
      setSelectedNodeId(null);
      setSelectedEdgeId(null);
    }
  }, [chatsLoaded, chats, chatKey, centerNodeId, layer, onUrlParamsChange]);

  useEffect(() => {
    if (!chatsLoaded) return;
    if (groupChats.length === 0) {
      if (interactionGroupId !== '') {
        onUrlParamsChange({ gid: '' }, { replace: true });
        setSelectedNodeId(null);
        setSelectedEdgeId(null);
      }
      return;
    }
    if (!groupChats.some((g) => g.chatId === interactionGroupId)) {
      onUrlParamsChange({ gid: groupChats[0]!.chatId }, { replace: true });
      setSelectedNodeId(null);
      setSelectedEdgeId(null);
    }
  }, [chatsLoaded, groupChats, interactionGroupId, layer, onUrlParamsChange]);

  const parsedChat = useMemo(() => parseChatKey(chatKey), [chatKey]);

  const semanticKey =
    layer === 'semantic' && parsedChat
      ? JSON.stringify([botKey, 'semantic', chatKey, statusFilter, centerNodeId, hops])
      : null;

  const semanticQuery = useApiQuery<SemanticGraphResponse>(
    semanticKey,
    (signal) => {
      const qs = new URLSearchParams();
      if (parsedChat) {
        qs.set('scopeType', parsedChat.scope === 'private' ? 'dm' : 'group');
        qs.set('chatId', parsedChat.chatId);
      }
      if (statusFilter) qs.set('status', statusFilter);
      if (centerNodeId) {
        qs.set('centerNodeId', centerNodeId);
        qs.set('hops', String(hops));
      }
      return apiFetch<SemanticGraphResponse>(botApiPath(bot, `/graphs/semantic?${qs.toString()}`), { signal });
    },
    {
      keepPreviousData: false,
      onError: (err) => {
        toast.error(`加载语义图谱失败: ${getErrorMessage(err)}`);
      },
    },
  );

  const interactionKey =
    layer === 'interaction' && interactionGroupId
      ? JSON.stringify([botKey, 'interaction', interactionGroupId])
      : null;

  const topologyQuery = useApiQuery<GroupTopologyResponse>(
    interactionKey,
    (signal) =>
      apiFetch<GroupTopologyResponse>(
        botApiPath(bot, `/graphs/interactions/${encodeURIComponent(interactionGroupId)}`),
        { signal },
      ),
    {
      keepPreviousData: false,
      onError: (err) => {
        toast.error(`加载互动拓扑失败: ${getErrorMessage(err)}`);
      },
    },
  );

  const semanticGraph = semanticQuery.data ?? null;
  const topology = topologyQuery.data ?? null;
  const activeQuery = layer === 'semantic' ? semanticQuery : topologyQuery;

  const { canvasNodes, canvasEdges } = useMemo<{ canvasNodes: GraphCanvasNode[]; canvasEdges: GraphCanvasEdge[] }>(() => {
    if (layer === 'semantic' && semanticGraph) {
      return {
        canvasNodes: semanticGraph.nodes.map((n) => ({
          id: n.id,
          label: n.name,
          group: n.nodeType,
          radius: Math.min(26, 12 + n.degree * 2),
          color: NODE_COLORS[n.nodeType] ?? 'var(--text-muted)',
        })),
        canvasEdges: semanticGraph.edges.map((e) => ({
          id: e.id,
          source: e.sourceNodeId,
          target: e.targetNodeId,
          label: e.label || e.relationType,
          weight: e.evidenceCount,
          dashed: e.status === 'tentative',
          directed: true,
        })),
      };
    }
    if (layer === 'interaction' && topology) {
      const communityIndex = new Map(topology.communities.map((c, idx) => [c.id, idx]));
      return {
        canvasNodes: topology.members.map((m) => ({
          id: m.userId,
          label: m.displayName || m.userId,
          group: m.communityId,
          radius: Math.min(28, 12 + m.pageRank * 110),
          color: COMMUNITY_PALETTE[(communityIndex.get(m.communityId) ?? 0) % COMMUNITY_PALETTE.length]!,
        })),
        canvasEdges: topology.edges.map((e, idx) => ({
          id: `${e.sourceUserId}->${e.targetUserId}:${idx}`,
          source: e.sourceUserId,
          target: e.targetUserId,
          label: formatNumber(e.weight, 1, '0.0'),
          weight: Math.min(4, 1 + Math.log1p(e.weight)),
          directed: false,
        })),
      };
    }
    return { canvasNodes: [], canvasEdges: [] };
  }, [layer, semanticGraph, topology]);

  const canvasNodeMap = useMemo(
    () => new Map(canvasNodes.map((n) => [n.id, n])),
    [canvasNodes],
  );

  const selectedSemanticEdge =
    layer === 'semantic' ? semanticGraph?.edges.find((e) => e.id === selectedEdgeId) ?? null : null;

  return (
    <div className="flex min-h-[540px] flex-1 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl<'semantic' | 'interaction'>
            ariaLabel="图谱图层切换"
            value={layer}
            onChange={(nextLayer) => {
              onUrlParamsChange({ layer: nextLayer });
              setSelectedEdgeId(null);
            }}
            options={[
              {
                value: 'semantic',
                label: '语义图谱',
                icon: <Network className="h-3.5 w-3.5" />,
                title: '由模型提炼的实体与语义关系图谱',
                tone: 'primary',
              },
              {
                value: 'interaction',
                label: '群内互动信号',
                icon: <Activity className="h-3.5 w-3.5" />,
                title: '零模型成本协议统计的群内互动信号拓扑',
                tone: 'episodic',
              },
            ]}
          />

          {layer === 'semantic' ? (
            <>
              <select
                aria-label="选择图谱所属会话"
                value={chatKey}
                disabled={chats.length === 0}
                onChange={(e) => {
                  onUrlParamsChange({ chat: e.target.value, center: null });
                  setSelectedNodeId(null);
                  setSelectedEdgeId(null);
                }}
                className="hairline-input px-2.5 py-1.5 text-xs"
              >
                {chatKey && !chats.some((c) => toChatKey(c) === chatKey) && (
                  <option value={chatKey}>{chatKey}</option>
                )}
                {chats.length === 0 ? (
                  <option value="">暂无可用会话</option>
                ) : (
                  chats.map((c) => (
                    <option key={`${c.scope}:${c.chatId}`} value={toChatKey(c)}>
                      {c.scope === 'group' ? '[群] ' : '[私] '}
                      {c.title ? `${c.title} (${c.chatId})` : c.chatId}
                    </option>
                  ))
                )}
              </select>
              <select
                aria-label="筛选图谱边状态"
                value={statusFilter}
                onChange={(e) => onUrlParamsChange({ status: e.target.value })}
                className="hairline-input px-2.5 py-1.5 text-xs"
              >
                <option value="confirmed">仅已生效边</option>
                <option value="">已生效 + 观察期</option>
                <option value="tentative">仅观察期</option>
              </select>
              {selectedNodeId && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => onUrlParamsChange({ center: selectedNodeId })}
                  className="text-[var(--accent-primary)]"
                >
                  <Focus className="h-3.5 w-3.5" /> 聚焦 {hops} 跳邻域
                </Button>
              )}
              {centerNodeId && (
                <div className="flex items-center gap-1">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => onUrlParamsChange({ hops: hops === 1 ? 2 : 1 })}
                  >
                    切换 {hops === 1 ? '2跳' : '1跳'}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => onUrlParamsChange({ center: null })}
                    className="text-[var(--text-muted)]"
                  >
                    <RotateCcw className="h-3 w-3" /> 重置
                  </Button>
                </div>
              )}
            </>
          ) : (
            <select
              aria-label="选择群聊查看互动拓扑"
              value={interactionGroupId}
              disabled={groupChats.length === 0}
              onChange={(e) => onUrlParamsChange({ gid: e.target.value })}
              className="hairline-input px-2.5 py-1.5 text-xs"
            >
              {interactionGroupId && !groupChats.some((g) => g.chatId === interactionGroupId) && (
                <option value={interactionGroupId}>{interactionGroupId}</option>
              )}
              {groupChats.length === 0 ? (
                <option value="">暂无群聊会话</option>
              ) : (
                groupChats.map((g) => (
                  <option key={g.chatId} value={g.chatId}>
                    {g.title ? `${g.title} (${g.chatId})` : g.chatId}
                  </option>
                ))
              )}
            </select>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex items-center">
            <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
            <input
              aria-label="在图谱中定位节点"
              value={nodeSearch}
              onChange={(e) => setNodeSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && nodeSearch.trim()) {
                  const q = nodeSearch.trim().toLowerCase();
                  const hit = canvasNodes.find((n) => n.label.toLowerCase().includes(q));
                  if (hit) {
                    setSelectedNodeId(hit.id);
                    setSelectedEdgeId(null);
                  }
                } else if (e.key === 'Escape' && nodeSearch) {
                  setNodeSearch('');
                }
              }}
              placeholder="定位节点..."
              className="hairline-input w-36 py-1.5 pl-7 pr-2.5 text-xs"
            />
          </div>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => onUrlParamsChange({ view: viewMode === 'canvas' ? 'table' : 'canvas' }, { replace: true })}
          >
            <Table2 className="h-3.5 w-3.5" /> {viewMode === 'canvas' ? '切换邻接表' : '切换力导向画布'}
          </Button>
        </div>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 lg:grid-cols-4">
        <div className="min-h-[420px] lg:col-span-3">
          {activeQuery.isInitialLoading ? (
            <EmptyState text="正在加载图谱数据..." className="h-full" />
          ) : activeQuery.error && !activeQuery.data ? (
            <EmptyState
              className="h-full"
              tone="danger"
              title={`图谱加载失败：${activeQuery.error}`}
              action={
                <Button variant="secondary" size="sm" onClick={() => void activeQuery.reload()}>
                  重试加载
                </Button>
              }
            />
          ) : viewMode === 'canvas' ? (
            <Suspense fallback={<EmptyState text="正在加载力导向画布..." className="h-full" />}>
              <ForceGraphCanvas
                nodes={canvasNodes}
                edges={canvasEdges}
                selectedNodeId={selectedNodeId}
                selectedEdgeId={selectedEdgeId}
                searchQuery={nodeSearch}
                onSelectNode={(id) => {
                  setSelectedNodeId(id);
                  setSelectedEdgeId(null);
                }}
                onSelectEdge={(id) => setSelectedEdgeId(id)}
                onSwitchToTable={() => onUrlParamsChange({ view: 'table' }, { replace: true })}
              />
            </Suspense>
          ) : (
            <div className="panel-card h-full overflow-auto p-4 text-xs">
              <table className="w-full text-left">
                <thead className="border-b border-[var(--border-subtle)] text-[var(--text-muted)]">
                  <tr>
                    <th className="py-2">源节点</th>
                    <th className="py-2">关系 / 信号</th>
                    <th className="py-2">目标节点</th>
                    <th className="py-2">权重 / 证据</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {canvasEdges.map((edge) => {
                    const src = canvasNodeMap.get(edge.source)?.label ?? edge.source;
                    const tgt = canvasNodeMap.get(edge.target)?.label ?? edge.target;
                    const selected = edge.id === selectedEdgeId;
                    return (
                      <tr
                        key={edge.id}
                        onClick={() => setSelectedEdgeId(edge.id)}
                        className={`cursor-pointer transition-colors ${
                          selected ? 'bg-[var(--accent-primary-soft)]' : 'hover:bg-[var(--bg-elevated)]'
                        }`}
                      >
                        <td className="py-2 font-medium">{src}</td>
                        <td className="py-2 text-[var(--accent-primary)]">{edge.label}</td>
                        <td className="py-2 font-medium">{tgt}</td>
                        <td className="py-2 font-mono-num">
                          {Number.isInteger(edge.weight) ? edge.weight : formatNumber(edge.weight, 2)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <aside className="panel-card flex flex-col gap-3 overflow-y-auto p-4 text-xs">
          {layer === 'semantic' ? (
            <>
              <div className="font-semibold">语义图谱图例与检查器</div>
              <div className="flex flex-wrap gap-1.5">
                {Object.entries(NODE_COLORS).map(([kind, color]) => (
                  <span key={kind} className="inline-flex items-center gap-1 rounded bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px]">
                    <span className="h-2 w-2 rounded-full" style={{ backgroundColor: color }} />
                    {NODE_TYPE_LABELS[kind] ?? kind}
                  </span>
                ))}
              </div>
              {semanticGraph && (
                <div className="font-mono-num text-[11px] text-[var(--text-muted)]">
                  展示 {semanticGraph.nodes.length}/{semanticGraph.totalNodes} 节点 · {semanticGraph.edges.length}/{semanticGraph.totalEdges} 边
                </div>
              )}

              {selectedSemanticEdge ? (
                <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3">
                  <div className="flex items-center justify-between">
                    <Badge tone="primary">{selectedSemanticEdge.relationType}</Badge>
                    <Badge tone={statusTone(selectedSemanticEdge.status)}>
                      {statusLabel(selectedSemanticEdge.status)}
                    </Badge>
                  </div>
                  <div className="font-medium">{selectedSemanticEdge.label}</div>
                  <div className="text-[11px] text-[var(--text-muted)]">
                    支撑情景证据（{selectedSemanticEdge.sourceEpisodeIds.length}）：
                  </div>
                  <div className="space-y-1">
                    {selectedSemanticEdge.sourceEpisodeIds.map((epId, idx) => (
                      <button
                        key={epId}
                        type="button"
                        title={epId}
                        onClick={() => onOpenEvidence(epId)}
                        className="flex w-full items-center justify-between gap-2 rounded bg-[var(--bg-surface)] px-2 py-1.5 text-left text-[11px] transition hover:bg-[var(--accent-primary-soft)]"
                      >
                        <span className="font-medium text-[var(--accent-primary)]">情景证据 #{idx + 1}</span>
                        <span className="truncate font-mono-num text-[10px] text-[var(--text-muted)]">
                          {epId.length > 14 ? `${epId.slice(0, 6)}…${epId.slice(-4)}` : epId}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : selectedNodeId && semanticGraph ? (
                (() => {
                  const nodeById = new Map(semanticGraph.nodes.map((n) => [n.id, n]));
                  const focusNode = nodeById.get(selectedNodeId);
                  const incidentEdges = semanticGraph.edges.filter(
                    (e) => e.sourceNodeId === selectedNodeId || e.targetNodeId === selectedNodeId,
                  );
                  return (
                    <div className="space-y-2">
                      <div className="font-medium text-[var(--text-primary)]">
                        {focusNode?.name ?? selectedNodeId} 的关联关系（{incidentEdges.length}）
                      </div>
                      <div className="space-y-1.5">
                        {incidentEdges.map((edge) => {
                          const srcName = nodeById.get(edge.sourceNodeId)?.name ?? edge.sourceNodeId;
                          const tgtName = nodeById.get(edge.targetNodeId)?.name ?? edge.targetNodeId;
                          return (
                            <button
                              key={edge.id}
                              type="button"
                              onClick={() => setSelectedEdgeId(edge.id)}
                              className="panel-elevated block w-full p-2 text-left transition hover:border-[var(--accent-primary)]"
                            >
                              <div className="font-medium text-[var(--accent-primary)]">{edge.label || edge.relationType}</div>
                              <div className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
                                {srcName} → {tgtName}
                              </div>
                            </button>
                          );
                        })}
                        {incidentEdges.length === 0 && (
                          <div className="text-[var(--text-muted)]">当前筛选条件下该节点暂无可见关系。</div>
                        )}
                      </div>
                    </div>
                  );
                })()
              ) : (
                <div className="text-[var(--text-muted)]">点击画布中的关系连线，可在此查看它依据的情景记忆并打开溯源抽屉；点击节点可列出其全部关联关系。</div>
              )}
            </>
          ) : (
            <>
              <div className="font-semibold">群内互动拓扑洞察</div>
              <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
                仅由 @、回复、自然称呼、接话、戳一戳零模型成本统计生成，不代表任何语义关系。
              </p>
              {topology && (
                <>
                  <div className="rounded-lg bg-[var(--bg-elevated)] p-2.5 font-mono-num text-[11px]">
                    模块度 (Modularity)：{formatNumber(topology.modularity, 3)} · 社区 {topology.communities.length} 个
                  </div>
                  <div className="space-y-1.5">
                    {topology.communities.map((c) => (
                      <div key={c.id} className="rounded-lg bg-[var(--bg-elevated)] p-2.5 text-[11px]">
                        <div className="flex items-center justify-between font-medium">
                          <span>社区 {c.id}</span>
                          <span className="font-mono-num">{c.memberIds.length} 人 · 内聚 {formatNumber(c.cohesion, 2)}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </>
          )}
        </aside>
      </div>
    </div>
  );
}
