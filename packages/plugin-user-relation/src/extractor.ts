/**
 * RelationExtractor —— 监听入站已归档事件，每个会话每满 `triggerEveryNMessages` 条真人入站提取一次，写关系图。
 * 受众只有 owner 的会话（构造时给的 extractsIn 判否的）不计数、不提取。
 *
 * - 一批：会话里每满 N 条入站记一批，批尾取这 N 条里最大的时间戳（识别完才补发事件的那一句，时间戳早于它之后到的话）
 * - 提取窗口：上一批之后到这一批批尾为止的全部对话（真人的发言、她的可见回复与平台通知，压缩归档过的也算），开头带上一批末尾
 *   两条只作上文。按时间往后读（api-memory 的 readSince），工具记录、指令回复与带来源的消息不算
 * - 同一会话同时只跑一次提取：在跑时满的批等它跑完立刻补，补的那次一直读到最新的批尾
 * - 失败（模型调用出错、重试后仍不是合法的 JSON）的一批留到下一批一起提取；攒过两批时丢掉最早的一批并告警
 *
 * LLM 集成：用 `resolveLLMModel(llm, cfg.extractionModel)` 拿模型 entry；
 * cfg.extractionModel 为空时退化到 llm 服务的当前胜者。
 */

import type { Events } from '@aalis/api-events';
import { type ChatResponse, LLMCapabilities, type LLMModel, type ModelRef, resolveLLMModel } from '@aalis/api-llm';
import { type MemoryService, readSince, visibleText } from '@aalis/api-memory';
import type { PersonaService } from '@aalis/api-persona';
import type { LifecycleCap, Logger, ServiceSelection } from '@aalis/core';
import type { Message } from '@aalis/schema-message';
import {
  getSenderLabel,
  identityKey,
  isDialogue,
  isPersonSpeech,
  labelName,
  oneLine,
  WellKnownMetadataKeys,
} from '@aalis/schema-message';
import { hasSeveralJsonObjects, parseLLMJsonObject } from '@aalis/util-json-repair';
import { type RelationService, timeSlice } from './service.js';
import type {
  EntityNode,
  EventNode,
  EvidenceRef,
  PersonEntityRole,
  PersonEventRole,
  PersonHierarchy,
  PersonNode,
  RelationEdge,
  RelationGraphSnapshot,
} from './types.js';
import {
  EntityKinds,
  EventCategories,
  PersonEventRoles,
  PersonHierarchyValues,
  RecommendedEntityEntityRelationTypes,
  RecommendedEventEntityRelationTypes,
  RecommendedEventEventRelationTypes,
  RecommendedPersonEntityRoles,
  RecommendedPersonRelationTypes,
  Sentiments,
} from './types.js';
import {
  buildEvictQuota,
  type EvictionConfig,
  edgeReferences,
  hasGraphQuota,
  indexNodes,
  normalizeName,
  normalizeRelationType,
  stringifyErr,
  stringList,
} from './utils.js';

export interface ExtractorConfig extends EvictionConfig {
  triggerEveryNMessages: number;
  /** 提取时把"最近 N 天的活跃事件"作为候选清单交给 LLM 复用 */
  candidateEventDays: number;
  candidateEventLimit: number;
  /** 提取时，对窗口内每位已知发言人附带其 1 跳邻居子图（已关联的事件/实体/人际关系，按权重降序），上限条数。0=关闭 */
  senderNeighborhoodEdgeLimit: number;
  /** LLM model 引用；为空走默认 'llm' service */
  extractionModel?: ModelRef;
  /** 严格自证：人际边的引文必须出自发起人本人的一条证据消息 */
  strictSelfAssertion: boolean;
  /** 自动老化：每次写入完成后扫一遍并按 quota 删除（profile 风格，不开调度器）。默认 true。 */
  evictionEnabled: boolean;
  /**
   * 超配额（isOverQuota）触发淘汰前先运行一次 consolidate（去重/整理/层级推断）。默认 true。
   */
  consolidateAfterEviction: boolean;
  /** consolidation 使用的 LLM 模型（可选；为空时整理只统计别名与层级候选、不改图） */
  consolidateLLMModelRef?: ModelRef;
  /** consolidation 是否自动合并别名（对应 consolidate({ autoLink }) 参数）；名字包含的层级边不看它 */
  consolidateAutoLink: boolean;
  /** 宽召回阶段双方低权 entity 是否跳过 LLM 核验 */
  consolidateSkipLowScorePairs: boolean;
  /** 低权阈值（compositeScore < 该值视为低权） */
  consolidateLowScoreThreshold: number;
  /** debug 日志 */
  debug: boolean;
}

/** 配置表与直接构造提取器共用的必填字段默认值。 */
export const EXTRACTOR_CONFIG_DEFAULTS = {
  triggerEveryNMessages: 20,
  candidateEventDays: 7,
  candidateEventLimit: 20,
  senderNeighborhoodEdgeLimit: 8,
  strictSelfAssertion: true,
  evictionEnabled: true,
  maxPersons: 1500,
  maxEvents: 2500,
  maxEntities: 1500,
  maxEdges: 10000,
  pagerankDamping: 0.85,
  pagerankIterations: 20,
  pagerankEpsilon: 1e-4,
  evictHysteresisPct: 0.2,
  evictTargetPct: 0.8,
  weightDecayHalfLifeDays: 180,
  weightDecayFloor: 0.3,
  communityAlgorithm: 'louvain',
  consolidateAfterEviction: true,
  consolidateAutoLink: false,
  consolidateSkipLowScorePairs: true,
  consolidateLowScoreThreshold: 0.2,
  debug: false,
} as const satisfies ExtractorConfig;

/** 单个候选人 1 跳邻居子图视图（已按 weight 降序截断）。 */
interface SenderNeighborhood {
  personId: string;
  nickname?: string;
  edges: RelationEdge[];
  eventById: Map<string, EventNode>;
  entityById: Map<string, EntityNode>;
  personById: Map<string, PersonNode>;
}

interface ExtractedEvidence {
  messageIds?: string[];
  quote?: string;
}
interface ExtractedRole {
  personPlatform: string;
  personUserId: string;
  role: string;
  sentiment?: string;
  description?: string;
  evidence?: ExtractedEvidence;
}
interface LLMExtraction {
  persons?: Array<{ platform: string; userId: string; displayName?: string }>;
  events?: Array<{
    refKey: string;
    existingEventId?: string | null;
    title: string;
    summary?: string;
    category?: string;
    evidence?: ExtractedEvidence;
  }>;
  entities?: Array<{
    refKey: string;
    existingEntityId?: string | null;
    name: string;
    aliases?: string[];
    summary?: string;
    entityKind?: string;
    evidence?: ExtractedEvidence;
  }>;
  personEventEdges?: Array<ExtractedRole & { eventRefKey: string }>;
  personEntityEdges?: Array<ExtractedRole & { entityRefKey: string }>;
  personPersonEdges?: Array<{
    fromPlatform: string;
    fromUserId: string;
    toPlatform: string;
    toUserId: string;
    relationType: string;
    directed?: boolean;
    /** 从 from 视角看 to 的层级：superior=对方更高(对方是师/上级), peer, subordinate=对方更低, unknown */
    hierarchy?: PersonHierarchy;
    description?: string;
    evidence?: ExtractedEvidence;
  }>;
  eventEventEdges?: Array<{
    fromEventRefKey: string;
    toEventRefKey: string;
    relationType: string;
    directed?: boolean;
    description?: string;
    evidence?: ExtractedEvidence;
  }>;
  eventEntityEdges?: Array<{
    eventRefKey: string;
    entityRefKey: string;
    relationType: string;
    description?: string;
    evidence?: ExtractedEvidence;
  }>;
  entityEntityEdges?: Array<{
    fromEntityRefKey: string;
    toEntityRefKey: string;
    relationType: string;
    directed?: boolean;
    description?: string;
    evidence?: ExtractedEvidence;
  }>;
}

/** 人物之间的别名关系词（规整后）：提取时不落库 */
const PERSON_ALIAS_RELATIONS = new Set(['is-alias-of', 'alt-account-of']);

/** 人设服务不在、或卡没取名时，提取提示里对机器人的称呼 */
const BOT_FALLBACK_NAME = '机器人';

/** 攒着没提取成的批最多留两批，再多就丢掉最早的一批：模型长时间不可用时，窗口与提示不会无限变长 */
const MAX_PENDING_BATCHES = 2;

/** 提取窗口开头带的上一批末尾的对话条数，只作上文 */
const LEAD_MESSAGES = 2;

/** 一个会话的提取进度 */
interface SessionBatches {
  /** 下一次提取的窗口从这个时间戳起 */
  since: number;
  firstBatch: boolean;
  /** 满了还没提取成的各批的批尾（批里最大的时间戳），按到的先后 */
  ends: number[];
  /** 正在攒的这一批已有几条、其中最大的时间戳 */
  count: number;
  batchMax: number;
  /** 提取在跑时又满了一批：跑完立刻补 */
  fresh: boolean;
  running: boolean;
}

/** RelationExtractor 用到的能力 */
interface ExtractorCaps {
  events: ServiceSelection<Events>;
  logger: ServiceSelection<Logger>;
  llm: ServiceSelection<LLMModel>;
  /** 提取提示里机器人的称呼取人设名；缺席时用中性称呼 */
  persona: ServiceSelection<PersonaService>;
  /** 本插件这次激活：提取的模型调用接它的中止信号，停用、停机时随之停下 */
  lifecycle: ServiceSelection<LifecycleCap>;
}

// 与按名创建的判定一致，规整后为空的名字不参与匹配。
function nodeNameKey(scope: string, name: string, refKey: string) {
  const normalized = normalizeName(name);
  return normalized ? JSON.stringify([scope, normalized]) : `ref:${refKey}`;
}

// 按编号复用的节点以编号为准。按名字创建的节点按服务的去重规则归组。
// 两种引用混用且主名相交时，查明按名字创建会命中哪个编号，避免把同名的不同节点当成一个。
async function groupReferences<T extends { refKey: string; id?: string; nameKey: string }>(
  rows: T[],
  findByName: (row: T) => Promise<{ id: string } | undefined>,
) {
  const byName = new Map<string, string | null>();
  for (const row of rows) if (row.id) byName.set(row.nameKey, null);
  const groups = new Map<string, T[]>();
  const refs = new Map<string, T[]>();
  for (const row of rows) {
    let key = row.id ? `id:${row.id}` : byName.get(row.nameKey);
    if (key === null) {
      const node = await findByName(row);
      key = node ? `id:${node.id}` : row.nameKey;
      byName.set(row.nameKey, key);
    }
    key ??= row.nameKey;
    let group = groups.get(key);
    if (!group) {
      group = [];
      groups.set(key, group);
    }
    group.push(row);
    refs.set(row.refKey, group);
  }
  return { groups: groups.values(), refs };
}

export class RelationExtractor {
  private readonly sessions = new Map<string, SessionBatches>();
  /** 在途的提取（连同其后的淘汰前整理与老化）：本插件关闭时清理等它们落定 */
  private readonly running = new Set<Promise<void>>();
  /** 提取之后的维护（孤儿清理，或整理与淘汰）在跑：整张图同一时刻只跑一份 */
  private maintaining = false;
  /** 上一次提取取不到模型：连着取不到的只告警第一次 */
  private modelMissing = false;

  /** extractsIn：这个会话提不提取（受众只有 owner 的会话不提取，由插件按房间类别判） */
  constructor(
    private readonly caps: ExtractorCaps,
    private readonly service: RelationService,
    private readonly cfg: ExtractorConfig,
    private readonly extractsIn: (sessionId: string) => boolean,
  ) {}

