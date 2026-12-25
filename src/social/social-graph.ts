import type Database from 'better-sqlite3';
import { UndirectedGraph } from 'graphology';
import { analyzeGroupTopology } from './graph-topology.js';
import type { TopologyEdgeAttributes, TopologyNodeAttributes } from './graph-topology.js';
import { id } from '../common/identity.js';
import { oneBotSegments } from '../protocol/onebot.js';
import { foldText } from '../common/text.js';
import type { GroupInteraction, GroupInteractions, GroupTopology, OneBotV11Event, ReplySource } from '../types.js';

const day = 86_400_000;
const evidenceAge = 90 * day;
const evidenceLimit = 256;
const neighborLimit = 8;
const tenMinutes = 600_000;
const points = { at: 30, reply: 30, natural_address: 20, ping_pong: 15, poke: 15 } as const;
type Signal = keyof typeof points;

interface Turn {
  rowid: number;
  chatId: string;
  messageId: string;
  userId: string;
  timestamp: number;
  recalled: number;
  targets: string | null;
}
interface Member { userId: string; name: string }
interface Evidence { id: number; relation: Signal; timestamp: number; peer: string; displayName: string }
interface GroupEvidence {
  id: number;
  relation: Signal;
  timestamp: number;
  sourceUserId: string;
  sourceName: string;
  targetUserId: string;
  targetName: string;
}
interface NodeAttributes { displayName: string }
interface PeerEvidence {
  signals: GroupInteraction['signals'];
  score: number;
  lastInteractionAt: number;
  sources: ReplySource[];
  recentL2: { timestamp: number; points: number }[];
}
interface TopologyEdgeState extends TopologyEdgeAttributes {
  recentL2: { timestamp: number; points: number }[];
}

function decayedSignalDelta(
  relation: Signal,
  timestamp: number,
  now: number,
  recentL2: { timestamp: number; points: number }[],
): { delta: number; nextRecentL2: { timestamp: number; points: number }[] } | undefined {
  let amount: number = points[relation];
  let nextRecentL2 = recentL2;
  if (relation === 'natural_address' || relation === 'ping_pong' || relation === 'poke') {
    nextRecentL2 = recentL2.filter(item => timestamp - item.timestamp < tenMinutes);
    amount = Math.min(amount, 50 - nextRecentL2.reduce((sum, item) => sum + item.points, 0));
    if (amount <= 0) return undefined;
    nextRecentL2.push({ timestamp, points: amount });
  }
  return { delta: (amount / 100) * Math.exp(-0.015 * (now - timestamp) / day), nextRecentL2 };
}

const ambiguousTarget = null;
const handleContinuations = (value: string) => /^[\p{Script=Latin}\p{N}_]/u.test(value);
function containsName(text: string, name: string) {
  let start = text.indexOf(name);
  const leftBound = handleContinuations(name);
  const rightBound = handleContinuations(name.at(-1) ?? '');
  while (start !== -1) {
    if ((!leftBound || !handleContinuations(text[start - 1] ?? '')) &&
        (!rightBound || !handleContinuations(text[start + name.length] ?? ''))) return true;
    start = text.indexOf(name, start + 1);
  }
  return false;
}

