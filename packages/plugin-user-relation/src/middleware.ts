/**
 * 关系图注入 —— agent:prompt 贡献点（turn-context 槽：按当前发言者取材、换人即变，落历史后护前缀缓存），注入：
 * - 主发言者（这一轮点名她的各条输入的发言者）各自的子图速览（按 BFS 深度/宽度展开），合在一块里
 * - 每个事件的"其他参与者"（揭示群体动态）
 * - 高频共现伙伴（基于事件桥的隐式二跳）
 * - 同社群活跃成员（按配额清理写进节点的社群标签，按 PageRank 列前几位）
 *
 * 设计原则：
 * - 仅为 direct/immediate 触发（或没经触发判定）的输入的发言者注入（避免 idle/interval 占用 token）
 * - 与 plugin-user-profile 解耦：profile 侧重"是谁/喜好"，relation 侧重"经历过什么/与谁有关系"
 * - 深度 / 宽度由配置控制；带 visited 防环
 * - 只用这一轮的会话取得到的那部分图：事件、实体与边各按证据里记的来源会话判（判法由调用方给），至少一条过得了才用；
 *   没有证据的判不出来历，不用。人物照留；节点的摘要与整理时按全图算出的社群、重要度不按来处过滤
 * - 失败不阻断 agent 流程：构建抛错由组装器记 warn，本贡献本轮缺席
 */

import type { PromptContributionView } from '@aalis/api-agent';
import type { Contributions } from '@aalis/api-contributions';
import type { ServiceSelection } from '@aalis/core';
import { identityKey, parseIdentityKey, wasAddressed } from '@aalis/schema-message';
import type { RelationService } from './service.js';
import type {
  EntityNode,
  EventEventEdge,
  EventNode,
  EvidenceRef,
  PersonEntityEdge,
  PersonEventEdge,
  PersonNode,
  PersonPersonEdge,
  RelationGraphSnapshot,
} from './types.js';
import { edgeEndpoints } from './utils.js';

interface MiddlewareConfig {
  /** BFS 最大深度（0=仅起点，1=直接邻居，2=同事件其他参与者 / 朋友的朋友） */
  maxDepth: number;
  /** 单节点展开邻居上限（按 weight 降序） */
  maxBreadth: number;
  /** 注入事件条数上限 */
  maxEvents: number;
  /** 注入人际关系条数上限 */
  maxRelations: number;
  /** 单事件展示的"其他参与者"上限，超出显示 +N 人 */
  maxParticipantsPerEvent: number;
  /** 共现伙伴小节展示上限；0 关闭 */
  maxCooccurrencePartners: number;
  /** 全局热点：最近被提及的事件数量，0 关闭 */
  maxGlobalHotEvents: number;
  /** 全局热点：最近被提及的实体数量，0 关闭 */
  maxGlobalHotEntities: number;
  /** 仅在多方会话（根会话记下的聊天窗口是多方）注入 */
  groupOnly: boolean;
}

/**
 * 注入贡献用到的：贡献点，会话 sessionId 的这一轮注不注入（在平台 platform 上），取不取得到会话 sourceSessionId 里记下的东西，与这个
 * 会话是不是多方（按会话记下的聊天窗口，子会话取根会话的；判不出时为否）
 */
interface ContributionDeps {
  contributions: ServiceSelection<Contributions>;
  injects(sessionId: string, platform: string | undefined): boolean;
  takesFrom(sessionId: string, sourceSessionId: string): boolean;
  multiParty(sessionId: string | undefined): boolean;
}

export function registerRelationContribution(
  { contributions, injects, takesFrom, multiParty }: ContributionDeps,
  service: RelationService,
  cfg: MiddlewareConfig,
): void {
  contributions.use.contribute('agent:prompt', {
    id: 'user-relation',
    anchor: 'turn-context',
    async build(view) {
      // 干跑(token 快照)跳过关系图查询；幂等/落点/查重由组装器按全局键统一保障。不在会话里的一轮没有取得到的会话；这一轮的
      // 会话关了注入的不注入
      const { sessionId } = view;
      if (view.dryRun || sessionId === undefined || !injects(sessionId, view.platform)) return null;
      if (cfg.groupOnly && !multiParty(sessionId)) return null;
      // 同一个来源会话只判一次：全图的证据记在少数几个会话上
      const verdicts = new Map<string, boolean>();
      const takes = (sourceSessionId: string) => {
        let ok = verdicts.get(sourceSessionId);
        if (ok === undefined) {
          ok = takesFrom(sessionId, sourceSessionId);
          verdicts.set(sourceSessionId, ok);
        }
        return ok;
      };
      return buildBlock(service, view, cfg, takes);
    },
  });
}

