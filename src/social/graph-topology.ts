import type { UndirectedGraph } from 'graphology';
import type {
  GroupInteraction,
  GroupTopology,
  GroupTopologyCommunity,
  GroupTopologyEdge,
  GroupTopologyMember,
  ReplySource,
} from '../types.js';

export interface TopologyNodeAttributes {
  displayName: string;
  lastInteractionAt: number;
}

export interface TopologyEdgeAttributes {
  weight: number;
  signals: GroupInteraction['signals'];
  lastInteractionAt: number;
  sources: ReplySource[];
}

const pageRankDamping = 0.85;
const pageRankMaxIterations = 100;
const pageRankTolerance = 1e-7;

const louvainMaxLevels = 10;
const louvainMaxPasses = 20;
const modularityEpsilon = 1e-10;

function compareUtf16(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function orderedNodes(graph: UndirectedGraph<TopologyNodeAttributes, TopologyEdgeAttributes>): string[] {
  return graph.nodes().sort(compareUtf16);
}

/** Weighted PageRank over the in-scope undirected interaction graph. */
export function computeWeightedPageRank(
  graph: UndirectedGraph<TopologyNodeAttributes, TopologyEdgeAttributes>,
): Map<string, number> {
  const nodes = orderedNodes(graph);
  const n = nodes.length;
  const result = new Map<string, number>();
  if (n === 0) return result;

  const indexOf = new Map<string, number>();
  for (let i = 0; i < n; i++) indexOf.set(nodes[i]!, i);

  const adj: Array<Array<{ target: number; weight: number }>> = Array.from({ length: n }, () => []);
  const weightedDegree = new Float64Array(n);

  graph.forEachEdge((_edge, attrs, source, target) => {
    const u = indexOf.get(source);
    const v = indexOf.get(target);
    const w = attrs.weight;
    if (u === undefined || v === undefined || u === v || !Number.isFinite(w) || w <= 0) return;
    adj[u]!.push({ target: v, weight: w });
    adj[v]!.push({ target: u, weight: w });
    weightedDegree[u] = weightedDegree[u]! + w;
    weightedDegree[v] = weightedDegree[v]! + w;
  });

  let rank = new Float64Array(n).fill(1 / n);
  let next = new Float64Array(n);
  const teleport = (1 - pageRankDamping) / n;

  for (let iter = 0; iter < pageRankMaxIterations; iter++) {
    let danglingMass = 0;
    for (let i = 0; i < n; i++) {
      if (weightedDegree[i]! <= 0) danglingMass += rank[i]!;
    }
    const base = teleport + (pageRankDamping * danglingMass) / n;
    next.fill(base);

    for (let u = 0; u < n; u++) {
      const deg = weightedDegree[u]!;
      if (deg <= 0) continue;
      const share = (pageRankDamping * rank[u]!) / deg;
      for (const edge of adj[u]!) {
        next[edge.target] = next[edge.target]! + share * edge.weight;
      }
    }

    let delta = 0;
    for (let i = 0; i < n; i++) delta += Math.abs(next[i]! - rank[i]!);
    const tmp = rank;
    rank = next;
    next = tmp;
    if (delta < pageRankTolerance) break;
  }

  let total = 0;
  for (let i = 0; i < n; i++) total += rank[i]!;
  for (let i = 0; i < n; i++) {
    result.set(nodes[i]!, total > 0 ? rank[i]! / total : 1 / n);
  }
  return result;
}

/** Exact deterministic weighted Louvain community detection (Blondel et al.). */
export function detectLouvainCommunities(
  graph: UndirectedGraph<TopologyNodeAttributes, TopologyEdgeAttributes>,
): { communities: Map<string, number>; modularity: number } {
  const nodes = orderedNodes(graph);
  const n = nodes.length;
  const communities = new Map<string, number>();
  if (n === 0) return { communities, modularity: 0 };

  const indexOf = new Map<string, number>();
  for (let i = 0; i < n; i++) indexOf.set(nodes[i]!, i);

  let adj: Array<Map<number, number>> = Array.from({ length: n }, () => new Map<number, number>());
  let selfLoop = new Float64Array(n);
  let twoM = 0;

  graph.forEachEdge((_edge, attrs, source, target) => {
    const u = indexOf.get(source);
    const v = indexOf.get(target);
    const w = attrs.weight;
    if (u === undefined || v === undefined || u === v || !Number.isFinite(w) || w <= 0) return;
    adj[u]!.set(v, (adj[u]!.get(v) ?? 0) + w);
    adj[v]!.set(u, (adj[v]!.get(u) ?? 0) + w);
    twoM += 2 * w;
  });

  if (twoM <= 0) {
    for (let i = 0; i < n; i++) communities.set(nodes[i]!, i);
    return { communities, modularity: 0 };
  }

  // Keep a snapshot of original edges for exact Newman-Girvan modularity computation at the end.
  const baseAdj = adj;
  const baseDegree = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let deg = 0;
    for (const w of baseAdj[i]!.values()) deg += w;
    baseDegree[i] = deg;
  }

  const origToCurrent = new Int32Array(n);
  for (let i = 0; i < n; i++) origToCurrent[i] = i;

  let m = n;
  for (let level = 0; level < louvainMaxLevels; level++) {
    const k = new Float64Array(m);
    const comm = new Int32Array(m);
    const sigmaTot = new Float64Array(m);
    const commCount = new Int32Array(m);

    for (let i = 0; i < m; i++) {
      let deg = selfLoop[i]!;
      for (const w of adj[i]!.values()) deg += w;
      k[i] = deg;
      comm[i] = i;
      sigmaTot[i] = deg;
      commCount[i] = 1;
    }

    let anyMovedAtLevel = false;
    for (let pass = 0; pass < louvainMaxPasses; pass++) {
      let moved = false;
      for (let i = 0; i < m; i++) {
        const oldComm = comm[i]!;
        const kI = k[i]!;
        if (kI <= 0) continue;

        sigmaTot[oldComm] = sigmaTot[oldComm]! - kI;
        commCount[oldComm] = commCount[oldComm]! - 1;

        const kInByComm = new Map<number, number>([[oldComm, 0]]);
        for (const [neighbor, w] of adj[i]!) {
          const nc = comm[neighbor]!;
          kInByComm.set(nc, (kInByComm.get(nc) ?? 0) + w);
        }

        const oldGain = kInByComm.get(oldComm)! - (sigmaTot[oldComm]! * kI) / twoM;
        let bestComm = oldComm;
        let bestGain = oldGain;

        const candidates = [...kInByComm.keys()].sort((a, b) => a - b);
        for (const candidate of candidates) {
          if (candidate === oldComm) continue;
          const gain = kInByComm.get(candidate)! - (sigmaTot[candidate]! * kI) / twoM;
          if (gain > bestGain + modularityEpsilon) {
            bestGain = gain;
            bestComm = candidate;
          }
        }

        // Allow leaving a community for an empty singleton if remaining in oldComm hurts modularity.
        if (commCount[oldComm]! > 0 && 0 > bestGain + modularityEpsilon) {
          for (let freeId = 0; freeId < m; freeId++) {
            if (commCount[freeId] === 0 && !kInByComm.has(freeId)) {
              bestComm = freeId;
              bestGain = 0;
              break;
            }
          }
        }

        comm[i] = bestComm;
        sigmaTot[bestComm] = sigmaTot[bestComm]! + kI;
        commCount[bestComm] = commCount[bestComm]! + 1;

        if (bestComm !== oldComm) {
          moved = true;
          anyMovedAtLevel = true;
        }
      }
      if (!moved) break;
    }

    if (!anyMovedAtLevel) break;

    // Re-index active communities monotonically according to original node order for determinism.
    const remap = new Map<number, number>();
    let nextM = 0;
    for (let orig = 0; orig < n; orig++) {
      const c = comm[origToCurrent[orig]!]!;
      if (!remap.has(c)) {
        remap.set(c, nextM++);
      }
    }
    for (let orig = 0; orig < n; orig++) {
      origToCurrent[orig] = remap.get(comm[origToCurrent[orig]!]!)!;
    }

    if (nextM === m) break;

    const nextAdj: Array<Map<number, number>> = Array.from({ length: nextM }, () => new Map<number, number>());
    const nextSelfLoop = new Float64Array(nextM);

    for (let i = 0; i < m; i++) {
      const ci = remap.get(comm[i]!)!;
      nextSelfLoop[ci] = nextSelfLoop[ci]! + selfLoop[i]!;
      for (const [j, w] of adj[i]!) {
        if (j <= i) continue;
        const cj = remap.get(comm[j]!)!;
        if (ci === cj) {
          nextSelfLoop[ci] = nextSelfLoop[ci]! + 2 * w;
        } else {
          nextAdj[ci]!.set(cj, (nextAdj[ci]!.get(cj) ?? 0) + w);
          nextAdj[cj]!.set(ci, (nextAdj[cj]!.get(ci) ?? 0) + w);
        }
      }
    }

    adj = nextAdj;
    selfLoop = nextSelfLoop;
    m = nextM;
  }

  // Canonicalize final community IDs 0..K-1 in original node order.
  const finalRemap = new Map<number, number>();
  let numCommunities = 0;
  for (let orig = 0; orig < n; orig++) {
    const rawComm = origToCurrent[orig]!;
    let mapped = finalRemap.get(rawComm);
    if (mapped === undefined) {
      mapped = numCommunities++;
      finalRemap.set(rawComm, mapped);
    }
    origToCurrent[orig] = mapped;
    communities.set(nodes[orig]!, mapped);
  }

  const sigmaIn = new Float64Array(numCommunities);
  const sigmaTot = new Float64Array(numCommunities);
  for (let i = 0; i < n; i++) {
    const ci = origToCurrent[i]!;
    sigmaTot[ci] = sigmaTot[ci]! + baseDegree[i]!;
    for (const [j, w] of baseAdj[i]!) {
      if (origToCurrent[j]! === ci) {
        sigmaIn[ci] = sigmaIn[ci]! + w;
      }
    }
  }

  let modularity = 0;
  for (let c = 0; c < numCommunities; c++) {
    const tot = sigmaTot[c]!;
    modularity += (sigmaIn[c]! - (tot * tot) / twoM) / twoM;
  }

  return { communities, modularity };
}