export function createSocialGraph(db: Database.Database, botId: string,
  revokeEdges: (chatId: string, ids: readonly number[], now: number) => void) {
  const newSignals = db.prepare('INSERT INTO graph_turn_signals VALUES (?, ?)');
  const turnColumns = `r.rowid, r.chat_id AS chatId, r.message_id AS messageId, r.user_id AS userId,
    r.timestamp, r.recalled, s.targets`;
  const turnTable = `raw_episodes r LEFT JOIN graph_turn_signals s ON s.raw_rowid = r.rowid`;
  const around = (before: boolean) => db.prepare<[string, number, number], Turn>(`SELECT ${turnColumns} FROM ${turnTable}
    WHERE r.scope = 'group' AND r.chat_id = ? AND r.is_self = 0
      AND (r.event_type = 'msg' OR r.notice_event = 'poke')
      AND (r.timestamp, r.rowid) ${before ? '<' : '>'} (?, ?)
    ORDER BY r.timestamp ${before ? 'DESC' : 'ASC'}, r.rowid ${before ? 'DESC' : 'ASC'} LIMIT 2`);
  const previous = around(true);
  const following = around(false);
  const byRow = db.prepare<[number], Turn>(`SELECT ${turnColumns} FROM ${turnTable} WHERE r.rowid = ?`);
  const targetOfReply = db.prepare<[string, string], Turn>(`SELECT ${turnColumns} FROM ${turnTable}
    WHERE r.scope = 'group' AND r.chat_id = ? AND r.message_id = ? AND r.is_self = 0 AND r.recalled = 0`);
  const member = db.prepare<[string, string], Member>(`SELECT user_id AS userId, display_name AS name FROM chat_members
    WHERE scope = 'group' AND chat_id = ? AND user_id = ?`);
  // Limit natural-name work per event and skip saturated matches to avoid treating a truncated list as unique.
  const matchingMembers = db.prepare<[string, string], Member>(`SELECT user_id AS userId, display_name AS name FROM chat_members
    WHERE scope = 'group' AND chat_id = ? AND length(display_name) BETWEEN 2 AND 64
    AND alias_mentions(?, display_name) > 0 LIMIT 33`);
  const nameSource = db.prepare<[string, string, string, number], string>(`SELECT message_id FROM raw_episodes
    WHERE scope = 'group' AND chat_id = ? AND user_id = ? AND display_name = ? AND timestamp <= ?
    AND is_self = 0 AND recalled = 0 ORDER BY timestamp DESC, rowid DESC LIMIT 1`).pluck();
  const isPaused = db.prepare<[string]>('SELECT 1 FROM user_opt_out WHERE user_id = ? AND paused = 1');
  const ensureNode = db.prepare(`INSERT INTO graph_nodes(id, scope, chat_id, entity_type, name, platform_user_id, updated_at)
    VALUES(?, 'group', ?, 'Person', ?, ?, ?) ON CONFLICT(scope, chat_id, platform_user_id) WHERE platform_user_id IS NOT NULL
    DO UPDATE SET name = excluded.name, updated_at = max(graph_nodes.updated_at, excluded.updated_at)`);
  const findNode = db.prepare<[string, string], string>(`SELECT id FROM graph_nodes
    WHERE scope = 'group' AND chat_id = ? AND platform_user_id = ?`).pluck();
  const insertEdge = db.prepare(`INSERT INTO graph_edges(scope, chat_id, source_id, relation, target_id,
    weight, valid_from, updated_at, anchor_message_id)
    VALUES('group', ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertSource = db.prepare(`INSERT INTO edge_sources(edge_id, scope, chat_id, message_id) VALUES (?, 'group', ?, ?)`);
  const priorPing = db.prepare<[string, string], number>(`SELECT id FROM graph_edges
    WHERE scope = 'group' AND chat_id = ? AND anchor_message_id = ? AND relation = 'ping_pong' AND invalid_at IS NULL`).pluck();
  const live = `e.scope = 'group' AND e.chat_id = @chatId AND e.invalid_at IS NULL AND e.anchor_message_id IS NOT NULL
    AND e.valid_from > @cutoff AND e.valid_from <= @now
    AND s.scope = 'group' AND t.scope = 'group' AND s.chat_id = e.chat_id AND t.chat_id = e.chat_id
    AND NOT EXISTS(SELECT 1 FROM user_opt_out WHERE paused = 1 AND user_id IN (s.platform_user_id, t.platform_user_id))`;
  const endpoints = `graph_edges e JOIN graph_nodes s ON s.id = e.source_id JOIN graph_nodes t ON t.id = e.target_id`;
  const incident = (outbound: boolean) => {
    const peer = outbound ? 't' : 's';
    const root = outbound ? 's' : 't';
    return `SELECT e.id AS id, e.relation, e.valid_from AS timestamp, ${peer}.platform_user_id AS peer, m.display_name AS displayName
      FROM ${endpoints} JOIN chat_members m ON m.scope = 'group' AND m.chat_id = e.chat_id AND m.user_id = ${peer}.platform_user_id
      WHERE ${live} AND ${root}.id = @root`;
  };
  type Window = { chatId: string; cutoff: number; now: number };
  const edges = db.prepare<Window & { root: string }, Evidence>(`${incident(true)} UNION ALL ${incident(false)}
    ORDER BY timestamp DESC, id DESC LIMIT ${evidenceLimit + 1}`);
  const groupEdges = db.prepare<Window & { botId: string; limitPlusOne: number }, GroupEvidence>(`
    SELECT e.id AS id, e.relation, e.valid_from AS timestamp,
      s.platform_user_id AS sourceUserId, ms.display_name AS sourceName,
      t.platform_user_id AS targetUserId, mt.display_name AS targetName
    FROM ${endpoints}
      JOIN chat_members ms ON ms.scope = 'group' AND ms.chat_id = e.chat_id AND ms.user_id = s.platform_user_id
      JOIN chat_members mt ON mt.scope = 'group' AND mt.chat_id = e.chat_id AND mt.user_id = t.platform_user_id
    WHERE ${live}
      AND e.relation IN ('at', 'reply', 'natural_address', 'ping_pong', 'poke')
      AND s.platform_user_id IS NOT NULL AND t.platform_user_id IS NOT NULL
      AND s.platform_user_id <> @botId AND t.platform_user_id <> @botId
      AND s.platform_user_id <> t.platform_user_id
    ORDER BY e.valid_from DESC, e.id DESC
    LIMIT @limitPlusOne`);
  const visibleEdge = db.prepare<Window & { botId: string; edgeId: string }>(`SELECT 1 FROM ${endpoints}
    JOIN chat_members ms ON ms.scope = 'group' AND ms.chat_id = e.chat_id AND ms.user_id = s.platform_user_id
    JOIN chat_members mt ON mt.scope = 'group' AND mt.chat_id = e.chat_id AND mt.user_id = t.platform_user_id
    WHERE ${live} AND e.id = @edgeId
      AND e.relation IN ('at', 'reply', 'natural_address', 'ping_pong', 'poke')
      AND s.platform_user_id IS NOT NULL AND t.platform_user_id IS NOT NULL
      AND s.platform_user_id <> @botId AND t.platform_user_id <> @botId
      AND s.platform_user_id <> t.platform_user_id`);

  const eligible = (chatId: string, userId: string) => userId !== botId && !isPaused.get(userId) && member.get(chatId, userId);
  function write(turn: Turn, targetId: string, signal: Signal, sourceIds: readonly string[], now: number) {
    if (turn.userId === targetId) return;
    const source = eligible(turn.chatId, turn.userId);
    const target = eligible(turn.chatId, targetId);
    if (!source || !target) return;
    const nodeIds = [source, target].map(({ userId, name }) => {
      ensureNode.run(JSON.stringify(['group', turn.chatId, userId]), turn.chatId, name, userId, turn.timestamp);
      return findNode.get(turn.chatId, userId)!;
    });
    const edge = insertEdge.run(turn.chatId, nodeIds[0], signal, nodeIds[1], points[signal] / 100,
      turn.timestamp, now, turn.messageId).lastInsertRowid;
    for (const messageId of new Set(sourceIds)) insertSource.run(edge, turn.chatId, messageId);
  }

  function pingPong(last: Turn, middle: Turn | undefined, first: Turn | undefined, now: number) {
    if (!middle || !first || last.recalled || middle.recalled || first.recalled ||
        !last.targets || !middle.targets || !first.targets || first.userId !== last.userId || middle.userId === last.userId ||
        last.timestamp - first.timestamp > 180_000 || last.timestamp - middle.timestamp > 60_000 ||
        middle.timestamp - first.timestamp > 60_000) return;
    // A structured address outside the pair breaks the exchange. An unresolved reply also breaks it.
    for (const turn of [first, middle, last]) {
      if ((JSON.parse(turn.targets!) as unknown[]).some(target => target !== first.userId && target !== middle.userId)) return;
    }
    write(last, middle.userId, 'ping_pong', [first.messageId, middle.messageId, last.messageId], now);
  }

  function reconcilePingPong(turn: Turn, now: number) {
    const before = previous.all(turn.chatId, turn.timestamp, turn.rowid).reverse();
    const after = following.all(turn.chatId, turn.timestamp, turn.rowid);
    const replaced = after.flatMap(({ messageId }) => priorPing.all(turn.chatId, messageId));
    if (replaced.length) revokeEdges(turn.chatId, replaced, now);
    const order = [...before, turn, ...after];
    for (let i = before.length; i < order.length; i++) pingPong(order[i]!, order[i - 1], order[i - 2], now);
    return replaced.length > 0;
  }

  function observe(rowId: number | bigint, message: OneBotV11Event['message'], now: number) {
    const turn = byRow.get(Number(rowId))!;
    const explicit = new Map<string, { signal: 'at' | 'reply'; source: string }>();
    const targets = new Set<string | null>();
    const prose: string[] = [];
    for (const { type, data } of oneBotSegments(message) ?? []) {
      if (type === 'at') {
        const target = id(data.qq, 'at.qq');
        targets.add(target);
        if (target !== 'all' && !explicit.has(target)) explicit.set(target, { signal: 'at', source: turn.messageId });
      } else if (type === 'reply') {
        const quoted = targetOfReply.get(turn.chatId, id(data.id, 'reply.id'));
        targets.add(quoted?.userId ?? ambiguousTarget);
        if (quoted && explicit.get(quoted.userId)?.signal !== 'reply') {
          explicit.set(quoted.userId, { signal: 'reply', source: quoted.messageId });
        }
      } else if (type === 'text') prose.push(String(data.text));
    }
    turn.targets = JSON.stringify([...targets]);
    newSignals.run(rowId, turn.targets);
    for (const [target, { source, signal }] of explicit) write(turn, target, signal, [turn.messageId, source], now);
    const text = foldText(prose.join('\n').slice(0, 2000));
    if (text.trim()) {
      const matches = matchingMembers.all(turn.chatId, text);
      const names = new Map<string, Member[]>();
      if (matches.length <= 32) for (const candidate of matches) {
        const key = foldText(candidate.name.trim());
        if (key.length < 2 || !/\p{L}/u.test(key) || !containsName(text, key)) continue;
        const same = names.get(key) ?? [];
        same.push(candidate);
        names.set(key, same);
      }
      for (const same of names.values()) {
        const candidate = same[0];
        if (same.length !== 1 || !candidate || candidate.userId === turn.userId || explicit.has(candidate.userId)) continue;
        const observed = nameSource.get(turn.chatId, candidate.userId, candidate.name, turn.timestamp);
        if (observed) write(turn, candidate.userId, 'natural_address', [turn.messageId, observed], now);
      }
    }
    return reconcilePingPong(turn, now);
  }

  function observePoke(rowId: number | bigint, targetId: string, now: number) {
    const turn = byRow.get(Number(rowId))!;
    turn.targets = JSON.stringify([targetId]);
    newSignals.run(rowId, turn.targets);
    write(turn, targetId, 'poke', [turn.messageId], now);
    return reconcilePingPong(turn, now);
  }

  function read(chatId: string, userId: string, now: number): GroupInteractions {
    const root = findNode.get(chatId, userId);
    if (!root || isPaused.get(userId)) return { interactions: [], sources: [], truncated: false };
    const rows = edges.all({ chatId, root, now, cutoff: now - evidenceAge });
    const graph = new UndirectedGraph<NodeAttributes, PeerEvidence>();
    graph.addNode(userId, { displayName: '' });
    for (const row of rows.slice(0, evidenceLimit).reverse()) {
      if (!graph.hasNode(row.peer)) graph.addNode(row.peer, { displayName: row.displayName });
      if (!graph.hasEdge(userId, row.peer)) graph.addEdge(userId, row.peer, {
        signals: { at: 0, reply: 0, natural_address: 0, ping_pong: 0, poke: 0 },
        score: 0, lastInteractionAt: 0, sources: [], recentL2: [],
      });
      const peer = graph.getEdgeAttributes(userId, row.peer);
      const scored = decayedSignalDelta(row.relation, row.timestamp, now, peer.recentL2);
      if (!scored) continue;
      peer.recentL2 = scored.nextRecentL2;
      peer.score += scored.delta;
      peer.signals[row.relation]++;
      peer.lastInteractionAt = Math.max(peer.lastInteractionAt, row.timestamp);
      peer.sources.push({ kind: 'graph', id: String(row.id) });
    }
    const ranked = graph.neighbors(userId).map(peerId => {
      const { score, signals, sources, lastInteractionAt } = graph.getEdgeAttributes(userId, peerId);
      return { interaction: { userId: peerId, displayName: graph.getNodeAttribute(peerId, 'displayName'),
        score, signals, lastInteractionAt }, sources };
    }).sort((a, b) => b.interaction.score - a.interaction.score || b.interaction.lastInteractionAt - a.interaction.lastInteractionAt ||
      a.interaction.userId.localeCompare(b.interaction.userId));
    const top = ranked.slice(0, neighborLimit);
    const interactions = top.map(row => row.interaction as GroupInteraction);
    return { interactions, sources: top.flatMap(row => row.sources),
      truncated: ranked.length > neighborLimit || rows.length > evidenceLimit };
  }

  function readTopology(chatId: string, now: number, options: { maxMembers: number; maxEvidence: number }): GroupTopology {
    const rows = groupEdges.all({
      chatId, now, cutoff: now - evidenceAge, botId, limitPlusOne: options.maxEvidence + 1,
    });
    const graph = new UndirectedGraph<TopologyNodeAttributes, TopologyEdgeState>();
    for (const row of rows.slice(0, options.maxEvidence).reverse()) {
      const existing = graph.hasNode(row.sourceUserId) && graph.hasNode(row.targetUserId) &&
        graph.hasEdge(row.sourceUserId, row.targetUserId)
        ? graph.getEdgeAttributes(row.sourceUserId, row.targetUserId)
        : undefined;
      const scored = decayedSignalDelta(row.relation, row.timestamp, now, existing?.recentL2 ?? []);
      if (!scored) continue;

      for (const [uid, name] of [[row.sourceUserId, row.sourceName], [row.targetUserId, row.targetName]] as const) {
        if (!graph.hasNode(uid)) {
          graph.addNode(uid, { displayName: name, lastInteractionAt: row.timestamp });
        } else {
          const prev = graph.getNodeAttribute(uid, 'lastInteractionAt');
          if (row.timestamp >= prev) {
            graph.setNodeAttribute(uid, 'displayName', name);
            graph.setNodeAttribute(uid, 'lastInteractionAt', row.timestamp);
          }
        }
      }

      if (!existing) {
        const signals = { at: 0, reply: 0, natural_address: 0, ping_pong: 0, poke: 0 };
        signals[row.relation] = 1;
        graph.addEdge(row.sourceUserId, row.targetUserId, {
          weight: scored.delta,
          signals,
          lastInteractionAt: row.timestamp,
          sources: [{ kind: 'graph', id: String(row.id) }],
          recentL2: scored.nextRecentL2,
        });
      } else {
        existing.recentL2 = scored.nextRecentL2;
        existing.weight += scored.delta;
        existing.signals[row.relation]++;
        existing.lastInteractionAt = Math.max(existing.lastInteractionAt, row.timestamp);
        existing.sources.push({ kind: 'graph', id: String(row.id) });
      }
    }
    return analyzeGroupTopology(graph, {
      maxMembers: options.maxMembers,
      evidenceTruncated: rows.length > options.maxEvidence,
    });
  }

  return { observe, observePoke, read, readTopology, isLive(chatId: string, edgeId: string, now: number) {
    return Boolean(visibleEdge.get({ chatId, edgeId, now, cutoff: now - evidenceAge, botId }));
  } };
}