async function buildBlock(
  service: RelationService,
  data: PromptContributionView,
  cfg: MiddlewareConfig,
  /** 这一轮取不取得到一个会话里记下的东西 */
  takes: (sourceSessionId: string) => boolean,
): Promise<string | null> {
  // 主发言者：点名的输入里有账号的发言者，按人去重、按输入先后
  const personIds = [
    ...new Set(
      data.inputs.flatMap(({ message }) =>
        wasAddressed(message) && message.userId && message.platform
          ? [identityKey(message.platform, message.userId)]
          : [],
      ),
    ),
  ];
  if (personIds.length === 0) return null;

  // 全图只加载一次，交给下面几处消费者（各人的子图遍历 + 全局热点）。`loadAll()` 是 O(全图)
  // （实测 3090 条 / 41 MB / ≈540 ms），读两遍是本插件最大的一笔固定开销。
  const { graph, seenAt } = takenGraph(await service.loadAll(), takes);
  const sections: string[][] = [];
  for (const personId of personIds) {
    const section = await personSection(service, graph, personId, cfg, personIds.length > 1);
    if (section) sections.push(section);
  }
  if (sections.length === 0) return null;

  const lines: string[] = [
    '# 当前对话者的关系图速览',
    '以下是从历史对话中沉淀的关系/事件记录，仅供你判断语境。若用户当下发言与此不符，以当下为准、不要硬撑：',
    '',
    ...sections.flat(),
  ];

  // ---- 全局热点（与当前用户子图无关）：取得到的事件与实体，按取得到的证据里最晚的提取时间排 ----
  if (cfg.maxGlobalHotEvents > 0 || cfg.maxGlobalHotEntities > 0) {
    const latestFirst = (a: { id: string }, b: { id: string }) => (seenAt.get(b.id) ?? 0) - (seenAt.get(a.id) ?? 0);
    const hotEvents =
      cfg.maxGlobalHotEvents > 0 ? [...graph.events].sort(latestFirst).slice(0, cfg.maxGlobalHotEvents) : [];
    const hotEntities =
      cfg.maxGlobalHotEntities > 0 ? [...graph.entities].sort(latestFirst).slice(0, cfg.maxGlobalHotEntities) : [];
    if (hotEvents.length > 0 || hotEntities.length > 0) {
      lines.push('');
      lines.push('## 最近热点（全局）');
      for (const ev of hotEvents) {
        const sum = ev.summary ? ` — ${truncate(ev.summary, 40)}` : '';
        lines.push(`- 事件: ${ev.title}${sum}`);
      }
      for (const ent of hotEntities) {
        const sum = ent.summary ? ` — ${truncate(ent.summary, 40)}` : '';
        lines.push(`- 实体: ${ent.name} [${ent.entityKind}]${sum}`);
      }
    }
  }

  return lines.join('\n').trim();
}

/**
 * 这一轮取得到的那部分图：事件、实体与边各按证据里记的来源会话判，至少一条 takes 过得了的才留，没有证据的不留；人物照留，
 * 连着去掉的事件、实体的边一并去掉。另交回留下的事件、实体各自过得了的证据里最晚的提取时间
 */
function takenGraph(
  snapshot: RelationGraphSnapshot,
  takes: (sourceSessionId: string) => boolean,
): { graph: RelationGraphSnapshot; seenAt: Map<string, number> } {
  const seenAt = new Map<string, number>();
  const dropped = new Set<string>();
  const keep = (node: EventNode | EntityNode) => {
    const at = latestTaken(node.evidence, takes);
    if (at === undefined) dropped.add(node.id);
    else seenAt.set(node.id, at);
    return at !== undefined;
  };
  const events = snapshot.events.filter(keep);
  const entities = snapshot.entities.filter(keep);
  const edges = snapshot.edges.filter(
    e => latestTaken(e.evidence, takes) !== undefined && !edgeEndpoints(e).some(id => dropped.has(id)),
  );
  return { graph: { persons: snapshot.persons, events, entities, edges }, seenAt };
}