/** Builds structured PageRank + Louvain group topology output with provenance tracking. */
export function analyzeGroupTopology(
  graph: UndirectedGraph<TopologyNodeAttributes, TopologyEdgeAttributes>,
  options: { maxMembers: number; evidenceTruncated: boolean },
): GroupTopology {
  if (graph.order === 0 || graph.size === 0) {
    return {
      members: [],
      communities: [],
      edges: [],
      modularity: 0,
      sources: [],
      truncated: options.evidenceTruncated,
    };
  }

  const pageRankMap = computeWeightedPageRank(graph);
  const { communities: rawCommunities, modularity } = detectLouvainCommunities(graph);

  // Per-node degrees and weighted degrees.
  const weightedDegrees = new Map<string, number>();
  const degrees = new Map<string, number>();
  for (const userId of graph.nodes()) {
    let wDeg = 0;
    let deg = 0;
    graph.forEachEdge(userId, (_edge, attrs) => {
      wDeg += attrs.weight;
      deg += 1;
    });
    weightedDegrees.set(userId, wDeg);
    degrees.set(userId, deg);
  }

  // Group stats by raw Louvain community index over the full in-scope graph.
  interface RawCommunityStats {
    rawId: number;
    memberIds: string[];
    totalPageRank: number;
    internalWeight: number;
    externalWeight: number;
  }
  const byRawComm = new Map<number, RawCommunityStats>();
  for (const userId of orderedNodes(graph)) {
    const rawId = rawCommunities.get(userId)!;
    let entry = byRawComm.get(rawId);
    if (!entry) {
      entry = { rawId, memberIds: [], totalPageRank: 0, internalWeight: 0, externalWeight: 0 };
      byRawComm.set(rawId, entry);
    }
    entry.memberIds.push(userId);
    entry.totalPageRank += pageRankMap.get(userId) ?? 0;
  }

  // Track all sources from every edge that fed PageRank & Louvain.
  const sourceIds = new Set<string>();
  graph.forEachEdge((_edge, attrs, source, target) => {
    for (const src of attrs.sources) sourceIds.add(src.id);
    const cs = rawCommunities.get(source)!;
    const ct = rawCommunities.get(target)!;
    if (cs === ct) {
      const entry = byRawComm.get(cs)!;
      entry.internalWeight += attrs.weight;
    } else {
      byRawComm.get(cs)!.externalWeight += attrs.weight;
      byRawComm.get(ct)!.externalWeight += attrs.weight;
    }
  });

  // Rank communities deterministically and assign stable labels c1, c2, ...
  const orderedRawComms = [...byRawComm.values()].sort((a, b) =>
    b.totalPageRank - a.totalPageRank ||
    b.memberIds.length - a.memberIds.length ||
    compareUtf16(a.memberIds[0]!, b.memberIds[0]!),
  );
  const communityLabelByRaw = new Map<number, string>();
  const fullCommunities: Array<{ raw: RawCommunityStats; label: string; totalWeight: number; cohesion: number }> = [];
  orderedRawComms.forEach((raw, idx) => {
    const label = `c${idx + 1}`;
    communityLabelByRaw.set(raw.rawId, label);
    const totalWeight = raw.internalWeight + raw.externalWeight;
    const cohesion = totalWeight > 0 ? raw.internalWeight / totalWeight : 0;
    fullCommunities.push({ raw, label, totalWeight, cohesion });
  });

  const allMembers: GroupTopologyMember[] = graph.nodes().map((userId) => {
    const attrs = graph.getNodeAttributes(userId);
    const rawId = rawCommunities.get(userId)!;
    return {
      userId,
      displayName: attrs.displayName,
      communityId: communityLabelByRaw.get(rawId)!,
      pageRank: pageRankMap.get(userId) ?? 0,
      weightedDegree: weightedDegrees.get(userId) ?? 0,
      degree: degrees.get(userId) ?? 0,
      lastInteractionAt: attrs.lastInteractionAt,
    };
  }).sort((a, b) =>
    b.pageRank - a.pageRank ||
    b.weightedDegree - a.weightedDegree ||
    b.lastInteractionAt - a.lastInteractionAt ||
    compareUtf16(a.userId, b.userId),
  );

  const members = allMembers.slice(0, options.maxMembers);
  const keptUsers = new Set(members.map((m) => m.userId));
  const keptRankByUser = new Map<string, number>();
  members.forEach((m, i) => keptRankByUser.set(m.userId, i));

  const communities: GroupTopologyCommunity[] = [];
  for (const item of fullCommunities) {
    const keptMemberIds = item.raw.memberIds
      .filter((id) => keptUsers.has(id))
      .sort((a, b) => (keptRankByUser.get(a)! - keptRankByUser.get(b)!) || compareUtf16(a, b));
    if (keptMemberIds.length === 0) continue;
    communities.push({
      id: item.label,
      memberIds: keptMemberIds,
      totalPageRank: item.raw.totalPageRank,
      internalWeight: item.raw.internalWeight,
      totalWeight: item.totalWeight,
      cohesion: item.cohesion,
    });
  }

  const edges: GroupTopologyEdge[] = [];
  graph.forEachEdge((_edge, attrs, source, target) => {
    if (!keptUsers.has(source) || !keptUsers.has(target)) return;
    const [sourceUserId, targetUserId] = compareUtf16(source, target) <= 0 ? [source, target] : [target, source];
    edges.push({
      sourceUserId,
      targetUserId,
      weight: attrs.weight,
      signals: { ...attrs.signals },
      lastInteractionAt: attrs.lastInteractionAt,
    });
  });
  edges.sort((a, b) =>
    b.weight - a.weight ||
    b.lastInteractionAt - a.lastInteractionAt ||
    compareUtf16(a.sourceUserId, b.sourceUserId) ||
    compareUtf16(a.targetUserId, b.targetUserId),
  );

  const sources: ReplySource[] = [...sourceIds]
    .sort((a, b) => {
      const na = Number(a);
      const nb = Number(b);
      if (Number.isSafeInteger(na) && Number.isSafeInteger(nb) && na !== nb) return na - nb;
      return compareUtf16(a, b);
    })
    .map((id) => ({ kind: 'graph', id }));

  return {
    members,
    communities,
    edges,
    modularity,
    sources,
    truncated: options.evidenceTruncated || allMembers.length > options.maxMembers,
  };
}