  start(): void {
    this.caps.events.use.on('session:deleted', id => {
      this.sessions.delete(id);
    });
    this.caps.events.use.on('inbound:message:archived', ({ sessionId, incoming, archivedMessage }) => {
      // 只算真人的话，与用户档案同一判据（有账号且不带来源）：宿主通知与别的带来源的注入不是谁在会话里说话，不计数，
      // 子会话就不会凭任务消息提取、建出 parent:<父会话> 这个「人」
      if (!incoming.userId || incoming.source) return;
      if (!this.extractsIn(sessionId)) return;
      const ts = archivedMessage.timestamp;
      let batches = this.sessions.get(sessionId);
      if (!batches) {
        batches = { since: ts, firstBatch: true, ends: [], count: 0, batchMax: 0, fresh: false, running: false };
        this.sessions.set(sessionId, batches);
      }
      // 首批取最早的归档时间。之后以已处理的窗口为准，迟到的归档事件不能回退下界。
      if (batches.firstBatch) batches.since = Math.min(batches.since, ts);
      batches.count += 1;
      // 批尾取这一批里最大的时间戳，不取第 N 条自己的：识别完才补发事件的那一句，时间戳早于它之后到的话
      batches.batchMax = Math.max(batches.batchMax, ts);
      if (batches.count < this.cfg.triggerEveryNMessages) return;
      batches.firstBatch = false;
      batches.ends.push(batches.batchMax);
      if (batches.ends.length > MAX_PENDING_BATCHES) {
        batches.since = Math.max(batches.since, (batches.ends.shift() as number) + 1);
        this.caps.logger.use.warn(`[user-relation] 关系图提取攒了两批以上，丢掉最早的一批 (${sessionId})`);
      }

      batches.count = 0;
      batches.batchMax = 0;
      batches.fresh = true;
      if (!batches.running) this.run(sessionId, batches);
    });
  }

  /** 等在途的提取都落定（等待期间开始的也等）：本插件关闭时由清理调 */
  async settled(): Promise<void> {
    while (this.running.size > 0) await Promise.all(this.running);
  }

  /**
   * 提取到最新的批尾。成功的下一次从批尾之后起（同一会话的时间戳是唯一的整数毫秒），
   * 失败的留着、下一批到时一起重跑；跑的时候又满了一批的，跑完立刻补。停用、停机时中止的不算失败、不告警，之后也不再补
   */
  private run(sessionId: string, batches: SessionBatches): void {
    const end = Math.max(...batches.ends);
    batches.fresh = false;
    batches.running = true;
    const { signal } = this.caps.lifecycle.use;
    // 原会话删掉再以同一编号新建时，批次对象也不同。队列里的每次实际写入都要核对。
    const work = this.service
      .withGraph(
        async memory => {
          try {
            const done = await this.extractWindow(memory, sessionId, batches.since, end);
            return done || this.service.cleared;
          } catch (err) {
            if (this.service.cleared) return true;
            if (!signal.aborted) {
              this.caps.logger.use.warn(
                `[user-relation] 提取失败 session=${sessionId}，留到下一批: ${stringifyErr(err)}`,
              );
            }
            return false;
          }
        },
        false,
        () => this.sessions.get(sessionId) !== batches,
      )
      .then(done => {
        if (done) {
          batches.since = Math.max(batches.since, end + 1);
          batches.ends = batches.ends.filter(e => e > end);
        }
        batches.running = false;
        if (this.sessions.get(sessionId) === batches && batches.fresh && batches.ends.length > 0 && !signal.aborted)
          this.run(sessionId, batches);
      });
    this.running.add(work);
    void work.then(() => this.running.delete(work));
  }

  /**
   * 提取一个窗口：时间戳从 since 到 end 的对话，开头带 since 之前的 {@link LEAD_MESSAGES} 条只作上文。交回 true 是这一批提取成了
   * （窗口里没有可提取的内容、没有可用模型或模型明确返回空结果也算）。重试后仍无法通过解析和校验时返回 false。模型调用出错时抛出异常。
   */
  private async extractWindow(memory: MemoryService, sessionId: string, since: number, end: number): Promise<boolean> {
    const read = await readSince(memory, sessionId, { since, lead: LEAD_MESSAGES, keep: isDialogue });
    const history = read.window.filter(m => (m.timestamp ?? 0) <= end);
    const userMsgs = history.filter(m => isPersonSpeech(m) && hasMessageId(m));
    if (userMsgs.length === 0) {
      if (this.cfg.debug) this.caps.logger.use.debug(`[user-relation] ${sessionId} 窗口内无可提取消息`);
      return true;
    }

    const modelEntry = resolveLLMModel(this.caps.llm, this.cfg.extractionModel, [LLMCapabilities.Chat]);
    if (!modelEntry) {
      if (!this.modelMissing) this.caps.logger.use.warn('[user-relation] 没有可用的提取模型，关系图提取跳过');
      this.modelMissing = true;
      return true;
    }
    this.modelMissing = false;

    const platform = inferPlatform(userMsgs);
    // 一次全图读喂候选、邻居与写入守卫的「图里已有的人」。它们之间只有纯函数调用、零写操作，共享同一份快照行为等价；
    // 而单次 listMetadata 在生产图上中位 177ms（3352 文档 / 38.7MB），省一次就是省这么多。
    const snapshot = await this.service.loadAll();
    const { candidateEvents, candidateEntities } = this.pickCandidates(snapshot, userMsgs);
    const senders = collectSenders(userMsgs);
    const { graphPersons, senderNeighbors } = this.pickSenderNeighbors(snapshot, senders);
    // 一次提取的系统提示只写一个名字，按这个会话取
    const botName =
      (this.caps.persona.present ? this.caps.persona.use.getPersonaName({ sessionId, platform }) : '') ||
      BOT_FALLBACK_NAME;
    const promptMessages = buildExtractionPrompt(
      read.lead,
      history,
      senders,
      candidateEvents,
      candidateEntities,
      senderNeighbors,
      { currentSessionId: sessionId, botName },
    );

    const { signal } = this.caps.lifecycle.use;
    const first = await callLLM(modelEntry.use, promptMessages, signal);
    let result = readExtraction(first);
    if (result.kind === 'parse-error') {
      // 向模型说明输出未通过校验的原因，重试一次。
      this.caps.logger.use.warn(
        `[user-relation] LLM 输出${result.why}（model=${modelEntry.id}），尝试重试一次。原文前 200 字：${first.text.slice(0, 200)}`,
      );
      const retryMessages: Message[] = [
        ...promptMessages,
        { role: 'assistant', content: first.text } as Message,
        {
          role: 'user',
          content:
            `你上一条输出${result.why}。` +
            '请只输出**一个**合法的 JSON 对象，第一个字符必须是 `{`、最后一个字符必须是 `}`，' +
            '禁止 ```json 围栏、禁止任何解释、禁止 markdown。如果实在没有可提取的内容，' +
            '就输出 `{"persons":[],"events":[],"entities":[],"personEventEdges":[],"personEntityEdges":[],"personPersonEdges":[],"eventEventEdges":[],"eventEntityEdges":[],"entityEntityEdges":[]}`。',
        } as Message,
      ];
      const retry = await callLLM(modelEntry.use, retryMessages, signal);
      result = readExtraction(retry);
      if (result.kind === 'parse-error') {
        this.caps.logger.use.warn(
          `[user-relation] LLM 重试后输出仍${result.why}（model=${modelEntry.id}），这一批留到下一批。重试原文前 200 字：${retry.text.slice(0, 200)}`,
        );
        return false;
      }
      this.caps.logger.use.debug(`[user-relation] LLM 重试后解析成功（model=${modelEntry.id}）`);
    }
    if (result.kind === 'empty') {
      if (this.cfg.debug) {
        this.caps.logger.use.debug(`[user-relation] ${sessionId} LLM 明确表示本批次无可提取`);
      }
      return true;
    }

    await this.service.withGraph(async () => {
      if (this.service.cleared) return;
      await this.applyExtraction(result.value, {
        sessionId,
        platform,
        history,
        graphPersons,
      });
    }, true);
    // 维护是整张图的事，不跑在这个会话的提取里：会话删掉不让它停在半路，只随清空关系图与本插件停用而停。别的会话提取完起的
    // 那一份没跑完时不再起：同一批候选会各问一遍模型。这一批写下的，那一份淘汰时读得到，赶不上的留给下一次提取
    if (this.service.cleared || !this.cfg.evictionEnabled || this.maintaining) return true;
    this.maintaining = true;
    try {
      await this.service.detached(() => this.maintain());
    } finally {
      this.maintaining = false;
    }
    return true;
  }

  /**
   * 拉取候选事件 / 实体清单（缩短 LLM 上下文，避免重复创建）。
   *
   * **事件**：近 N 天活跃 → 按 lastReinforcedAt desc 取前 `candidateEventLimit`。
   *
   * **实体**：在事件策略基础上再叠加一层"名字命中"召回，解决"窗口里又提了某个老实体（已过 7 天活跃窗口）
   * 而 LLM 看不到候选 → 重新建一份同名 entity 导致重复"的问题：
   * 1. 近 N 天活跃 entity（按 lastReinforcedAt desc，取 `candidateEventLimit * 2`）
   * 2. 在当前消息窗口文本里以子串方式出现 normalize 后 name 或 aliases 的全库 entity（扫描全部实体）。只对 normalize 长度 ≥2 的名字/别名做匹配，避免单字撞名。
   * 两路按 id 去重后总长度截断到 `candidateEventLimit * 4`，避免 token 爆掉。
   * 注：名字命中路径**带 id 一起塞**，保证 LLM 能直接填 `existingEntityId` 复用。
   */
  private pickCandidates(
    snap: RelationGraphSnapshot,
    userMsgs: Message[],
  ): { candidateEvents: EventNode[]; candidateEntities: EntityNode[] } {
    const cutoff = Date.now() - this.cfg.candidateEventDays * 86_400_000;
    const candidateEvents = snap.events
      .filter(e => e.lastReinforcedAt >= cutoff)
      .sort((a, b) => b.lastReinforcedAt - a.lastReinforcedAt)
      .slice(0, this.cfg.candidateEventLimit);

    const recentEntities = snap.entities
      .filter(e => e.lastReinforcedAt >= cutoff)
      .sort((a, b) => b.lastReinforcedAt - a.lastReinforcedAt)
      .slice(0, this.cfg.candidateEventLimit * 2);

    // 名字命中召回：把当前窗口里所有 user 消息文本拼成一段 normalize 后的"窗口文本"，
    // 再对全库 entity 做 substring 命中（防止"老实体超过 7 天活跃窗口"导致 LLM 看不到 → 重复创建）。
    const recentIds = new Set(recentEntities.map(e => e.id));
    const windowText = userMsgs
      .map(m => (typeof m.content === 'string' ? m.content : ''))
      .filter(Boolean)
      .map(t => normalizeName(t))
      .join('\n');
    const nameMatched: EntityNode[] = [];
    if (windowText) {
      for (const e of snap.entities) {
        if (recentIds.has(e.id)) continue;
        const candidates = [e.name, ...(e.aliases ?? [])].map(s => normalizeName(s)).filter(s => s.length >= 2); // 单字撞名风险太大，跳过
        if (candidates.some(k => windowText.includes(k))) {
          nameMatched.push(e);
        }
      }
      // 命中项按 lastReinforcedAt desc 排序，让"近期被强化过"的老节点优先进入候选
      nameMatched.sort((a, b) => b.lastReinforcedAt - a.lastReinforcedAt);
    }

    const merged = [...recentEntities, ...nameMatched].slice(0, this.cfg.candidateEventLimit * 4);
    return { candidateEvents, candidateEntities: merged };
  }