/** 过得了的证据里最晚的提取时间；一条都过不了（含没有证据）时为 undefined */
function latestTaken(
  evidence: readonly EvidenceRef[],
  takes: (sourceSessionId: string) => boolean,
): number | undefined {
  let latest: number | undefined;
  for (const { sessionId, extractedAt } of evidence) {
    if (takes(sessionId) && (latest === undefined || extractedAt > latest)) latest = extractedAt;
  }
  return latest;
}

/**
 * 一位主发言者的几个小节（近期事件、人际关系、关注的事物、共现伙伴、同社群活跃成员）；他在关系图里什么都没有时为 undefined。labeled 为真时
 * 各小节标题注明是谁的（这一轮有几个主发言者）
 */
async function personSection(
  service: RelationService,
  graph: RelationGraphSnapshot,
  personId: string,
  cfg: MiddlewareConfig,
  labeled: boolean,
): Promise<string[] | undefined> {
  const subgraph = await service.traverseSubgraph({
    startNodeIds: [personId],
    maxDepth: cfg.maxDepth,
    maxBreadth: cfg.maxBreadth,
    _snapshot: graph,
  });

  const self = subgraph.persons.find(p => p.id === personId);
  if (!self && subgraph.events.length === 0) return undefined;

  const personById = new Map(subgraph.persons.map(p => [p.id, p]));
  const entityById = new Map(subgraph.entities.map(e => [e.id, e]));
  const eventById = new Map(subgraph.events.map(e => [e.id, e]));
  const personEventEdges = subgraph.edges.filter((e): e is PersonEventEdge => e.kind === 'person-event');
  const personPersonEdges = subgraph.edges.filter((e): e is PersonPersonEdge => e.kind === 'person-person');
  const personEntityEdges = subgraph.edges.filter((e): e is PersonEntityEdge => e.kind === 'person-entity');
  const eventEventEdges = subgraph.edges.filter((e): e is EventEventEdge => e.kind === 'event-event');

  // 自己参与的事件（用于"近期事件"小节）
  const selfEventEdges = personEventEdges.filter(e => e.fromPersonId === personId);
  const selfEventIds = new Set(selfEventEdges.map(e => e.toEventId));
  const selfEvents = subgraph.events.filter(e => selfEventIds.has(e.id));

  // 自己的人-人边
  const selfPpEdges = personPersonEdges.filter(e => e.fromPersonId === personId || e.toPersonId === personId);

  // 自己的人-实体边
  const selfPentEdges = personEntityEdges.filter(e => e.fromPersonId === personId);

  // 同社群活跃成员（社群标签与 PageRank 由按配额清理按全图写进节点；人照留）
  const community = await service.getCommunityPeers(personId, 5, graph);

  if (selfEvents.length === 0 && selfPpEdges.length === 0 && selfPentEdges.length === 0 && community.peers.length === 0)
    return undefined;

  /** 各小节的标题：几个主发言者时注明是谁的 */
  const who = labeled ? displayLabel(self, personId) : undefined;
  const heading = (name: string) => (who ? `## ${name}（${who}）` : `## ${name}`);
  const lines: string[] = [];

  // ---- 近期事件（含其他参与者） ----
  if (selfEvents.length > 0) {
    const roleByEventId = new Map<string, PersonEventEdge>();
    for (const e of selfEventEdges) {
      const prev = roleByEventId.get(e.toEventId);
      if (!prev || e.lastReinforcedAt > prev.lastReinforcedAt) roleByEventId.set(e.toEventId, e);
    }
    const sortedEvents = [...selfEvents].sort((a, b) => b.lastMentionedAt - a.lastMentionedAt).slice(0, cfg.maxEvents);

    lines.push(heading('近期参与的事件'));
    for (const ev of sortedEvents) {
      const r = roleByEventId.get(ev.id);
      const role = r?.role ?? 'participant';
      const sentiment = r?.sentiment ? ` / ${r.sentiment}` : '';
      const category = ev.category ? ` [${ev.category}]` : '';
      const summary = ev.summary ? `：${truncate(ev.summary, 60)}` : '';
      const tier = quickTier(ev.lastPageRank, ev.lastPageRankAt, ev.weight, ev.lastReinforcedAt);
      const tierTag = tierToTag(tier);
      const aliasTag = ev.aliases && ev.aliases.length > 0 ? `（别名: ${ev.aliases.slice(0, 2).join('/')}）` : '';
      lines.push(`- ${ev.title}${aliasTag}${category}${tierTag} — ${role}${sentiment}${summary}`);
      // 其他参与者
      const others = personEventEdges
        .filter(e => e.toEventId === ev.id && e.fromPersonId !== personId)
        .sort((a, b) => b.weight - a.weight);
      if (others.length > 0) {
        const visible = others.slice(0, cfg.maxParticipantsPerEvent);
        const overflow = others.length - visible.length;
        const parts = visible.map(e => {
          const p = personById.get(e.fromPersonId);
          const label = displayLabel(p, e.fromPersonId);
          const s = e.sentiment ? `${shortSentiment(e.sentiment)}` : '';
          return `${label}(${e.role}${s ? `,${s}` : ''})`;
        });
        const tail = overflow > 0 ? ` +${overflow} 人` : '';
        lines.push(`  └ 参与者: ${parts.join(', ')}${tail}`);
      }
      // Hub 事件：该事件 part-of 一个 global hub → 暴露 hub 与其他兄弟子事件
      const partOfEdges = eventEventEdges.filter(e => e.fromEventId === ev.id && e.relationType === 'part-of');
      for (const pe of partOfEdges) {
        const hub = eventById.get(pe.toEventId);
        if (!hub || hub.sessionScope !== 'global') continue;
        const siblings = eventEventEdges
          .filter(e => e.toEventId === hub.id && e.relationType === 'part-of' && e.fromEventId !== ev.id)
          .map(e => eventById.get(e.fromEventId))
          .filter((x): x is EventNode => !!x)
          .slice(0, 3);
        const siblingTxt = siblings.length > 0 ? `；兄弟会话事件: ${siblings.map(s => s.title).join('、')}` : '';
        lines.push(`  └ 所属跨会话话题: ${hub.title}${siblingTxt}`);
      }
    }
    lines.push('');
  }

  // ---- 直接人际关系 ----
  if (selfPpEdges.length > 0) {
    const sorted = [...selfPpEdges].sort((a, b) => b.weight - a.weight).slice(0, cfg.maxRelations);
    lines.push(heading('与其他人的关系'));
    for (const edge of sorted) {
      const otherId = edge.fromPersonId === personId ? edge.toPersonId : edge.fromPersonId;
      const other = personById.get(otherId);
      const label = displayLabel(other, otherId);
      const otherTier = other
        ? quickTier(other.lastPageRank, other.lastPageRankAt, undefined, other.lastSeenAt)
        : 'normal';
      lines.push(`- ${formatDirection(edge, personId)} ${edge.relationType} → ${label}${tierToTag(otherTier)}`);
    }
    lines.push('');
  }

  // ---- 关注/合作的事物实体 ----
  if (selfPentEdges.length > 0) {
    const sorted = [...selfPentEdges].sort((a, b) => b.weight - a.weight).slice(0, cfg.maxRelations);
    lines.push(heading('关注/参与的事物'));
    for (const edge of sorted) {
      const ent = entityById.get(edge.toEntityId);
      if (!ent) continue;
      const s = edge.sentiment ? ` / ${edge.sentiment}` : '';
      const tier = quickTier(ent.lastPageRank, ent.lastPageRankAt, ent.weight, ent.lastReinforcedAt);
      const aliasTag = ent.aliases && ent.aliases.length > 0 ? `（别名: ${ent.aliases.slice(0, 2).join('/')}）` : '';
      lines.push(`- ${ent.name}${aliasTag} [${ent.entityKind}]${tierToTag(tier)} — ${edge.role}${s}`);
    }
    lines.push('');
  }

  // ---- 高频共现伙伴（基于事件桥的隐式二跳） ----
  if (cfg.maxCooccurrencePartners > 0) {
    const cooccurrence = new Map<string, { count: number; lastTs: number; eventTitles: string[] }>();
    const directRelated = new Set<string>(
      selfPpEdges.map(e => (e.fromPersonId === personId ? e.toPersonId : e.fromPersonId)),
    );
    for (const ev of selfEvents) {
      const others = personEventEdges.filter(e => e.toEventId === ev.id && e.fromPersonId !== personId);
      for (const e of others) {
        if (directRelated.has(e.fromPersonId)) continue; // 直接关系已覆盖，不重复列
        const c = cooccurrence.get(e.fromPersonId) ?? { count: 0, lastTs: 0, eventTitles: [] };
        c.count++;
        c.lastTs = Math.max(c.lastTs, e.lastReinforcedAt);
        const title = eventById.get(ev.id)?.title;
        if (title && !c.eventTitles.includes(title)) c.eventTitles.push(title);
        cooccurrence.set(e.fromPersonId, c);
      }
    }
    const ranked = [...cooccurrence.entries()]
      .filter(([, v]) => v.count >= 2)
      .sort((a, b) => b[1].count - a[1].count || b[1].lastTs - a[1].lastTs)
      .slice(0, cfg.maxCooccurrencePartners);
    if (ranked.length > 0) {
      lines.push(heading('高频共现伙伴（基于事件，非直接声明的关系）'));
      for (const [otherId, v] of ranked) {
        const label = displayLabel(personById.get(otherId), otherId);
        const sampleTitles = v.eventTitles.slice(0, 2).join('、');
        // 共同关注的实体：自己 & 对方都 person-entity 指向的实体（除去 mentioned 仅提及）
        const selfEntIds = new Set(
          personEntityEdges.filter(e => e.fromPersonId === personId && e.role !== 'mentioned').map(e => e.toEntityId),
        );
        const sharedEntities = personEntityEdges
          .filter(e => e.fromPersonId === otherId && e.role !== 'mentioned' && selfEntIds.has(e.toEntityId))
          .map(e => entityById.get(e.toEntityId))
          .filter((x): x is EntityNode => !!x)
          .slice(0, 3);
        const sharedTxt = sharedEntities.length > 0 ? `；共同关注: ${sharedEntities.map(s => s.name).join('、')}` : '';
        lines.push(`- ${label} 共现 ${v.count} 次（如：${sampleTitles}）${sharedTxt}`);
      }
    }
  }

  // ---- 同社群活跃成员 ----
  if (community.peers.length > 0) {
    lines.push(heading('同社群活跃成员'));
    lines.push(`- 共 ${community.communitySize} 人：${community.peers.map(p => p.displayName).join('、')}`);
  }

  return lines;
}