  /**
   * 对窗口内每个已知发言人，拿其 1 跳邻居子图（按 weight 降序，截断到 N 条）。
   * 目的：让 LLM 在「加强已有 vs 新建」判断时手里有真证据，避免反复创建同一人 / 同一兴趣的重复节点。
   * 若 senderNeighborhoodEdgeLimit=0 或某 sender 在图中尚未存在，则跳过该 sender。
   */
  private pickSenderNeighbors(snapshot: RelationGraphSnapshot, senders: Senders) {
    const limit = this.cfg.senderNeighborhoodEdgeLimit;
    const senderNeighbors: SenderNeighborhood[] = [];
    if (!limit || limit <= 0 || !senders.size) {
      return { graphPersons: new Map(snapshot.persons.map(p => [p.id, p])), senderNeighbors };
    }
    const { person: personById, event: eventById, entity: entityById } = indexNodes(snapshot);

    for (const [key, { platform, nickname }] of senders) {
      if (!platform || !personById.has(key)) continue; // 新人 — 无邻居可注入
      const edges = snapshot.edges.filter(e => edgeReferences(e, key, 'person'));
      if (edges.length === 0) continue;
      // 按 weight 降序，取 top N
      const top = edges.sort((a, b) => b.weight - a.weight).slice(0, limit);
      senderNeighbors.push({ personId: key, nickname, edges: top, eventById, entityById, personById });
    }
    return { graphPersons: personById, senderNeighbors };
  }

  /** 把 LLM 输出落到关系图中 */
  private async applyExtraction(
    parsed: LLMExtraction,
    ctxInfo: {
      sessionId: string;
      platform: string;
      /** 这次的窗口（不含只作上文的上一批末尾）：证据认的消息 id、发言的人都只从这里取 */
      history: Message[];
      /** 提取开始时的人物，写回前按建档时刻核对同一账号是否仍是这份档案 */
      graphPersons: Map<string, PersonNode>;
    },
  ): Promise<void> {
    const messages = new Map<string, { sender?: string; content: string; spoken: string }>();
    for (const m of ctxInfo.history) {
      const sid = metaString(m, WellKnownMetadataKeys.MessageId);
      if (!sid) continue;
      const { platform, userId } = senderOf(m);
      const content = visibleText(m);
      const key = WellKnownMetadataKeys.SpokenContent;
      messages.set(sid, {
        sender: m.role === 'user' && userId ? identityKey(platform ?? ctxInfo.platform, userId) : undefined,
        content,
        spoken: Object.hasOwn(m.metadata!, key) ? (metaString(m, key) ?? '') : content,
      });
    }
    const debugSkip = (label: string, reason: string) => {
      this.caps.logger.use.debug(`[user-relation] 丢弃 ${label}: ${reason}`);
    };
    const now = Date.now();
    // ── 写入守卫：人物只认确定的事实——窗口里说话的人（真人，与带账号的她自己）、存档记下的被 @ 的账号（按那条消息的平台）、
    //    本轮快照里图中已有的人。模型凭空写出的人（自指的占位、编的账号、只在别人话里提到名字的人）连同他的边一起丢掉，
    //    不看名字，也不看此刻登记了哪些平台
    const allowedPersons = new Set(ctxInfo.graphPersons.keys());
    // 各人在这批里自己说的、带昵称的最晚一句（窗口按时间升序，后一句盖前一句）：给他写上名字时，名字取这一句的昵称、时间取它的
    // 时间戳，两样出自同一句
    const latestNickname = new Map<string, { nickname: string; at?: number }>();
    for (const m of ctxInfo.history) {
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      const { platform, userId, nickname } = senderOf(m);
      const msgPlatform = platform ?? ctxInfo.platform;
      if (userId) {
        const id = identityKey(msgPlatform, userId);
        allowedPersons.add(id);
        if (nickname) latestNickname.set(id, { nickname, at: m.timestamp });
      }
      for (const mentioned of metaStrings(m, WellKnownMetadataKeys.Mentions)) {
        allowedPersons.add(identityKey(msgPlatform, mentioned));
      }
    }
    // 只重读模型引用过的人，先丢弃指向失效人物的边，再按有效边判断哪些节点需要建。
    const participants = new Set<string>();
    for (const e of [...(parsed.personEventEdges ?? []), ...(parsed.personEntityEdges ?? [])]) {
      participants.add(identityKey(e.personPlatform, e.personUserId));
    }
    for (const e of parsed.personPersonEdges ?? []) {
      participants.add(identityKey(e.fromPlatform, e.fromUserId));
      participants.add(identityKey(e.toPlatform, e.toUserId));
    }
    for (const id of participants) {
      const person = ctxInfo.graphPersons.get(id);
      if (person && !(await this.service.livePerson(person))) allowedPersons.delete(id);
    }
    const isOutsider = (platform?: string, userId?: string): boolean =>
      !platform || !userId || !allowedPersons.has(identityKey(platform, userId));
    // 聚合计数：模型一次输出常含好几个这样的人物与边，逐条记会刷屏，按类型计数、最多 2 个样本记一行 debug
    const dropCounts: Record<string, { count: number; samples: string[] }> = {};
    const dropOutsider = (label: string, pid: string): void => {
      let bucket = dropCounts[label];
      if (!bucket) {
        bucket = { count: 0, samples: [] };
        dropCounts[label] = bucket;
      }
      bucket.count++;
      if (bucket.samples.length < 2) bucket.samples.push(pid);
    };
    const keepPerson = (label: string, platform: string, userId: string) => {
      if (!isOutsider(platform, userId)) return true;
      dropOutsider(label, identityKey(platform, userId));
      return false;
    };
    parsed.persons = parsed.persons?.filter(p => keepPerson('person', p.platform, p.userId));
    parsed.personEventEdges = parsed.personEventEdges?.filter(e =>
      keepPerson('person-event', e.personPlatform, e.personUserId),
    );
    parsed.personEntityEdges = parsed.personEntityEdges?.filter(e =>
      keepPerson('person-entity', e.personPlatform, e.personUserId),
    );
    if (parsed.personPersonEdges?.length) {
      parsed.personPersonEdges = parsed.personPersonEdges.filter(pp => {
        if (isOutsider(pp.fromPlatform, pp.fromUserId) || isOutsider(pp.toPlatform, pp.toUserId)) {
          dropOutsider(
            'person-person',
            `${identityKey(pp.fromPlatform, pp.fromUserId)} ↔ ${identityKey(pp.toPlatform, pp.toUserId)}`,
          );
          return false;
        }
        return true;
      });
    }
    const dropEntries = Object.entries(dropCounts);
    if (dropEntries.length > 0) {
      const total = dropEntries.reduce((s, [, v]) => s + v.count, 0);
      const summary = dropEntries.map(([k, v]) => `${k}×${v.count}`).join(' + ');
      this.caps.logger.use.debug(
        `[user-relation] LLM 输出含 ${total} 个不在窗口与图里的人物，已丢弃 (${summary})。` +
          `典型示例: ${dropEntries
            .flatMap(([k, v]) => v.samples.map(s => `${k}=${s}`))
            .slice(0, 3)
            .join(', ')}`,
      );
    }
    // 人物之间没有别名：两个账号是不是同一个人，凭对话里的一句话判不准，合并又删掉一方、不可逆。模型自创的关系词原样落库，
    // 只删提示里的说法挡不住，规整后是这两个词的人际关系在这里丢掉，也就不算引用了两端的人
    if (parsed.personPersonEdges?.length) {
      const kept = parsed.personPersonEdges.filter(
        pp => !PERSON_ALIAS_RELATIONS.has(normalizeRelationType(pp.relationType)),
      );
      const dropped = parsed.personPersonEdges.length - kept.length;
      if (dropped > 0) this.caps.logger.use.debug(`[user-relation] LLM 输出含 ${dropped} 条人物之间的别名关系，已丢弃`);
      parsed.personPersonEdges = kept;
    }
    // 证据只认本次窗口里的消息。严格自证还要求同一条消息同时匹配发起人和引文。
    const evidenceOf = (raw?: ExtractedEvidence, speaker?: string): EvidenceRef[] => {
      if (!raw) return [];
      const ids = raw.messageIds;
      if (!ids?.length || !ids.every(id => messages.has(id))) return [];
      const quote = raw.quote?.trim();
      if (speaker && !quote) return [];
      if (quote) {
        const normalizedQuote = quote.replace(/\s+/g, '');
        const ok = ids.some(id => {
          const message = messages.get(id)!;
          if (speaker && message.sender !== speaker) return false;
          const text = speaker ? message.spoken : message.content;
          return text.replace(/\s+/g, '').includes(normalizedQuote);
        });
        if (!ok) return [];
      }
      return [{ sessionId: ctxInfo.sessionId, messageIds: ids, quote, extractedAt: now }];
    };

    // 写入队列内先解析编号与名称，失效的编号不能再充当边的端点。
    const eventRows = [];
    for (const e of parsed.events ?? []) {
      const title = e.title.trim();
      if (!e.refKey || !title) continue;
      const existing = e.existingEventId ? await this.service.getEvent(e.existingEventId) : undefined;
      if (e.existingEventId && !existing) continue;
      const local = existing?.sessionScope === ctxInfo.sessionId || existing?.sessionScope === 'global';
      const target = local && this.service.matchNodeName(existing, title) ? existing : undefined;
      eventRows.push({
        ...e,
        title,
        id: target?.id,
        nameKey: nodeNameKey(target?.sessionScope ?? ctxInfo.sessionId, target?.title ?? title, e.refKey),
        category: EventCategories.find(c => c === e.category),
        evidence: evidenceOf(e.evidence),
        relatedId: local && !target ? existing.id : undefined,
      });
    }
    const events = await groupReferences(eventRows, e => this.service.findEventByTitle(e.title, ctxInfo.sessionId));
    const entityRows = [];
    for (const e of parsed.entities ?? []) {
      const name = e.name.trim();
      if (!e.refKey || !name) continue;
      const entityKind = EntityKinds.find(kind => kind === e.entityKind);
      if (!entityKind) {
        debugSkip('entity', `refKey=${e.refKey} 的种类无效`);
        continue;
      }
      const existing = e.existingEntityId ? await this.service.getEntity(e.existingEntityId) : undefined;
      if (e.existingEntityId && !existing) continue;
      const target = existing && this.service.matchNodeName(existing, name) ? existing : undefined;
      entityRows.push({
        ...e,
        name,
        entityKind,
        id: target?.id,
        nameKey: nodeNameKey(target?.entityKind ?? entityKind, target?.name ?? name, e.refKey),
        evidence: evidenceOf(e.evidence),
      });
    }
    const entities = await groupReferences(entityRows, e => this.service.findEntityByKindAndName(e.entityKind, e.name));
    const personEventEdges = (parsed.personEventEdges ?? []).filter(
      (pe): pe is typeof pe & { role: PersonEventRole } => {
        if (events.refs.has(pe.eventRefKey) && PersonEventRoles.some(r => r === pe.role)) return true;
        debugSkip('person-event', '事件引用或角色无效');
        return false;
      },
    );
    const personEntityEdges = (parsed.personEntityEdges ?? []).filter(
      (pe): pe is typeof pe & { role: PersonEntityRole } => {
        if (entities.refs.has(pe.entityRefKey) && RecommendedPersonEntityRoles.some(r => r === pe.role)) return true;
        debugSkip('person-entity', '实体引用或角色无效');
        return false;
      },
    );
    function distinctGroups(refs: ReadonlyMap<string, unknown[]>, from: string, to: string) {
      const a = refs.get(from);
      const b = refs.get(to);
      return a !== undefined && b !== undefined && a !== b;
    }
    const eventEventEdges = (parsed.eventEventEdges ?? []).filter(
      e => e.relationType.trim() && distinctGroups(events.refs, e.fromEventRefKey, e.toEventRefKey),
    );
    const entityEntityEdges = (parsed.entityEntityEdges ?? []).filter(
      e => e.relationType.trim() && distinctGroups(entities.refs, e.fromEntityRefKey, e.toEntityRefKey),
    );
    const eventEntityEdges = (parsed.eventEntityEdges ?? []).filter(
      e => e.relationType.trim() && events.refs.has(e.eventRefKey) && entities.refs.has(e.entityRefKey),
    );

    const names = new Map((parsed.persons ?? []).map(p => [identityKey(p.platform, p.userId), p.displayName]));
    const personPersonEdges = (parsed.personPersonEdges ?? []).flatMap(pp => {
      const from = identityKey(pp.fromPlatform, pp.fromUserId);
      const to = identityKey(pp.toPlatform, pp.toUserId);
      if (!pp.relationType.trim() || from === to) return [];
      const evidence = evidenceOf(pp.evidence, this.cfg.strictSelfAssertion ? from : undefined);
      if (this.cfg.strictSelfAssertion && !evidence.length) {
        this.caps.logger.use.info(
          `[user-relation] 严格自证丢弃 person-person ${names.get(from) || '?'}(${from})→${names.get(to) || '?'}(${to}) ${pp.relationType}，证据中未找到发起方的原话`,
        );
        return [];
      }
      return [{ ...pp, evidence }];
    });

    const referencedEventRefKeys = new Set(personEventEdges.map(e => e.eventRefKey));
    const referencedEntityRefKeys = new Set(personEntityEdges.map(e => e.entityRefKey));
    for (const e of eventEventEdges) referencedEventRefKeys.add(e.fromEventRefKey).add(e.toEventRefKey);
    for (const e of entityEntityEdges) referencedEntityRefKeys.add(e.fromEntityRefKey).add(e.toEntityRefKey);
    for (const e of eventEntityEdges) {
      referencedEventRefKeys.add(e.eventRefKey);
      referencedEntityRefKeys.add(e.entityRefKey);
    }

    // 同一节点在一批里只写一次，保留各引用提供的证据、别名和有效边。
    function observation<T extends { id?: string; summary?: string; evidence: EvidenceRef[] }>(group: T[]) {
      let summary: string | undefined;
      for (const e of group) summary = e.summary ?? summary;
      return { target: group.find(e => e.id) ?? group[0], summary, evidence: group.flatMap(e => e.evidence) };
    }
    // 每写一条读一遍全图，每条之间让出。在写入队列里，别的写入照样排着；停用、停机时照样写完这一批，停在半路会留下没有边的节点
    const breathe = timeSlice(undefined);
    const refToEventId = new Map<string, string>();
    for (const group of events.groups) {
      await breathe();
      if (!group.some(e => e.existingEventId || referencedEventRefKeys.has(e.refKey))) continue;
      const { target, ...fields } = observation(group);
      let category: EventNode['category'];
      for (const e of group) category = e.category ?? category;
      const input = { ...fields, title: target.title, category };
      const node = target.id
        ? await this.service.reinforceEvent(target.id, input)
        : await this.service.createEvent({ ...input, sessionScope: ctxInfo.sessionId });
      if (!node) continue;
      for (const e of group) {
        refToEventId.set(e.refKey, node.id);
        // 本会话或全局的编号指向另一件事时，保留两件事的关联。
        if (e.relatedId) {
          await this.service.addEventEventEdge({
            fromEventId: node.id,
            toEventId: e.relatedId,
            relationType: 'related',
            evidence: e.evidence,
          });
        }
      }
    }

    const refToEntityId = new Map<string, string>();
    for (const group of entities.groups) {
      await breathe();
      if (!group.some(e => e.existingEntityId || referencedEntityRefKeys.has(e.refKey))) continue;
      const { target, ...fields } = observation(group);
      const { name, entityKind } = target;
      const input = {
        name,
        entityKind,
        aliases: group.flatMap(e => e.aliases ?? []),
        ...fields,
      };
      const node = target.id
        ? await this.service.reinforceEntity(target.id, input)
        : await this.service.createEntity(input);
      if (!node) continue;
      for (const e of group) refToEntityId.set(e.refKey, node.id);
    }

    // 另一端落库后再写人物。模型可以漏列人物，同一个人在这批只记一次提及。这批里没说过带昵称的话的人，名字用模型给的、不记时间
    const observed = new Set<string>();
    const observe = async (platform: string, userId: string) => {
      const id = identityKey(platform, userId);
      if (!observed.has(id)) {
        const said = latestNickname.get(id);
        await this.service.observePerson(platform, userId, said?.nickname ?? names.get(id), said?.at);
        observed.add(id);
      }
      return id;
    };
    const roleFields = (edge: ExtractedRole) => ({
      sentiment: Sentiments.find(s => s === edge.sentiment),
      description: edge.description,
      evidence: evidenceOf(edge.evidence),
    });
    for (const pe of personEventEdges) {
      await breathe();
      const eventId = refToEventId.get(pe.eventRefKey);
      if (!eventId) continue;
      await this.service.addPersonEventEdge({
        fromPersonId: await observe(pe.personPlatform, pe.personUserId),
        toEventId: eventId,
        role: pe.role,
        ...roleFields(pe),
      });
    }
    for (const pe of personEntityEdges) {
      await breathe();
      const entityId = refToEntityId.get(pe.entityRefKey);
      if (!entityId) continue;
      await this.service.addPersonEntityEdge({
        fromPersonId: await observe(pe.personPlatform, pe.personUserId),
        toEntityId: entityId,
        role: pe.role,
        ...roleFields(pe),
      });
    }
    for (const pp of personPersonEdges) {
      await breathe();
      await this.service.addPersonPersonEdge({
        fromPersonId: await observe(pp.fromPlatform, pp.fromUserId),
        toPersonId: await observe(pp.toPlatform, pp.toUserId),
        relationType: pp.relationType,
        directed: pp.directed,
        hierarchy: pp.hierarchy,
        description: pp.description,
        evidence: pp.evidence,
      });
    }

    // 合并会删除别名节点，同批中指向它的所有引用随之改指主节点。
    function redirect(refs: Map<string, string>, from: string, to: string) {
      for (const [key, id] of refs) if (id === from) refs.set(key, to);
    }
    for (const ee of eventEventEdges) {
      await breathe();
      const fromId = refToEventId.get(ee.fromEventRefKey);
      const toId = refToEventId.get(ee.toEventRefKey);
      if (!fromId || !toId || fromId === toId) continue;
      const written = await this.service.addEventEventEdge({
        fromEventId: fromId,
        toEventId: toId,
        relationType: ee.relationType,
        directed: ee.directed,
        description: ee.description,
        evidence: evidenceOf(ee.evidence),
      });
      if (written.relationType === 'is-alias-of') redirect(refToEventId, fromId, toId);
    }

    for (const ee of eventEntityEdges) {
      await breathe();
      const eventId = refToEventId.get(ee.eventRefKey);
      const entityId = refToEntityId.get(ee.entityRefKey);
      if (!eventId || !entityId) continue;
      await this.service.addEventEntityEdge({
        fromEventId: eventId,
        toEntityId: entityId,
        relationType: ee.relationType,
        description: ee.description,
        evidence: evidenceOf(ee.evidence),
      });
    }

    for (const ee of entityEntityEdges) {
      await breathe();
      const fromId = refToEntityId.get(ee.fromEntityRefKey);
      const toId = refToEntityId.get(ee.toEntityRefKey);
      if (!fromId || !toId || fromId === toId) continue;
      try {
        const written = await this.service.addEntityEntityEdge({
          fromEntityId: fromId,
          toEntityId: toId,
          relationType: ee.relationType,
          directed: ee.directed,
          description: ee.description,
          evidence: evidenceOf(ee.evidence),
        });
        if (written.relationType === 'is-alias-of') redirect(refToEntityId, fromId, toId);
      } catch (err) {
        debugSkip('entity-entity', stringifyErr(err));
      }
    }

    const persons = observed.size;
    const edges =
      personEventEdges.length +
      personEntityEdges.length +
      personPersonEdges.length +
      eventEventEdges.length +
      eventEntityEdges.length +
      entityEntityEdges.length;
    if (persons || refToEventId.size || refToEntityId.size) {
      this.caps.logger.use.info(
        `[user-relation] 关系图已更新 (session=${ctxInfo.sessionId}): persons=${persons}, events=${refToEventId.size}, entities=${refToEntityId.size}, edges=${edges}`,
      );
    } else if (this.cfg.debug) {
      this.caps.logger.use.debug(`[user-relation] ${ctxInfo.sessionId} 提取完成，本批次无变动`);
    }
  }

  // 整理可能调用模型，建图写完就释放写入队列。
  private async maintain(): Promise<void> {
    if (!hasGraphQuota(this.cfg)) {
      try {
        const orphans = await this.service.pruneOrphans();
        if (
          this.cfg.debug &&
          (orphans.deletedPersons || orphans.deletedEvents || orphans.deletedEntities || orphans.deletedDanglingEdges)
        ) {
          this.caps.logger.use.debug(
            `[user-relation] 自动孤儿清理: persons=${orphans.deletedPersons} events=${orphans.deletedEvents} entities=${orphans.deletedEntities} dangling_edges=${orphans.deletedDanglingEdges}`,
          );
        }
      } catch (err) {
        if (this.cfg.debug) this.caps.logger.use.debug(`[user-relation] 孤儿清理失败: ${stringifyErr(err)}`);
      }
    } else {
      // 节流：仅在达到配额触发线时才走 consolidate → evict 双步。
      // - isOverQuota 与 evictByQuota 共用滞回公式（count >= ceil(cap·(1+hysteresisPct))），
      //   不会和 evict 的内部判定漂移。
      // - 顺序与 /relation maintain 一致：先 consolidate（合并别名/层级/事件去重）→ 再 evict
      //   （在去重后的图上跑 PageRank 淘汰），使 PageRank 入出度更完整、决策更稳。
      // - 配额未超时直接跳过，避免每次提取都跑 PageRank / consolidate。
      const quota = buildEvictQuota(this.cfg);
      let overQuota = false;
      try {
        overQuota = await this.service.isOverQuota(quota);
      } catch (err) {
        if (this.cfg.debug) this.caps.logger.use.debug(`[user-relation] isOverQuota 检查失败: ${stringifyErr(err)}`);
      }
      if (overQuota) {
        if (this.cfg.consolidateAfterEviction) {
          try {
            const cr = await this.service.consolidate({
              autoLink: this.cfg.consolidateAutoLink,
              triggerSource: 'eviction',
              skipLowScorePairs: this.cfg.consolidateSkipLowScorePairs,
              lowScoreThreshold: this.cfg.consolidateLowScoreThreshold,
              ...(this.cfg.consolidateLLMModelRef
                ? {
                    llm: {
                      models: this.caps.llm,
                      modelRef: this.cfg.consolidateLLMModelRef,
                    },
                  }
                : {}),
            });
            if (this.cfg.debug) {
              this.caps.logger.use.debug(
                `[user-relation] 淘汰前 consolidate 完成: 边整理=${cr.eventEdgesNormalized} 层级候选=${cr.entityHierarchyCandidates} 层级边=${cr.entityHierarchyEdgesCreated}`,
              );
            }
          } catch (err) {
            // 停用、停机时中止：整理停在当前这一步，不告警，也不接着淘汰（交给提取入口按中止收尾）
            if (this.caps.lifecycle.use.signal.aborted) throw err;
            this.caps.logger.use.warn(`[user-relation] 淘汰前 consolidate 失败: ${(err as Error).message}`);
          }
        }
        try {
          const evicted = await this.service.evictByQuota(quota);
          if (
            this.cfg.debug &&
            (evicted.deletedPersons || evicted.deletedEvents || evicted.deletedEntities || evicted.deletedEdges)
          ) {
            this.caps.logger.use.debug(
              `[user-relation] 自动老化: 删除 persons=${evicted.deletedPersons} events=${evicted.deletedEvents} entities=${evicted.deletedEntities} edges=${evicted.deletedEdges}`,
            );
          }
        } catch (err) {
          // 停用、停机时没发起的淘汰不是老化失败：不告警，交给提取入口按中止收尾
          if (this.caps.lifecycle.use.signal.aborted) throw err;
          this.caps.logger.use.warn(`[user-relation] 自动老化失败: ${(err as Error).message}`);
        }
      }
    }
  }
}