function formatDirection(edge: PersonPersonEdge, self: string): string {
  if (!edge.directed) return '↔';
  if (edge.fromPersonId === self) return '→';
  return '←';
}

function displayLabel(person: PersonNode | undefined, fallbackId: string): string {
  const base = person?.displayName
    ? `${person.displayName}(${person.userId})`
    : (parseIdentityKey(fallbackId)?.userId ?? fallbackId);
  return base;
}

/**
 * 中间件本地快速分级（不调 service.computeNodeScore 避免 O(N) 全图扫描）。
 *
 * 启发式：优先看 lastPageRank（如果 PR 计算过），否则用 weight + 最近活跃度兜底。
 * 只返 'core' / 'active'，'normal' 与 'edge' 都返 'normal'——middleware 标签只标"亮点"，避免冗杂。
 */
function quickTier(
  lastPageRank: number | undefined,
  lastPageRankAt: number | undefined,
  weight: number | undefined,
  lastActiveAt: number | undefined,
): 'core' | 'active' | 'normal' {
  const prFresh = (lastPageRankAt ?? 0) > 0;
  const pr = lastPageRank ?? 0;
  const w = weight ?? 0;
  const daysSince = lastActiveAt ? Math.max(0, (Date.now() - lastActiveAt) / 86400_000) : Number.POSITIVE_INFINITY;
  const recent = Number.isFinite(daysSince) && daysSince <= 7;
  if (prFresh && pr >= 0.05) return 'core';
  if (w >= 0.8) return 'core';
  if (prFresh && pr >= 0.02) return 'active';
  if (w >= 0.5 && recent) return 'active';
  return 'normal';
}

function tierToTag(tier: 'core' | 'active' | 'normal'): string {
  if (tier === 'core') return ' [核心]';
  if (tier === 'active') return ' [活跃]';
  return '';
}

function shortSentiment(s: string): string {
  if (s === 'positive') return '+';
  if (s === 'negative') return '-';
  if (s === 'neutral') return '~';
  return s;
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}