// ───── helpers ─────

/** 存档元数据里一个键的字符串值；不是字符串的没有 */
function metaString(m: Message, key: string): string | undefined {
  const value = m.metadata?.[key];
  return typeof value === 'string' ? value : undefined;
}

/** 存档元数据里一个键的字符串数组值；不是数组的没有，数组里不是字符串的跳过 */
function metaStrings(m: Message, key: string): string[] {
  const value = m.metadata?.[key];
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/** 说话人：存档元数据里登记的平台、用户 id 与昵称 */
function senderOf(m: Message): { platform?: string; userId?: string; nickname?: string } {
  return {
    platform: metaString(m, WellKnownMetadataKeys.Platform),
    userId: metaString(m, WellKnownMetadataKeys.UserId),
    nickname: metaString(m, WellKnownMetadataKeys.Nickname),
  };
}

function hasMessageId(m: Message): boolean {
  return metaString(m, WellKnownMetadataKeys.MessageId) !== undefined;
}

function inferPlatform(msgs: Message[]): string {
  for (const m of msgs) {
    const p = metaString(m, WellKnownMetadataKeys.Platform);
    if (p) return p;
  }
  return '';
}

/**
 * 渲染对话（经 isDialogue 筛过：真人的发言、她的可见回复与平台通知）为 LLM 可读行：`[mid] (sender) content`；她的消息没有昵称时
 * 写 botName，没有账号时只写名字
 */
function renderHistoryForLLM(history: Message[], botName: string): string {
  const lines: string[] = [];
  for (const m of history) {
    const { userId, nickname } = senderOf(m);
    let sender: string | undefined;
    if (m.role === 'assistant') {
      sender = userId ? getSenderLabel(nickname ?? botName, userId) : botName;
    } else if (m.role === 'notice') {
      sender = '系统通知';
    } else {
      sender = getSenderLabel(nickname ?? '匿名', userId ?? '?');
    }
    const mid = metaString(m, WellKnownMetadataKeys.MessageId) ?? '-';
    lines.push(`[${mid}] (${sender}) ${oneLine(visibleText(m)).slice(0, 400)}`);
  }
  return lines.join('\n');
}

/**
 * 渲染候选实体清单。在普通列表前会**先**列出"同 normalize name 但 kind 不同"的冲突组
 * （⚠ 区块），强制提醒 LLM：要么从冲突候选里挑一项填 existingEntityId 复用、要么
 * 加限定词避免新建出第三份重名异 kind 节点。
 *
 * 解决"同名实体跨 kind 重复"问题（如 topic "三角洲行动" vs work "三角洲行动"）。
 */
function renderEntityCandidates(candidateEntities: EntityNode[]): string {
  if (candidateEntities.length === 0) return '（无）';
  const fmt = (e: EntityNode): string =>
    `- id=${e.id} kind=${e.entityKind} name=${e.name}${e.aliases?.length ? ` aka=${e.aliases.join('|')}` : ''}`;

  // 按 normalize(name) 分组，找出 kind 数 >1 的冲突组
  const byKey = new Map<string, EntityNode[]>();
  for (const e of candidateEntities) {
    const k = normalizeName(e.name);
    if (!k) continue;
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k)?.push(e);
  }
  const collisions: EntityNode[][] = [];
  for (const group of byKey.values()) {
    const kinds = new Set(group.map(e => e.entityKind));
    if (kinds.size > 1) collisions.push(group);
  }

  if (collisions.length === 0) {
    return candidateEntities.map(fmt).join('\n');
  }

  const collisionIds = new Set(collisions.flat().map(e => e.id));
  const sections: string[] = [];
  sections.push(
    '⚠ 同名跨 kind 冲突候选（务必从下方组里挑一项填 existingEntityId 复用，禁止再创建同 normalize-name 的新实体；如新对象与下面任一都不同，请加限定词让 name 明显有别）：',
  );
  for (const group of collisions) {
    for (const e of group) sections.push(fmt(e));
    sections.push(''); // 空行分隔不同冲突组
  }
  const rest = candidateEntities.filter(e => !collisionIds.has(e.id));
  if (rest.length > 0) {
    sections.push('-- 其余候选 --');
    for (const e of rest) sections.push(fmt(e));
  }
  return sections.join('\n');
}

function buildExtractionPrompt(
  lead: Message[],
  history: Message[],
  senders: Senders,
  candidateEvents: EventNode[],
  candidateEntities: EntityNode[],
  senderNeighbors: SenderNeighborhood[],
  opts: { currentSessionId: string; botName: string },
): Message[] {
  const { botName } = opts;
  const rendered = renderHistoryForLLM(history, botName);
  const ownSid = opts.currentSessionId;
  // candidate event 暴露 sessionScope 标签，便于 LLM 决策"reinforce 本会话 / 复用已有的 global 事件 / 新建"：
  // - scope=global → 图里留着的跨会话事件，可按 id 复用强化
  // - scope=other:<sid 简写> → 其他 session 的事件，**禁止**直接 reinforce（不同 sessionScope 不能合并）
  // - scope 与当前 session 相同 → 省略标签（默认即"自家事件"）
  const scopeTag = (e: EventNode): string => {
    const s = e.sessionScope;
    if (!s || s === ownSid) return '';
    if (s === 'global') return ' scope=global';
    return ` scope=other:${s.slice(0, 12)}`;
  };
  const evtList =
    candidateEvents.length === 0
      ? '（无）'
      : candidateEvents.map(e => `- id=${e.id} title=${e.title}${scopeTag(e)}`).join('\n');
  const entList = renderEntityCandidates(candidateEntities);
  const senderList = senders.size
    ? [...senders.values()]
        .map(v => `- platform=${v.platform ?? '?'} userId=${v.userId} nickname=${labelName(v.nickname ?? '')}`)
        .join('\n')
    : '（窗口内未出现可识别的入站用户）';
  const neighborBlock = renderSenderNeighbors(senderNeighbors);
  const system: Message = {
    role: 'system',
    content: [
      `你是 ${botName} 的「社会关系神经」。你的任务是把对话窗口里的事实层信号，沉淀成可被 ${botName} 长期回忆、可被遍历串联的关系图。`,
      '',
      '## 你与 plugin-user-profile 的分工（务必内化）',
      '- **plugin-user-profile（内在画像）**：单人的内在属性 —— 喜好 / 性格 / 技能 / 状态 / 经历 / 单点偏好声明（「我喜欢猫」「我会日语」「我讨厌排队」）。这类信息**不属于关系图**。',
      '- **plugin-user-relation（你自己 / 社会图谱）**：**多个主体之间的可观察连接** —— 谁参与了什么、谁与什么对象有结构性关联、谁与谁互称什么、哪些事件围绕同一对象展开。',
      `- 一句判断：**「这条信息能帮 ${botName} 把人或事件串起来吗？」** 能 → 写图；只描述某个人 → 留给 user-profile。`,
      '',
      '## ⭐ Hub-first 抽取流程（核心方法论，按顺序执行）',
      `关系图的价值在于「实体作为枢纽（hub）让多个事件、多个人围绕它形成可遍历的网络」。一个孤立的事件 + 一个没挂任何边的实体 = ${botName} 失忆。请按以下顺序思考：`,
      '',
      '**第 1 步：扫描所有具名对象 → 抽成 Entity**',
      '  在整个窗口里找出所有反复出现 / 多人提及 / 可被长期关联的具名对象：',
      '  - 作品类（游戏 / 影视 / 书籍 / 番剧 / 漫画 / 关卡 / mod / 副本名）→ entityKind=work',
      '  - 地点类（城市 / 店 / 场馆 / 副本场景）→ entityKind=place',
      '  - 物品类（设备 / 商品 / 道具 / 装备）→ entityKind=thing',
      '  - 话题类（社会议题 / 梗 / 概念 / 项目）→ entityKind=topic',
      '  **即便它只在事件标题里以名词出现，也必须单独抽成 entity**，不要让它「溶解」在事件标题里。',
      '  **主动填 aliases**：若窗口里同一对象出现多种叫法（中文名/英文名/简称/缩写/俗称/书名号包裹与否），把它们全部放进 aliases 数组——这是后端别名合并的关键输入。例：`name="绝航"` `aliases=["Project Juehang","JH","《绝航》"]`。',
      '',
      '**第 2 步：建 Event 时强制做 part-of 挂载**',
      '  若 event.title 中含有任何第 1 步抽出的 entity 名（或其同义词），**必须同时输出一条 eventEntityEdges relationType="part-of"** 把事件挂在 entity 下。',
      '  反面：「打《绝航》」「讨论《绝航》」两个事件如果都不挂 part-of → 绝航这个 entity 被切碎、两个事件成为孤岛、参与/讨论的人无法通过绝航相互发现 → **这是关系图最严重的失效**。',
      '  **part-of 与 about 互斥**：对同一对 (event, entity) 只输出**一条** event-entity 边。若事件围绕该对象展开（讨论/打/玩/合作），优先用 `part-of`；只有当事件只是顺带「提到」而非围绕它时才用 `about`。**不要同时输出两条**（part-of + about），后端会判为重复并合并。',
      '',
      '**第 3 步：积极建立 person-person 边（A 视角的一面之词即可，单向 directed=true）**',
      '  当两人 A、B 都指向同一 entity（如都玩绝航、都在某店打卡）→ 直接输出 A→entity 和 B→entity 两条 personEntityEdge 即可，图层会自动呈现 A↔entity↔B 的二跳连接。',
      '  在此之上，**只要发话人 A 亲口说出他与他人的关系定位，就积极抽 A→对方 的单向边**（B 是否在场 / 是否回应 / 是否同意都不影响），不要因「对方没背书」而吞掉这种 hub-grade 信号：',
      '  - 正向身份：「B 是我朋友 / 兄弟 / CP / 老婆 / 男友 / 师傅 / 同事 / 同学 / 队友」→ A→B directed=true，relationType 取对应词。',
      '  - 负向 / 紧张：「B 跟我闹翻 / B 拉黑我 / 我讨厌 B / B 是我前任」→ A→B directed=true，relationType=hostile / antagonist / rival / ex 等。',
      '  - 仰慕 / 单向情感：「我在追 B / B 是我偶像 / B 让我崇拜」→ A→B directed=true relationType=admirer 等。',
      '  - 层级（同时填 hierarchy）：「B 是我老板 / 老师 / 师傅 / 前辈」→ hierarchy=superior；「B 是我徒弟 / 学生 / 下属」→ subordinate。',
      '  - **关键**：A 提及第三方关系（如「我听说 B 和 C 在一起了」 / 「B 跟 C 同班」）——这是 A 的转述，不要直接输出 B→C 边（会因严格自证丢弃）；可输出 A→B 一条 friend/colleague 表达 A 与 B 的认识关系（如果 A 与 B 本身确有关系陈述），否则跳过该信号。',
      '  - 一句话规则：**只要发话人自己认真说「我和 X 是某关系」就建边，单向、不需双方确认**。',
      '  - **依然要避免的幻觉**：',
      '    - 因为「共同兴趣 / 共同参与同一事件」就脑补 friend → 错。共享兴趣只走 entity 二跳，**不要**伪造身份性 person-person 边。',
      '    - 因为聊天中互相 @ 一两次 / 简单回复就脑补 friend → 错。要走下面的 familiar 行为观察通道，**且阈值很高**。',
      '    - 发话人自己表明不是认真说的（反话、玩笑、说完就否认）却拿这句建边 → 错。这句话不能作为任何 person-person 边的依据，不论类型写成什么（friend、familiar，或玩笑、调侃一类的类型都不行）。拿不准是不是认真的就不建。',
      '',
      '**第 3 步补：familiar 弱关系（行为观察通道，慎用，weight 会比身份关系低）**',
      '  当 A 与 B 在窗口内**有大量直接互动**——必须同时满足：',
      '  (1) 同一窗口内 A、B 直接对话 ≥ 3 轮且**两人都主动说过**话（不是一方喊一方沉默）；',
      '  (2) 互相直呼对方昵称 / @ / 引用回复对方消息至少 2 次；',
      '  (3) 不是命令式 / 工具性互动（不是「@bot 帮我查」「@admin 申请进群」这种）。',
      '  满足时可输出**一条** A→B relationType="familiar" directed=true（A 是互动主导/先发起方）。evidence 必须列举至少 2 条 A 自己发的、能体现互动的消息（严格自证仍生效）。',
      '  **familiar 的目的**：捕捉「这两人是常一起说话的熟人」这种**纯行为观察信号**，不预设关系性质。',
      '  **familiar 的反面清单**（任一命中就不要建）：',
      '  - 仅旁观式同框（都在群里但没对话） → 不建；',
      '  - 单方喊话无回应 → 不建；',
      `  - 与 ${botName} 自己的互动 → 不建；`,
      '  - 已经有更强的关系边（friend / cp / colleague / mentor…）→ 不再加 familiar，避免冗余。',
      '',
      '## 哪些人能写进图（后端按这条核对）',
      '- person 只能是窗口里发言的人（含下面说的带 userId 的 assistant）、窗口消息里被 @ 的人（`<at id="账号">` 里的账号，platform 与那条消息相同），或候选邻居子图里已有的人。其余的人后端一律丢弃，引用他的边也一起丢掉。',
      `- 窗口里 assistant 消息（${botName} 自己）与用户消息同一格式，渲染为 \`(昵称(userId))\`，其中 userId 是 ${botName} 在该平台上真实的账号。这时你**可以**把它当成一个普通 person 抽出来（用真实 personPlatform / personUserId），让 ${botName} 与人的互动也能进入关系图；渲染成 \`(${botName})\`、不带 userId 的行没有账号，**禁止**给它任何 person 字段，也不要自己编 platform 或 userId，这一轮就当 ${botName} 没出现。`,
      '- **绝对禁止使用 `undefined` / `unknown` / `null` / `none` / `n/a` / 空字符串作为 platform 或 userId 的值**（无论是字符串字面量还是 JSON null）。如果你不知道某个 person 的确切 platform/userId，**就不要把这个人写进 persons 数组、也不要在任何边里引用 ta**。宁可漏抽一个人，也不要造伪 id（造了也会被后端丢弃，纯粹浪费 token）。',
      '- 这条规则比 hub-first 优先：宁可少抽，也不要造假 id。',
      '',
      '## 输出格式（严格 JSON）',
      '严格输出**单个 JSON 对象**（不要任何解释文字、不要 ```json 包裹），结构如下：',
      '{',
      '  "persons": [{ "platform": str, "userId": str, "displayName"?: str }],',
      `  "events": [{ "refKey": str, "existingEventId"?: str|null, "title": str(<=30字), "summary"?: str(<=80字), "category"?: "${EventCategories.join('"|"')}", "evidence": { "messageIds": str[], "quote": str } }],`,
      `  "entities": [{ "refKey": str, "existingEntityId"?: str|null, "name": str(<=20字), "aliases"?: str[], "summary"?: str(<=80字), "entityKind": "${EntityKinds.join('"|"')}", "evidence": { "messageIds": str[], "quote": str } }],`,
      `  "personEventEdges": [{ "personPlatform": str, "personUserId": str, "eventRefKey": str, "role": "${PersonEventRoles.join('"|"')}", "sentiment"?: "${Sentiments.join('"|"')}", "description"?: str(<=40字), "evidence": { "messageIds": str[], "quote": str } }],`,
      `  "personEntityEdges": [{ "personPlatform": str, "personUserId": str, "entityRefKey": str, "role": "${RecommendedPersonEntityRoles.join('"|"')}", "sentiment"?: "${Sentiments.join('"|"')}", "description"?: str(<=40字), "evidence": { "messageIds": str[], "quote": str } }],`,
      '  "personPersonEdges": [{ "fromPlatform": str, "fromUserId": str, "toPlatform": str, "toUserId": str, "relationType": str, "directed"?: bool, "hierarchy"?: "superior"|"peer"|"subordinate"|"unknown", "description"?: str(<=40字), "evidence": { "messageIds": str[], "quote": str } }],',
      `  "eventEventEdges": [{ "fromEventRefKey": str, "toEventRefKey": str, "relationType": str(推荐: ${RecommendedEventEventRelationTypes.join(' / ')}), "directed"?: bool, "description"?: str(<=40字), "evidence": { "messageIds": str[], "quote": str } }],`,
      `  "eventEntityEdges": [{ "eventRefKey": str, "entityRefKey": str, "relationType": str(推荐: ${RecommendedEventEntityRelationTypes.join(' / ')}), "description"?: str(<=40字), "evidence": { "messageIds": str[], "quote": str } }],`,
      `  "entityEntityEdges": [{ "fromEntityRefKey": str, "toEntityRefKey": str, "relationType": str(推荐: ${RecommendedEntityEntityRelationTypes.join(' / ')}), "directed"?: bool, "description"?: str(<=40字), "evidence": { "messageIds": str[], "quote": str } }]`,
      '}',
      '',
      '## 关键区别：Event vs Entity（务必正确使用）',
      '- **Event（事件）= 一次性发生的事**：必须有**明确的时间锚点**（昨晚 / 上周 / 刚才 / 某场 / 下周三…）和**可识别的动作或结果**（开黑、争吵、发布、签约、相遇、比赛…）。',
      '- **Entity（实体）= 持续存在的「东西」**：可被多人长期关联。例：游戏《三角洲》、电影《奥本海默》、北京、PS5、某个表情包、某个梗。',
      '- **当多人共享某个对象时，请把它建模为 Entity，让每个人各自通过 personEntityEdge 指向它**；不要把它写进事件标题里。',
      '',
      '## 事件提取（要积极但有据）',
      '- 优先记录：有**可识别动作**（开黑/争吵/比赛/发布/相遇/讨论某话题…）且**多人参与或多条消息支撑**的事。',
      '- 「X 和 Y 讨论 Z」「群里围绕 Z 聊了一阵」这类**多人对话事件**值得记 —— 只要 evidence.messageIds ≥ 2 条且至少 2 人发言，可以建。后端会按 weight 老化，不必过度自我审查。',
      '- 完全单条、零回应的随口提及不建；问候/客套/单字回应不建（见下方负面清单）。',
      '- **事件 category 选择指南（不要全部塞 discussion）**：',
      '  - `collaboration` —— 多人共同推进/参与/约定一件具体行为：开黑、组队、合奏、合写文档、约局、合作直播…（**优先级最高**，只要「多人协作做某事」就用这个）',
      '  - `conflict` —— 争吵 / 对立 / 拉黑 / 退群 / 翻脸 / 公开撕逼 / 互相 diss。',
      '  - `incident` —— 突发负面事件：bug / 事故 / 翻车 / 服务器崩 / 设备坏 / 被骗。',
      '  - `milestone` —— 标志性进展：发布、上线、签约、获奖、毕业、退役、达成成就、生日纪念日。',
      '  - `discussion` —— **后备类别**：单纯围绕某话题「聊一聊、讨论、安利、吐槽、复盘」，没有协作行为/冲突/事故/里程碑。**能选上面四个就不要用 discussion**。把所有事件都标 discussion 会让类别失去区分度。',
      '  - `other` —— 极少用，仅在以上五类都套不上时（如纯仪式性问候活动）才考虑。',
      '- **严禁重复创建同名事件**：在你下笔写 `events` 前，**先逐条扫描「已有候选事件」清单**，若某个新事件的 title 与候选清单中任一项 normalize 后相同（去标点、空白、连接符后字符等价），**必须**用 `existingEventId` 复用旧节点，**绝不能**新建。复用规则：',
      '  - 候选项**无 scope 标签**（即当前 session 自家事件）→ 直接 `existingEventId=<旧 id>`。',
      '  - 候选项标 `scope=global` → 直接 `existingEventId=<旧 id>`。',
      '  - 候选项标 `scope=other:xxx`（其他 session 的同名事件）→ **不要 reinforce**，建本会话自己的新事件即可（后端按会话隔离）。',
      '- **事情有了后续是另一件事**：和好、上线后的成绩、改期、结果出来了，都另建一个 event，**不要**填原来那件的 `existingEventId`（填了会把原来那件冲掉）；用 `eventEventEdges` 从新的连到原来那件：接着发生的用 `follows`，由它引起的用 `caused-by`。原来那件也在 `events` 里列一条：填它的 `existingEventId`，title 照抄候选清单。',
      '- **事件锚定原则（与 hub-first 配合）**：建一个 event 时先问自己——',
      '  - 「它围绕什么具名对象？」→ 有 → 必须按第 1/2 步抽 entity 并输出 part-of 边（首选路径）。',
      '  - 「它是纯人际事件？」（如 A 与 B 吵架/告白/和好/绝交/退群/相遇，无任何具名对象）→ 允许独立 event，但**必须配合至少一条 personEventEdge 把所有相关方挂上 + 一条 personPersonEdge 表达关系性质**（如 conflict/friend/hostile/reconciled）。否则该事件会沦为孤立浮岛。',
      '  - 「围绕对象和人际关系都没有？」→ 不要建 event。',
      '',
      '## ⚠️ 反孤儿节点（强制）',
      '- 每一个你创建的 person / event / entity，**必须至少被一条边引用**（personEvent / eventEvent / eventEntity 或 personEntity / entityEntity / personPerson）。',
      '- 不要写「光杆节点」——若你不打算给它任何边，就**直接从 persons / events / entities 数组里去掉**。提取器会丢弃这种孤立节点，等于白做。',
      '- persons 数组的作用是登记「这一轮你打算与之建立关系的人」，**不是聊天窗口参与者花名册**。窗口里只是旁观的人若没有任何边引用，请不要列出。',
      '- 自检顺序：先列边 → 边中提到哪些 person id / refKey → 只把这些 person / refKey 写进 persons / events / entities。',
      '',
      '- **以下情况不要建 event**（负面清单）：',
      '  - 纯言语声明（无行为支撑）：「我喜欢 X / 我讨厌 Y / 我有 Z / 我会 W」——若 evidence 中**仅有声明性表态，没有行为事实**（参与时长 / 制作 / 购买 / 直播 / 规律互动…），则这是画像属性，由 plugin-user-profile 处理；**也不要建 event**。person-entity 边同理：单句声明不建，详见下方「person-entity 门槛」。',
      '  - 元对话/元请求：「帮我记一下…」「测试一下你的关系系统」「这是我」——对工具的指令不是世界中发生的事，**不要建 event**。',
      '  - 问候/客套/无信息内容：「在吗」「早」「哈哈」「ok」——什么都不建。',
      '- **event.title 命名原则（强制）**：',
      '  - **禁止**以「关于…的讨论/互动/调侃/分享/感叹/交流」等句型作 title —— 这类写法是话题标签，不是事件描述，让 consolidate 无法区分不同的事，并产生大量无效 LLM 调用。',
      '  - **同样禁止以「讨论/聊/分享/关于」开头**（实测近六成事件都叫「讨论X…」，模板化开头让事件名彼此难区分）。把内容本体放最前：「讨论AWM皮肤价格与获取」→「AWM皮肤价格与获取咨询」；「讨论主世界飞行风险」→「Minecraft 主世界飞行风险争论」。',
      '  - title 要回答三个问题：**发生了什么具体的事？** / **主要涉及哪些对象（人/物/作品）？** / **能和同类事件区分开吗？** 三问都能回答才算合格。',
      '  - 不需要套任何固定格式，用最直接的一句话描述这件事本身即可；加时间锚点（如「5月/周末/昨晚」）可进一步区分同类事件。',
      '  - **category=discussion 是分类标签，不是 title 写法的许可**：即使 category=discussion，title 也要描述这场讨论里具体发生的事，而不是「有一场关于X的讨论」。',
      '  - title ≤30字，并尽量通过 eventEntityEdges part-of 把核心话题实体挂上，让事件可被检索。',
      '',
      '## 正确建模示例',
      '### 示例 1a：纯偏好声明（无行为证据）→ 留给 user-profile，本插件全空',
      "原话：'我喜欢打三角洲，Bob也喜欢'（Alice 单句声明，窗口内无其他行为记录）",
      '✅ 正确输出：persons: [], entities: [], personEntityEdges: []  ← 仅声明性表态，无行为事实；画像属性由 user-profile 处理。',
      '❌ 不要：role="enthusiast"（无行为证据）。若想保留态度信号但已有其他边，在那条边上加 sentiment=positive 即可。',
      '',
      '### 示例 1b：行为性热情 → 建 enthusiast 边（多人共同指向同实体，揭示社会连接）',
      "原话：'Alice 三角洲玩了两年还做了个 mod；Bob 每天晚上直播三角洲'",
      '✅ 正确输出：',
      '  entities: [{ refKey: "e1", name: "三角洲", entityKind: "work" }]',
      '  personEntityEdges: [{ Alice→e1 role=enthusiast sentiment=positive }, { Bob→e1 role=enthusiast sentiment=positive }]',
      '  — 有行为性证据（长期参与 + 创作/直播），且两人共同指向同实体，揭示潜在社会连接。',
      '❌ 不要：仅凭一句「喜欢」建 enthusiast；必须有行为事实支撑。',
      '',
      '### 示例 2：多人共同行为/讨论 → 建 event + part-of entity',
      "原话（多人多轮）：A: '今晚一起打三角洲？' B: '行' A: '我开车' B: 'Bob 你来不？' Bob: '来'",
      '✅ 正确输出：',
      '  entities: [{ refKey: "e1", name: "三角洲", entityKind: "work" }]',
      '  events: [{ refKey: "ev1", title: "约局开黑《三角洲》", category: "collaboration" }]',
      '  personEventEdges: [{ A→ev1 role=initiator }, { B→ev1 role=participant }, { Bob→ev1 role=participant }]',
      '  eventEntityEdges: [{ ev1→e1 relationType="part-of" }]',
      '',
      '### 示例 3：单向 person-person 声明（允许不对等）',
      "原话：A: 'Bob 是我兄弟' （A 自己说；窗口里 Bob 没回应或没否认）",
      '✅ 正确输出：personPersonEdges: [{ A→Bob relationType="friend" directed=true }]  ← 仅 A 的单向声明；不写 Bob→A。',
      '✅ 同理：A: 「我跟 Bob 闹翻了」 → personPersonEdges: [{ A→Bob relationType="hostile" directed=true }]，允许负向且不对等。',
      '',
      '### ⭐ 示例 4：Hub-first（同一实体的不同事件必须共享同一 entity refKey）',
      `场景：一段窗口里 A、B 在「打绝航」；同窗口 C、D 在「讨论绝航的剧情」。这是 ${botName} 最容易失忆的地方。`,
      '❌ **致命错误**（把绝航溶解在事件标题里、不抽 entity / 不挂 part-of）：',
      '  events: [{ refKey: "ev1", title: "打绝航" }, { refKey: "ev2", title: "讨论绝航" }]',
      `  entities: []  ← 错！绝航被切碎，A/B/C/D 无法通过它相互发现，${botName} 看图只能看到两个孤岛。`,
      '✅ 正确：先抽 entity，再让事件挂上去：',
      '  entities: [{ refKey: "e1", name: "绝航", entityKind: "work" }]',
      '  events: [{ refKey: "ev1", title: "开黑《绝航》", category: "collaboration" }, { refKey: "ev2", title: "《绝航》剧情讨论", category: "discussion" }]',
      '  personEventEdges: [{ A→ev1 participant }, { B→ev1 participant }, { C→ev2 participant }, { D→ev2 participant }]',
      '  eventEntityEdges: [{ ev1→e1 part-of }, { ev2→e1 part-of }]  ← **关键**：两个事件共享同一 e1，A/B 和 C/D 通过绝航形成二跳社会连接。',
      '  注意：**不要**额外输出 personPersonEdges 把 A→C 串成 friend（共享兴趣 ≠ 关系，那是幻觉）。让图层自然呈现 A↔e1↔C 即可。',
      '',
      '## 其他规则（违反则该条目会被丢弃）',
      `- 每条 evidence.messageIds 必须从窗口里实际出现的 messageId 中选取，至少 1 个；`,
      `- 每条 evidence.quote 必须是 messageIds 中某条消息内容的原文子串（≤80 字）；`,
      '- 一个 event/entity 可被多人共同关联（输出多条 edge 指向同一 refKey）；',
      '- 一个人可同时参与多个 event/entity；',
      '- personPersonEdge **是单向声明**：只要发话人 A 自己亲口表达了对 B 的关系定位（朋友 / 敌人 / 师傅 / 暗恋 / 讨厌 / CP / 同事…），就可以输出 A→B 一条 directed=true 边，**无需 B 回应或背书**。负面关系（讨厌 / 拉黑 / 仇人）同样适用。',
      '  不要把「参与同一事件」或「共享同一兴趣」误当作朋友关系——必须有明确的身份性陈述（「是我朋友」「跟我闹翻了」「我老婆」…）；',
      `- person-person relationType 优先使用：${RecommendedPersonRelationTypes.join(' / ')}；确无合适词时可自创小写英文短词。`,
      '- **角色单选最强**：同一人对同一 event / entity 只输出**一条最强角色边**。语义包含关系：',
      '  - 人-事件：initiator > participant > target > reporter > witness（参与者已含旁观者，不要又写 participant 又写 witness）；',
      '  - 人-实体：enthusiast > creator > owner > critic > participant > visitor > mentioned。',
      '  - 例外：若同一人对同一事件存在**真正不同性质的角色**（如既是 initiator 又是 target —— 自作自受 / 被自己引发的后果反噬），允许各自输出一条；后端会按规则保留可共存的角色。',
      '- **严格自证（仅 person-person）**：要写 personPersonEdge A→B 时，evidence.messageIds 必须包含至少一条 **A 自己发的消息**（表达对 B 的关系定位）。「A 说 B 是 C 的朋友」不能写成 B→C friend（B 没自己说过）；但可写 A→B/A→C 的相关边。person-event / person-entity 边不再强制自证，evidence 只需能从原文佐证该人参与即可。',
      '- **person-person 视为单向声明**：A→B 总是 directed=true，B 不背书也无妨；如要表达双向关系（互为朋友/互为敌人），必须 B 也在窗口里有相应陈述，各自输出一条 directed=true 边，不要用 directed=false。',
      '- **hierarchy 维度（与 directed 正交）**：当 from 的话语**明确**透露与 to 的高低 / 平级关系时，填 hierarchy 字段（`superior` / `peer` / `subordinate` / `unknown`）。语义统一为「from 视角下 to 处于什么位置」：',
      '  - 「X 是我师傅 / 老板 / 老师 / 老前辈」 → from=X 的说话人，to=X，hierarchy="superior"（对方更高）；',
      '  - 「X 是我徒弟 / 下属 / 小弟」 → hierarchy="subordinate"（对方更低）；',
      '  - 「我跟 X 是同学 / 同事 / 朋友 / 兄弟」 → hierarchy="peer"；',
      '  - 不确定 / 不适用（如 cp、rival、antagonist 这类水平关系或纯情感） → 省略字段或填 "unknown"。',
      '  - **不要靠 relationType 文本去暗示层级**（不要写 "mentor-superior" 这种），把层级正交分离到 hierarchy 字段。',
      '- **person-entity 门槛**（记「结构性连接」，不记「态度声明」）：',
      '  - `participant / owner / creator / visitor / mentioned` —— 行为性角色，有 evidence 支持即可建边；可附加 sentiment 字段表达态度方向。',
      '  - `enthusiast` —— 需要**深度行为性证据**（规律参与 / 制作内容 / 购买 / 直播 / 多人共同指向同一实体揭示社会连接）；单句「我喜欢 X」**不够**，改用 participant + sentiment=positive。',
      '  - `critic` —— 需要**主动行为性批评**（写了评测 / 公开对抗 / 反复表达负面立场）；单次「我不喜欢 / 我讨厌」**不够**，改用 mentioned + sentiment=negative。',
      '  - 若不确定是行为性还是纯声明，**省略该边**，交给 plugin-user-profile。',
      '- ⭐ **角色 / 关系升级（重要：让弱关系跟随新证据成长）**：邻居子图（== 候选人已有 1 跳邻居子图 ==）里的 `role=` / 关系类型代表**当前已有的快照**。如果本轮窗口里观察到**更强的信号**，请直接输出**更强的角色/关系**——后端会用强 role 替换旧 role（person-entity 同对只留最强一条；person-event 按上面「角色单选最强」那条：participant 并入 initiator、witness 并入别的角色，target、reporter 与它们各自保留）：',
      '  - 人-实体升级路径（按强度排序）：`mentioned → visitor → participant → critic → owner → creator → enthusiast`。例：',
      '    - 邻居里有 `entity[e1] 绝航 (work) role=mentioned w=0.1`，本轮 A 又说「我玩绝航玩了两年，还做了个 mod」 → **直接输出** `personEntityEdges: [{ A→e1 role=enthusiast sentiment=positive existingEntityId=e1 }]`（用 existingEntityId 复用同一实体），后端会把 mentioned 升级为 enthusiast。',
      '    - 邻居里有 `role=visitor`，本轮 A 说「我又去了那家店，买了三件」 → 输出 `role=owner` 或 `participant`。',
      '    - 邻居里有 `role=participant`，本轮 A 持续做开发/创作内容 → 输出 `role=creator` 或 `enthusiast`。',
      '  - 人-事件升级路径：`witness / reporter → participant → target → initiator`。例：邻居 `role=witness`，本轮证据显示 A 实际是发起者 → 输出 `role=initiator`。',
      '  - 人-人升级（仅 `familiar` 被视为占位）：邻居里 `person→B "familiar"`，本轮 A 说「B 是我老婆 / 兄弟 / 师傅 / 仇人」 → 输出对应的 friend/cp/mentor/hostile 等**真实关系边**（同时填 hierarchy）。后端会自动废除占位 familiar 边。其他 person-person 关系（friend/colleague/mentor 等）**不互相升级合并**——同一对人可同时是同事+朋友，让两条边并存。',
      '  - **判断依据**：必须有**本轮窗口内的新证据**支撑升级，不能凭空「我觉得应该更强」就升；evidence.messageIds 必须来自本轮新消息。',
      '  - **降级不允许**：本轮没有更强信号时，**不要**主动把已有的强 role 写成弱 role（如把 enthusiast 写成 mentioned）；省略该边即可，后端会照常衰减。',
      '- **event-entity / entity-entity 边不要求严格自证**（无 fromPerson），但仍需 evidence + quote。仅在明显能从原文看出【事件关于/使用 某实体】、【实体 part-of/contains 实体】时才输出。',
      '- **description 字段是可选注释**（≤ 40 字中文/英文），只在 role / relationType 代号不足以表达语义时与以补充（例：「绝巴 part-of 三角洲」可加 description="三角洲的高难度关卡"）。能靠 role/relationType 表达清楚的别冗余加。',
      '- **实体别名（is-alias-of）**：当窗口内同一句或紧邻句出现「A 又叫 / 也叫 / 别名 / 就是 B」等等同表述时：',
      '  - 若 A、B 都是实体 → entityEntityEdges 输出 relationType="is-alias-of"，directed=true。',
      '  - **eventEventEdges 不用 `is-alias-of`**：不同会话里同名的事件（「群A 聊三角洲」vs「群B 聊三角洲」）是**不同事件**，不是别名。',
      '  - 不要直接合并两个 entity 节点，让用户决定是否合并。',
      `- **part-of 强制挂载（hub-first 落地）**：若事件标题中含有任何具名对象（作品 / 游戏 / 地点 / 物品 / 话题 / 关卡 / mod / 比赛名…），**必须**：(1) 把它单独抽成 entity；(2) 同时输出一条 eventEntityEdges relationType="part-of" 把事件挂在该 entity 下。即便该 entity 在本窗口里只出现一次也要抽，因为它可能被未来的其他窗口复用，从而把「打X / 讨论X / 安利X / 吐槽X」等围绕同一对象的事件串成一张可遍历的网。**漏挂 part-of = 制造孤岛 = ${botName} 失忆的最大单一原因**。`,
      '  - 挂载对象必须是**具名专有对象**。裸类目词（「书籍」「图片」「音乐」「游戏」这类无所指的通用名）不建实体也不挂边——「收到书籍」挂在「书籍」下不产生任何可遍历价值，只造 hub 噪音。',
      '- **消息载体不是话题（媒介停用词）**：「表情包 / 梗图 / 截图 / 图片 / 语音 / 视频 / 文件」是消息的**载体**——人人都在发，共同指向它们的连接信息量为零。裸类目词一律不建实体、不建任何边。仅当某个**具体形象**在群里反复出现、被成员指名讨论（如某只被起了名的玩偶/角色）时才按其具体名建实体，且**不要**与「表情包」等类目词建 part-of/层级——具体形象直接作为独立实体存在即可。',
      '- **歧义实体必须带限定词（重要）**：后端按 (entityKind, name) 强制合并同名实体。对于跨作品/跨场景容易撞名的「通用词」——例如「月卡 / 年卡 / 会员 / 公会 / 副本 / 装备 / 皮肤 / boss / npc / 主线 / 支线」等——**name 字段必须带上限定的母实体名**，形如「洛克王国月卡」「原神月卡」「《三角洲》公会」，而不是裸的「月卡」。若上下文无法确定母实体，则宁可不建该实体（建 event 描述即可），避免错误合并到无关游戏。',
      '  - 同理：人物绰号/角色名若可能撞名（如多个作品的「林黛玉」），name 也要带作品限定。',
      '  - 真正全局唯一的专有名词（如「PS5」「北京」「奥本海默」）不需要加限定词。',
      '- **同名跨 kind 必须复用候选（关键反幻觉规则）**：候选实体清单顶部若出现「⚠ 同名跨 kind 冲突候选」区块，意味着库里已存在 normalize 后**同名但 kind 不同**的多份实体（如 topic="三角洲行动" 与 work="三角洲行动" 并存）。处理规则：',
      '  - 你**默认必须**从该冲突组里挑一项填 `existingEntityId` 复用旧节点，并继承其原有 kind（**不要**写新的 kind 试图「覆盖」——后端 reinforceEntity 已禁止改 kind，传入也会被忽略并留 audit 警告）。',
      '  - 若本轮证据确认该对象的真实 kind 与你想用的某项候选不符，**首选**：复用语义更准的那一项（如对象是游戏本体 → 选 work 那一份）。如果冲突组里**没有**真正语义对得上的项，请加限定词写新 name（例如「三角洲行动(梗)」），避免再造一份同 normalize-name 的「第三份重复」。',
      '  - **绝不能**忽略警告直接新建 `existingEntityId=null` 且 normalize(name) 与冲突项相同的新实体。',
      '- existingEventId / existingEntityId：若新条目与候选清单中某项实质相同，请填该 id（让旧节点被强化而非重复创建）；填 existingEventId 时 title 照抄候选清单里那一项。',
      '- 当窗口里没有可靠信号时，对应数组返回空 [] 即可，绝对不要编造。',
      '- **绝不输出裸 `null`、裸字符串或其他非对象 JSON**；完全无可提取时请输出 `{"persons":[],"events":[],"entities":[],"personEventEdges":[],"personEntityEdges":[],"personPersonEdges":[],"eventEventEdges":[],"eventEntityEdges":[],"entityEntityEdges":[]}`。',
    ].join('\n'),
  };
  const user: Message = {
    role: 'user',
    content: [
      '== 窗口内已知参与者 ==',
      senderList,
      '',
      '== 已有候选事件（可被强化复用）==',
      evtList,
      '',
      '== 已有候选实体（可被强化复用）==',
      entList,
      '',
      '== 候选人已有 1 跳邻居子图（按权重降序；用于判断「加强已有 vs 新建」）==',
      neighborBlock,
      '',
      // 上一批末尾几条只给模型接上话头：证据与发言人都只认下面的消息窗口
      ...(lead.length > 0 ? ['== 上一批末尾（只作上文，不据此提取）==', renderHistoryForLLM(lead, botName), ''] : []),
      '== 消息窗口（按时间升序，[mid] = 平台消息 ID）==',
      rendered,
      '',
      '请直接输出 JSON 对象。',
    ].join('\n'),
  };
  return [system, user];
}

type Senders = Map<string, { nickname?: string; platform?: string; userId: string }>;

function collectSenders(userMsgs: Message[]): Senders {
  const seen: Senders = new Map();
  for (const m of userMsgs) {
    const { platform, userId, nickname } = senderOf(m);
    if (!userId) continue;
    const key = identityKey(platform ?? '', userId);
    if (!seen.has(key)) seen.set(key, { nickname, platform, userId });
  }
  return seen;
}

/**
 * 把每个发言人的 1 跳邻居子图渲染成紧凑文本，给 LLM 看：
 *   ## Alice (onebot:1234567)
 *     event[eid] 开黑《三角洲》  role=participant w=0.3
 *     entity[entid] 三角洲 (work)  role=enthusiast w=0.7
 *     person→Bob(onebot:2345678) "friend" w=1.0
 * 没邻居的发言人/新人不渲染。
 */
function renderSenderNeighbors(neighbors: SenderNeighborhood[]): string {
  if (neighbors.length === 0) return '（窗口内发言人均为新人，或邻居子图功能已关闭）';
  const blocks: string[] = [];
  for (const n of neighbors) {
    const lines: string[] = [];
    lines.push(`## ${labelName(n.nickname ?? '匿名')} (${n.personId})`);
    for (const e of n.edges) {
      const w = e.weight.toFixed(1);
      if (e.kind === 'person-event') {
        const ev = n.eventById.get(e.toEventId);
        lines.push(`  event[${e.toEventId}] ${ev?.title ?? '(已删)'}  role=${e.role} w=${w}`);
      } else if (e.kind === 'person-entity') {
        const ent = n.entityById.get(e.toEntityId);
        lines.push(
          `  entity[${e.toEntityId}] ${ent?.name ?? '(已删)'}${ent ? ` (${ent.entityKind})` : ''}  role=${e.role} w=${w}`,
        );
      } else if (e.kind === 'person-person') {
        const otherId = e.fromPersonId === n.personId ? e.toPersonId : e.fromPersonId;
        const other = n.personById.get(otherId);
        const dir = e.fromPersonId === n.personId ? '→' : '←';
        lines.push(`  person${dir}${getSenderLabel(other?.displayName, otherId)} "${e.relationType}" w=${w}`);
      }
    }
    blocks.push(lines.join('\n'));
  }
  return blocks.join('\n');
}

async function callLLM(
  model: LLMModel,
  messages: Message[],
  signal: AbortSignal,
): Promise<{ text: string; finishReason: ChatResponse['finishReason'] }> {
  const resp = await model.chat({
    messages,
    temperature: 0,
    think: model.thinking?.background,
    signal,
  });
  const text = typeof resp.content === 'string' ? resp.content : JSON.stringify(resp.content);
  return { text, finishReason: resp.finishReason };
}

const extractionFields = {
  persons: ['platform', 'userId'],
  events: ['refKey', 'title'],
  entities: ['refKey', 'name'],
  personEventEdges: ['personPlatform', 'personUserId', 'eventRefKey', 'role'],
  personEntityEdges: ['personPlatform', 'personUserId', 'entityRefKey', 'role'],
  personPersonEdges: ['fromPlatform', 'fromUserId', 'toPlatform', 'toUserId', 'relationType'],
  eventEventEdges: ['fromEventRefKey', 'toEventRefKey', 'relationType'],
  eventEntityEdges: ['eventRefKey', 'entityRefKey', 'relationType'],
  entityEntityEdges: ['fromEntityRefKey', 'toEntityRefKey', 'relationType'],
} satisfies Record<keyof LLMExtraction, string[]>;
const sections = Object.keys(extractionFields) as (keyof LLMExtraction)[];

/** 先核完整批次的字段类型，再让写图阶段处理身份、引文和引用关系。 */
function validExtraction(obj: Record<string, unknown>): obj is LLMExtraction & Record<string, unknown> {
  return sections.every(key => {
    const items = obj[key];
    if (items === undefined) return true;
    return (
      Array.isArray(items) &&
      items.every(item => {
        if (!item || typeof item !== 'object' || !extractionFields[key].every(k => typeof item[k] === 'string'))
          return false;
        for (const k of ['displayName', 'summary', 'category', 'entityKind', 'sentiment', 'description']) {
          if (item[k] !== undefined && typeof item[k] !== 'string') return false;
        }
        for (const k of ['existingEventId', 'existingEntityId'])
          if (item[k] != null && typeof item[k] !== 'string') return false;
        if (item.directed !== undefined && typeof item.directed !== 'boolean') return false;
        if (item.hierarchy !== undefined && !PersonHierarchyValues.includes(item.hierarchy)) return false;
        if (item.aliases !== undefined && !stringList(item.aliases)) return false;
        const ev = item.evidence;
        return (
          ev === undefined ||
          (!!ev &&
            typeof ev === 'object' &&
            !Array.isArray(ev) &&
            (ev.quote === undefined || typeof ev.quote === 'string') &&
            (ev.messageIds === undefined || stringList(ev.messageIds)))
        );
      })
    );
  });
}

function readExtraction(reply: {
  text: string;
  finishReason: ChatResponse['finishReason'];
}): { kind: 'ok'; value: LLMExtraction } | { kind: 'empty' } | { kind: 'parse-error'; why: string } {
  if (reply.finishReason === 'length') return { kind: 'parse-error', why: '在长度上限处被截断，不完整' };
  const { parsed } = parseLLMJsonObject(reply.text);
  if (!parsed) return { kind: 'parse-error', why: '不是合法的 JSON 对象' };
  if (hasSeveralJsonObjects(reply.text)) return { kind: 'parse-error', why: '里不止一个 JSON 对象' };
  // 有内容、要提取的各项却一项都没有的不是没有可提取的：顶层写成一条边的数组时，修补库取出的是那条边
  if (Object.keys(parsed).length > 0 && !sections.some(key => Object.hasOwn(parsed, key)))
    return { kind: 'parse-error', why: '里没有要提取的任何一项' };
  if (!validExtraction(parsed)) return { kind: 'parse-error', why: '提取字段类型不正确' };
  for (const [kind, items] of [
    ['事件', parsed.events],
    ['实体', parsed.entities],
  ] as const) {
    const refs = new Set<string>();
    for (const { refKey } of items ?? []) {
      if (refs.has(refKey)) return { kind: 'parse-error', why: `${kind}引用键重复` };
      refs.add(refKey);
    }
  }
  return sections.some(key => parsed[key]?.length) ? { kind: 'ok', value: parsed } : { kind: 'empty' };
}
