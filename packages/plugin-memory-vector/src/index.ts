import type {} from '@aalis/api-agent'; // agent:prompt 贡献点的键类型
import type { OperationPolicy, UserIdentity } from '@aalis/api-authority';
import { contributions } from '@aalis/api-contributions';
import { embedding } from '@aalis/api-embedding';
import { events } from '@aalis/api-events';
import { hooks } from '@aalis/api-hooks';
import { type MemoryService, memory, recentBefore, visibleText } from '@aalis/api-memory';
import type {} from '@aalis/api-message-archive'; // message-archive:written 事件的键类型
import { platform, sessionTypeLabel } from '@aalis/api-platform';
import { accessOf, SESSIONS_PARAM, sessionManager, sessionsToSearch, sessionTreeOf } from '@aalis/api-session-manager';
import { sessionFields } from '@aalis/api-session-settings';
import { tools } from '@aalis/api-tools';
import { type VectorSearchResult, vectorstore } from '@aalis/api-vectorstore';
import type {} from '@aalis/api-webui'; // 加载插件定义的 subsystem 字段声明
import {
  type BoundOf,
  config,
  definePlugin,
  lifecycle,
  logger,
  optional,
  ownHostConfig,
  type ServiceSelection,
} from '@aalis/core';
import { type ConfigOf, defineConfig, parseConfig } from '@aalis/schema-config';
import { TextError, textOf, toSource } from '@aalis/schema-i18n';
import type { Message } from '@aalis/schema-message';
import {
  afterCut,
  archivedLine,
  CONTROL_KINDS,
  DIRECTIVE_KINDS,
  extractMentions,
  isPersonSpeech,
  isVisibleReply,
  labelName,
  placeOf,
  prefixSender,
  recordedStamps,
  settledBefore,
  WellKnownMetadataKeys,
} from '@aalis/schema-message';
import { truncateChars } from '@aalis/util-text-normalize';
import { arrived, createProgress, historyGroups, isTimestamp, PAGE_SIZE } from './progress.js';
import { t } from './texts.js';

// ===== 插件元数据 =====

const configSchema = defineConfig({
  search: {
    label: t('searchLabel'),
    fields: {
      topK: {
        type: 'number',
        label: t('topKLabel'),
        default: 5,
        description: t('topKDescription'),
      },
      timeWeight: {
        type: 'number',
        label: t('timeWeightLabel'),
        default: 0.3,
        description: t('timeWeightDescription'),
      },
      userPriorityBoost: {
        type: 'number',
        label: t('userPriorityBoostLabel'),
        default: 2.0,
        description: t('userPriorityBoostDescription'),
      },
      perItemMaxChars: {
        type: 'number',
        label: t('perItemMaxCharsLabel'),
        default: 0,
        description: t('perItemMaxCharsDescription'),
      },
      minScore: {
        type: 'number',
        label: t('minScoreLabel'),
        default: 0,
        description: t('minScoreDescription'),
      },
    },
  },
  contextExpand: {
    label: t('contextExpandLabel'),
    description: t('contextExpandDescription'),
    fields: {
      window: {
        type: 'number',
        label: t('windowLabel'),
        default: 2,
        min: 0,
        integer: true,
        onInvalid: 'error',
        description: t('windowDescription'),
      },
      crossSession: {
        type: 'boolean',
        onInvalid: 'error',
        label: t('crossSessionLabel'),
        default: true,
        description: t('crossSessionDescription'),
      },
    },
  },
  indexing: {
    label: t('indexingLabel'),
    description: t('indexingDescription'),
    fields: {
      concurrency: {
        type: 'number',
        label: t('concurrencyLabel'),
        default: 10,
        description: t('concurrencyDescription'),
      },
      maxQueueSize: {
        type: 'number',
        label: t('maxQueueSizeLabel'),
        default: 500,
        description: t('maxQueueSizeDescription'),
      },
    },
  },
  recallRoles: {
    type: 'select',
    label: t('recallRolesLabel'),
    default: 'all',
    description: t('recallRolesDescription'),
    options: [
      { label: t('recallRolesAll'), value: 'all' },
      { label: t('recallRolesOthers'), value: 'others-only' },
    ],
  },
  // 按会话字段：被动召回与 memory_recall 取不取别的会话的；坏值原样交来，按关着处理
  crossSessionRecall: {
    type: 'boolean',
    label: t('crossSessionRecallLabel'),
    default: true,
    onInvalid: 'error',
    description: t('crossSessionRecallDescription'),
    session: { prominence: 'advanced' },
  },
});

// ===== 配置 =====

/** 过了准入与所在会话的命中，带时间加权与同用户加权后的终分 */
type RankedHit = VectorSearchResult & { finalScore: number };

/** 历史里有消息的一个位置；waiting 是上面一到就记下、还没定稿的那一条，同一毫秒还有别的时没有 */
interface Place {
  timestamp: number;
  waiting?: Message;
}

/** 一次召回里读到的一个会话的历史。后面都没有消息的位置记成 Infinity */
interface SeenHistory {
  /** 第一条，没有历史、读不出来的是 Infinity，没读过时没有 */
  first?: Place;
  /** 各段：from 起、to 之前没有消息 */
  gaps: { from: number; to: Place }[];
}

/** 一个会话的扩窗取数结果 */
interface PivotWindow {
  /**
   * 各命中点附近读到的可见消息，按时间升序：每个命中点前后各 window 条都在其中且与它连着（不够时到会话的头或尾），
   * 命中点之间没读的一段不在其中
   */
  sorted: Message[];
  /** 同毫秒的其他消息可定位邻居，只有匹配收录内容的消息能提供命中正文。 */
  pivots: Map<RankedHit, { pivot: Message; match?: Message }>;
}

type VectorMemoryConfig = ConfigOf<typeof configSchema>;

// ===== 工具 =====

function* windowIndices(sorted: Message[], pivot: Message, radius: number, includePivot: boolean) {
  const idx = sorted.indexOf(pivot);
  const end = Math.min(sorted.length, idx + radius + 1);
  for (let i = Math.max(0, idx - radius); i < end; i++) {
    const m = sorted[i];
    if (!m.content?.trim()) continue;
    if (i === idx ? includePivot : !DIRECTIVE_KINDS.includes(m.kind ?? '')) yield i;
  }
}

function recencyScore(timestampMs: number, nowMs: number): number {
  const daysSince = Math.max(0, nowMs - timestampMs) / (1000 * 60 * 60 * 24);
  return Math.exp(-0.1 * daysSince);
}

/**
 * 送入 embedder 的文本上限（字符）。归档文本可以很长——文件附件的正文由 file-reader 整段
 * 烘进归档（`--- 文件内容 ---` 块），一条消息几万字并不罕见；embedder 输入超限时整条
 * 索引静默失败（只留一条 warn），消息从此不可召回。单条向量表达不了整篇文档，取开头
 * 足以让「有人发过这个文件」被召回；文件正文本就该由 file_read 类工具按需读。
 * 同一上限也作用于兜底 metadata.content，避免向量库存整篇文件正文。
 */
const MAX_EMBED_CHARS = 4000;
/**
 * 一段操作固定选中的那一家：算向量与记下 modelId（向量空间标识）、写入与清空再落盘、判方法与删除再落盘都要落在同一个
 * 实例上，途中换了人（含同一个 id 换了新实例）也不会混用两家。选不到时退回业务句柄，访问成员即抛不可用错误
 */
function pinned<P>(selection: ServiceSelection<P>): P {
  return selection.list().find(p => p.selected)?.use ?? selection.use;
}

/** 代理对安全截断：裸 slice 会切出孤代理，经 JSON 送到 embedder 端点同样会被严格解析器拒收。 */
function clipForEmbed(text: string): string {
  return truncateChars(text, MAX_EMBED_CHARS);
}

function truncate(text: string, max: number) {
  if (max <= 0 || text.length <= max) return text;
  const shown = truncateChars(text, max);
  return `${shown}…[已截断，还剩 ${text.length - shown.length} 个字符未展示]`;
}

function hitMessage({ metadata }: VectorSearchResult): Message {
  return {
    role: (metadata.role as Message['role']) ?? 'user',
    content: (metadata.content as string) ?? '',
    timestamp: metadata.timestamp as Message['timestamp'],
    metadata,
  };
}

/** 渲染一条消息为可读文本（含来源标签）。
 *
 * 角色标注（只标注、不过滤——检索与扩窗集合不变，召回率不受影响）：
 * 邻居扩窗从 memory 拉的是**全角色**消息，assistant/tool/notice 标出角色，不渲染成与
 * 真人发言同构的形态：否则 AI 自己的台词会以「群成员发言实录」的口吻按语义相关度回流，
 * 模型照着它自我强化。角色词根取 memory-history 的 Assistant/Notice，assistant 额外缀
 * 「你自己」强化自指（tool 在彼处不渲染，此处自定）。 */
function renderMessage(m: Message, max: number, typeLabel: (platform: string, type: string) => string): string {
  const meta = m.metadata ?? {};
  const ts = m.timestamp ?? 0;
  const date = new Date(ts).toLocaleString('zh-CN');

  const nickname = meta[WellKnownMetadataKeys.Nickname] as string | undefined;
  const groupName = meta[WellKnownMetadataKeys.GroupName] as string | undefined;
  const platformName = (meta[WellKnownMetadataKeys.Platform] as string | undefined) ?? '';
  const sessionType = meta[WellKnownMetadataKeys.SessionType] as string | undefined;

  // 位置描述：优先群名、其次会话类型的显示名
  let where = '';
  if (groupName) {
    where = `群「${labelName(groupName)}」/`;
  } else if (sessionType) {
    where = `${typeLabel(platformName, sessionType)}/`;
  }
  // 平台前缀
  const platformPrefix = platformName ? `${platformName}/` : '';

  // 正文前面的发送者前缀去掉：标签里已经写了是谁
  const { speaker, line } = archivedLine(meta, visibleText(m));
  let who: string;
  if (m.role === 'assistant') {
    who = `Assistant：你自己${nickname ? `(${labelName(nickname)})` : ''}`;
  } else if (m.role === 'notice') {
    who = 'Notice';
  } else if (m.role === 'tool') {
    who = 'Tool：工具结果';
  } else {
    who = speaker ?? '';
  }
  const tag = `[${platformPrefix}${where}${who}${who ? ' ' : ''}@ ${date}]`;

  return `${tag} ${truncate(line, max)}`;
}

function indexedContent(m: Message) {
  return clipForEmbed((m.role === 'assistant' ? visibleText(m) : (m.content ?? '')).trim());
}

/** memory_recall 的权限声明：读的可含别的会话的日志与记忆，范围内 1 级起可用、不确认，范围外只限 owner、由守卫一律要确认 */
const RECALL_POLICY: OperationPolicy = { level: 'owner', inScope: 1, confirm: false };
/** memory_recall 一次最多给的条数：写的条数与 search.topK 大于它时都按它 */
const RECALL_MAX_TOP_K = 15;

// ===== 插件入口 =====

const uses = {
  vectorstore,
  embedding,
  memory: optional(memory),
  tools: optional(tools),
  /** 别的会话的命中按它的取用规则判（accessOf），本会话树按它的会话表认；不在时只召回本会话的 */
  sessionManager: optional(sessionManager),
  /** 召回片段的位置写平台声明的类型显示名；缺席时写类型名 */
  platform: optional(platform),
  /** 按会话读跨会话召回。必需：不在时只读得到全局层，某个会话关掉的跨会话召回会被绕过 */
  sessionFields,
  /** 按会话字段的全局层：宿主配置文档里本实例的那一段 */
  document: optional(ownHostConfig),
  events,
  hooks,
  contributions,
  logger,
  config,
  /** 关闭时放掉排队的任务，等待在途的收录退出 */
  lifecycle,
};
type Caps = BoundOf<typeof uses>;

export default definePlugin({
  name: '@aalis/plugin-memory-vector',
  displayName: t('displayName'),
  subsystem: 'memory',
  configSchema,
  uses,
  apply: run,
});

async function run(caps: Caps): Promise<void> {
  const {
    vectorstore,
    embedding,
    memory,
    tools,
    sessionManager,
    events,
    hooks,
    contributions,
    logger,
    config,
    lifecycle,
  } = caps;
  const parsed = parseConfig(configSchema, config.use, logger.use);
  const fields = caps.sessionFields.use.fields(configSchema, caps);

  const cfg: VectorMemoryConfig = {
    search: {
      topK: Math.max(0, parsed.search.topK),
      timeWeight: Math.max(0, Math.min(1, parsed.search.timeWeight)),
      userPriorityBoost: Math.max(1, parsed.search.userPriorityBoost),
      perItemMaxChars: parsed.search.perItemMaxChars,
      minScore: Math.max(0, Math.min(1, parsed.search.minScore)),
    },
    contextExpand: parsed.contextExpand,
    indexing: {
      concurrency: Math.ceil(parsed.indexing.concurrency),
      maxQueueSize: Math.ceil(parsed.indexing.maxQueueSize),
    },
    recallRoles: parsed.recallRoles,
  };

  logger.use.info(
    `向量记忆已启动: ${await vectorstore.use.size()} 条向量, ` +
      `userBoost=${cfg.search.userPriorityBoost}, expandWindow=${cfg.contextExpand.window}, ` +
      `单条截断=${cfg.search.perItemMaxChars > 0 ? `${cfg.search.perItemMaxChars}字` : '不截断'}, minScore=${cfg.search.minScore}, ` +
      `indexConcurrency=${cfg.indexing.concurrency <= 0 ? 'unlimited' : cfg.indexing.concurrency}, ` +
      `indexQueue=${cfg.indexing.maxQueueSize <= 0 ? 'unlimited' : cfg.indexing.maxQueueSize}`,
  );

  // === 检索管线（被动注入与 memory_recall 共用）===

  /** 候选池放大倍率：others-only 档的角色过滤发生在检索后，候选池放大一倍补偿，否则 assistant 语料
   * 占比升高后对方消息会被挤出候选（同语料实测 2→0 条） */
  const candidateOversample = cfg.recallRoles === 'others-only' ? 8 : 4;

  /** 平台声明的类型显示名，取原文（召回片段是写给模型的）；平台不在、没声明显示名时为类型名 */
  function typeLabel(platformName: string, type: string): string {
    return toSource(sessionTypeLabel(caps.platform, platformName, type) ?? type);
  }

  /**
   * 这个会话此刻用不用跨会话召回（每次检索现读，改了下一轮即生效）；坏值按关着。会话管理不在时判不出别的会话取不取得到，
   * 按关着。platform 是入口平台
   */
  const crossSessionRecallOf = (sessionId: string, platform: string | undefined) =>
    sessionManager.present && fields.get(sessionId, { platform }).crossSessionRecall === true;

  /**
   * 召回时要不要跳过历史里的这一条：当前会话里截断点之后一到就记下、还没补成最终样子的（schema-message 的 afterCut：还在判定、
   * 排着或插在这一轮里的话，它们之后作为一轮的输入交给模型，召回带出来的话模型先看到一句之后才轮到它回的话）。命中点与它前后的邻居
   * 同一条规则，都看历史里此刻的样子。遇到还没补成的才取截断点
   */
  const unsettledIn = (curSessionId: string, cut: () => number | Promise<number>) => async (sid: string, m: Message) =>
    sid === curSessionId && arrived(m) && afterCut(m, await cut());

  // === embedding 模型（向量空间）===
  // 只有同一模型算出的向量才能互相比较。索引时 metadata 记下提供者的 modelId；不带它的存量
  // 向量出自哪个模型记在记忆元数据的存量标记里：首次需要时读取，不存在就记下当时的模型。memory
  // 是可选依赖且可能晚到，确定不了时本次把存量向量视为与当前模型一致、照常参与召回，成功读到或
  // 写入后才缓存。

  const LEGACY_MODEL_NAMESPACE = 'memory-vector';
  const LEGACY_MODEL_KEY = 'legacy-model';
  /** 已确定的存量标记；undefined = 尚未确定 */
  let legacyModel: { mem: MemoryService; modelId?: string } | undefined;
  /** 已为哪些当前模型告警过「排除了其它模型的向量」 */
  const mismatchWarned = new Set<string>();
  /**
   * 存量标记读写失败是否已告警。后端持续出错时每轮检索都会重试，同一段连续失败只告警一次；
   * 标记一经确定即缓存、此后不再经这里读写，失败段随之结束，所以成功时无需复位。
   * 全局清空向量库时缓存随标记一并复位（见 dropLegacyModel），本标志也随之复位。
   */
  let legacyFailureWarned = false;

  /**
   * 标记的读写与删除，一家记忆后端排成一队：全局清空删标记时，在途的读写先落定再删，删之后才轮到的读写看到的是删后的库。
   * 否则清空前读到的旧标记会在删除之后进缓存，在途的写入会在删除之后落库。排进来的操作自己接住错误，不拒绝
   */
  const markerQueues = new WeakMap<MemoryService, Promise<unknown>>();
  function queueMarker<T>(mem: MemoryService, op: () => Promise<T>): Promise<T> {
    const queued = (markerQueues.get(mem) ?? Promise.resolve()).then(op);
    markerQueues.set(mem, queued);
    return queued;
  }

  const selectedMemory = () => memory.list().find(p => p.selected)?.use;

  /** 读取或记下存量标记（在标记队列里执行）。排队期间已有别的读写确定了标记，直接用它 */
  async function loadLegacyModelId(mem: MemoryService, currentModelId: string): Promise<string | undefined> {
    if (legacyModel?.mem === mem) return legacyModel.modelId;
    try {
      const data = await mem.getMetadata(LEGACY_MODEL_NAMESPACE, LEGACY_MODEL_KEY);
      if (data) {
        legacyModel = { mem, modelId: typeof data.modelId === 'string' ? data.modelId : undefined };
      } else {
        await mem.saveMetadata(LEGACY_MODEL_NAMESPACE, LEGACY_MODEL_KEY, { modelId: currentModelId });
        legacyModel = { mem, modelId: currentModelId };
      }
      return legacyModel.modelId;
    } catch (err) {
      if (!legacyFailureWarned) {
        legacyFailureWarned = true;
        logger.use.warn(
          '读写存量向量的模型标记失败，存量向量暂按当前模型对待；之后每次检索都会重试，恢复前不再重复告警:',
          err,
        );
      }
      return undefined;
    }
  }

  function resetMarker() {
    legacyModel = undefined;
    legacyFailureWarned = false;
    mismatchWarned.clear();
  }

  /**
   * 向量库全局清空后，存量向量已不复存在：删掉存量标记并复位缓存，之后按届时的模型重新确定。
   * 删除失败只记 warn，不影响清空结果（残留的标记只作用于不带 modelId 的向量）。
   */
  function dropLegacyModel(mem: MemoryService): Promise<void> {
    return queueMarker(mem, async () => {
      try {
        await mem.deleteMetadata(LEGACY_MODEL_NAMESPACE, LEGACY_MODEL_KEY);
      } catch (err) {
        logger.use.warn('删除存量向量的模型标记失败:', err);
      }
      resetMarker();
    });
  }

  /** 会话表里的各会话与 currentId（会话管理不在时只有它）里，keep 留下的 */
  function sessionsWhere(currentId: string, keep: (sessionId: string) => boolean): string[] {
    const listed = sessionManager.present ? sessionManager.use.listSessions() : [];
    return [...new Set([currentId, ...listed.map(({ id }) => id)])].filter(keep);
  }

  /**
   * 命中的这一句在历史里此刻怎样：从历史里删掉的（回滚、单条删除）是 deleted，还没定稿的交回那一条，别的都没有。删掉的是它的位置上
   * 已经没有消息，而历史里还有比它更早的。删的时候向量记忆不在的，靠这里不召回；只是不收，不删向量。历史里没有更早的不算：只清过消息
   * 历史、换过记忆后端的，向量是有意留着的；历史读不出来也不算。seen 记各会话读到过的，第一条只问一次。一起删掉的多半连着：在
   * found（手上的全部检索结果）更早的那些时间戳里，二分出从哪一个起到这一条之间都没有了，落在这一段里的之后不再问
   */
  async function lookUp(
    mem: MemoryService,
    hit: VectorSearchResult,
    found: readonly VectorSearchResult[],
    seen: Map<string, SeenHistory>,
    signal?: AbortSignal,
  ): Promise<'deleted' | Message | undefined> {
    const { sessionId, timestamp } = hit.metadata as { sessionId: string; timestamp: unknown };
    if (!isTimestamp(timestamp)) return;
    const history = seen.get(sessionId) ?? { gaps: [] };
    seen.set(sessionId, history);
    const { first } = history;
    if (first && first.timestamp >= timestamp) return first.timestamp === timestamp ? first.waiting : undefined;
    const next = async (after?: number): Promise<Place> => {
      const group = (await mem.readEntries(sessionId, { after, limit: 1 })).map(({ message }) => message);
      const waiting = group.every(arrived) ? group[0] : undefined;
      return { timestamp: group[0]?.timestamp ?? Number.POSITIVE_INFINITY, waiting };
    };
    try {
      let gap = history.gaps.find(({ from, to }) => from <= timestamp && timestamp <= to.timestamp);
      if (!gap) {
        gap = { from: timestamp, to: await next(timestamp - 1) };
        history.gaps.push(gap);
        if (gap.to.timestamp === timestamp) return gap.to.waiting;
        const earlier = found
          .map(({ metadata }) => metadata.timestamp)
          .filter(isTimestamp)
          .filter(ts => ts < timestamp)
          .sort((a, b) => a - b);
        let [low, high] = [0, earlier.length];
        while (low < high) {
          const middle = (low + high) >> 1;
          if ((await next(earlier[middle] - 1)).timestamp === gap.to.timestamp) high = middle;
          else low = middle + 1;
        }
        gap.from = earlier[low] ?? timestamp;
      }
      if (gap.to.timestamp === timestamp) return gap.to.waiting;
      history.first ??= await next();
    } catch (err) {
      signal?.throwIfAborted();
      history.first = { timestamp: Number.POSITIVE_INFINITY };
      logger.use.warn(`读会话历史失败，分不出删掉的，这个会话的命中照旧收 (session=${sessionId}):`, err);
    }
    if (history.first.timestamp < timestamp) return 'deleted';
  }

  /**
   * 检索并排序：search → 同模型 → 准入 → minScore → 时间加权 → 同用户加权 → 按终分降序取前 topK 名。
   * 所在会话：由存储只在 sessions 的向量里找（search 的 filter），别的会话的高分向量占满全库最近的那一批时照样召回到。它在查询向量
   * 算好之后才取：算的途中（一次模型请求）删掉的、移出范围的会话不找。
   * present 里的向量（`<会话>|<时间戳>`，按条列出）、等着删的、从历史里删掉的与 unsettled 认出的当作库里没有：候选总是去掉它们之后
   * 最近的 topK 乘以倍数那么多条，不够就往下取。加权能把不那么像的提到前面，候选多了或少了，名次就跟着上文的长短、删掉多少条变，
   * 所以候选逐条对着历史核。
   * 同模型：queryModelId 取自算查询向量的那个提供者；声明了时只留同模型的向量（存量向量按存量标记
   * 认定模型），未声明时不按模型过滤。
   * 准入：others-only 档过滤 AI 自身发言；存量旧向量无 role 字段，不等于 'assistant'，按对方对待。
   * 同用户加权只管排序：作者是 speakers 里的一位或其中一位被 @提及，按 userPriorityBoost 提高正分或减小负分的绝对值。人按平台
   * 与账号认，被 @ 的账号按那条消息的平台算；没记平台的向量认不出是谁，不加权。
   */
  async function rankCandidates(
    query: string,
    topK: number,
    scope: {
      present: readonly string[];
      sessions: () => readonly string[];
      speakers: readonly UserIdentity[];
      signal?: AbortSignal;
      mem: MemoryService | undefined;
      /** 见 unsettledIn */
      unsettled(sessionId: string, m: Message): Promise<boolean>;
    },
  ): Promise<RankedHit[]> {
    const { present, signal, mem } = scope;
    const provider = pinned(embedding);
    const { modelId: queryModelId } = provider;
    const queryVec = await provider.embed(query, { signal });
    signal?.throwIfAborted();
    const sessions = scope.sessions();
    const candidateCount = Math.ceil(topK * candidateOversample);
    const wanted = new Set(sessions);
    const absent = new Set(present);
    const position = ({ metadata: { sessionId, timestamp } }: VectorSearchResult) => `${sessionId}|${timestamp}`;
    const stands = (c: VectorSearchResult) =>
      !absent.has(position(c)) && !progress?.removing(c.metadata.sessionId, c.metadata.timestamp);
    let limit = 0;
    let found: VectorSearchResult[] = [];
    let taken = 0;
    let candidates: VectorSearchResult[] = [];
    // 手上的用完了才再检索，每次取到上次的四倍：删掉的再多，检索也只有几次，取回的至多是够用的四倍
    async function refill() {
      candidates = candidates.filter(stands);
      for (;;) {
        for (; candidates.length < candidateCount && taken < found.length; taken++)
          if (stands(found[taken])) candidates.push(found[taken]);
        if (candidates.length >= candidateCount || found.length < limit) return;
        // 每次现取：算查询向量、核历史的途中库会变大
        const size = await vectorstore.use.size();
        if (limit >= size) return;
        limit = Math.min(limit * 4 || candidateCount + present.length, size);
        found = await vectorstore.use.search(queryVec, limit, { sessionId: sessions });
        taken = 0;
        candidates = [];
      }
    }
    await refill();
    const legacy = queryModelId && mem ? await queueMarker(mem, () => loadLegacyModelId(mem, queryModelId)) : undefined;
    const now = Date.now();
    const seen = new Map<string, SeenHistory>();
    // 按角色、模型不收的也核，它们同样占着候选
    for (;;) {
      const known = absent.size;
      for (const c of candidates) {
        const sid = c.metadata.sessionId as string;
        const at = mem && wanted.has(sid) && (await lookUp(mem, c, found, seen, signal));
        if (at && (at === 'deleted' || (await scope.unsettled(sid, at)))) absent.add(position(c));
      }
      if (absent.size === known) break;
      await refill();
    }
    const excludedModels = new Set<string>();
    const ranked = candidates
      // 存储不认 filter 时交回的是全库最近的，别的会话的不收
      .filter(c => wanted.has(c.metadata.sessionId as string))
      .filter(c => {
        if (!queryModelId) return true;
        const vecModel = (c.metadata.modelId as string | undefined) ?? legacy ?? queryModelId;
        if (vecModel === queryModelId) return true;
        excludedModels.add(vecModel);
        return false;
      })
      .filter(c => !(cfg.recallRoles === 'others-only' && c.metadata.role === 'assistant'))
      .filter(c => Number.isFinite(c.score) && (cfg.search.minScore === 0 || c.score >= cfg.search.minScore))
      .map(c => {
        let score =
          (1 - cfg.search.timeWeight) * c.score +
          cfg.search.timeWeight * recencyScore((c.metadata.timestamp as number) ?? 0, now);
        const { platform, userId, mentions } = c.metadata;
        const boosted =
          cfg.search.userPriorityBoost > 1 &&
          scope.speakers.some(
            who =>
              who.platform === platform &&
              (who.userId === userId || (Array.isArray(mentions) && mentions.includes(who.userId))),
          );
        if (boosted) score = score < 0 ? score / cfg.search.userPriorityBoost : score * cfg.search.userPriorityBoost;
        return { ...c, finalScore: score };
      });
    if (queryModelId && excludedModels.size > 0 && !mismatchWarned.has(queryModelId)) {
      mismatchWarned.add(queryModelId);
      logger.use.warn(
        `向量库里有其它 embedding 模型生成的向量（${[...excludedModels].join('、')}），与当前模型 ${queryModelId} ` +
          '的向量不可比较，检索时已排除。要继续召回这些记忆，改回原模型或用当前模型重新 embed 这些向量；' +
          '不再需要时可用指令 clear all -t vector 清空向量库，由新消息重建。',
      );
    }
    return ranked.sort((a, b) => b.finalScore - a.finalScore).slice(0, Math.ceil(topK));
  }

  /**
   * 按会话逐页读各命中点前后的邻居，只读命中点附近的一段。同毫秒按收录时的正文、角色和写入位置定位。
   * 正文已变化时，优先取同毫秒的第一条 user 消息，其次取第一条可见消息。
   * `crossSession` 为 false 时只取当前会话的命中。
   * 单个会话查询失败只记告警、该会话缺席，中止则原样抛出。
   */
  async function loadPivotWindows(
    mem: MemoryService,
    hits: RankedHit[],
    crossSession: boolean,
    curSessionId: string,
    signal?: AbortSignal,
  ): Promise<Map<string, PivotWindow>> {
    const windows = new Map<string, PivotWindow>();

    const sessionPivots = new Map<string, Map<number, RankedHit[]>>();
    for (const r of hits) {
      const sid = r.metadata.sessionId as string | undefined;
      const ts = r.metadata.timestamp;
      if (!sid || !isTimestamp(ts)) continue;
      if (!crossSession && sid !== curSessionId) continue;
      if (!sessionPivots.has(sid)) sessionPivots.set(sid, new Map());
      const pivots = sessionPivots.get(sid)!;
      if (!pivots.has(ts)) pivots.set(ts, []);
      pivots.get(ts)!.push(r);
    }

    for (const [sid, pivots] of sessionPivots) {
      signal?.throwIfAborted();
      try {
        // 事件标记（CONTROL_KINDS）不是对话内容：不带出，也不占前后 N 条的名额。role system 的记录（投递回报、停下标记）只写给
        // 所在会话下一轮的模型，同样不带出、不占名额
        const count = cfg.contextExpand.window;
        const located: PivotWindow['pivots'] = new Map();
        // 后端只能按升序分页。命中点从早到晚各读一段：从命中点前一小时读起，读完一页时命中点之后已有 count 条就停；命中点之前
        // 不够 count 条时向前分段扩读（每段是前一段的 16 倍长），稀疏会话也能取到隔天的邻居。扩读读到上一段的末尾或会话第一条
        // 为止，再往前的已经读过或者没有；扩读的页从还差的条数起翻倍到一整页，越过这一段、重读的至多是最后一页的一部分，这一段
        // 空着时只是还差的那几条。两段之间的不读，读的量与命中点相隔多远无关；一段读过了的命中点不另读，它之后同样读够 count
        // 条才停
        let sorted: Message[] = [];
        let target = 0;
        let before = 0;
        let after = 0;
        /**
         * 读 last 之后、不晚于 until 的各组，读过命中点（target）且它之后够 count 条就停：每页的条数从 limit 起翻倍，到 PAGE_SIZE
         * 为止；交回读到的可见消息与最后一组的时间戳
         */
        async function range(last: number, until: number, limit: number) {
          const messages: Message[] = [];
          let cursor = last;
          for (; cursor < until && (cursor < target || after < count); limit = Math.min(PAGE_SIZE, limit * 2)) {
            const page = await mem.readEntries(sid, { after: cursor, limit });
            signal?.throwIfAborted();
            if (!page.length) break;
            for (const { timestamp, messages: group } of historyGroups(page, cursor)) {
              if (timestamp > until) return { messages, cursor };
              cursor = timestamp;
              const visible = group.filter(m => m.role !== 'system' && !CONTROL_KINDS.includes(m.kind ?? ''));
              for (const m of visible) messages.push(m);
              if (timestamp < target) before += visible.length;
              else if (pivots.has(timestamp)) after = 0;
              else after += visible.length;
              const hits = pivots.get(timestamp);
              if (!hits || !visible.length) continue;
              const stored = group.filter(m => !arrived(m));
              const fallback = visible.find(m => m.role === 'user') ?? visible[0];
              for (const hit of hits) {
                const { groupIndex, role, content, userId } = hit.metadata;
                const matches = (m: Message) =>
                  !CONTROL_KINDS.includes(m.kind ?? '') &&
                  indexable(m) &&
                  (m.role === 'assistant') === (role === 'assistant') &&
                  (!userId || userId === m.metadata?.[WellKnownMetadataKeys.UserId]) &&
                  indexedContent(m) === content;
                const at = isTimestamp(groupIndex) && stored[groupIndex];
                const match = at && matches(at) ? at : stored.find(m => m !== at && matches(m));
                located.set(hit, { pivot: match ?? fallback, match });
              }
            }
          }
          return { messages, cursor };
        }
        let end = Number.NEGATIVE_INFINITY;
        for (const pivot of [...pivots.keys()].sort((a, b) => a - b)) {
          if (pivot <= end) continue;
          target = pivot;
          before = 0;
          let start = Math.max(end + 1, Number.MIN_SAFE_INTEGER, pivot - 3600000);
          const read = await range(start - 1, Number.MAX_SAFE_INTEGER, PAGE_SIZE);
          let segment = read.messages;
          if (before < count) {
            let floor = end + 1;
            if (end === Number.NEGATIVE_INFINITY) {
              const [first] = historyGroups(await mem.readEntries(sid, { limit: 1 }), end);
              signal?.throwIfAborted();
              floor = first?.timestamp ?? start;
            }
            while (before < count && start > floor) {
              const earlier = Math.max(floor, pivot - (pivot - start) * 16);
              segment = (await range(earlier - 1, start - 1, count - before)).messages.concat(segment);
              start = earlier;
            }
          }
          sorted = sorted.concat(segment);
          end = read.cursor;
        }
        windows.set(sid, { sorted, pivots: located });
      } catch (err) {
        signal?.throwIfAborted();
        logger.use.warn(`扩展上下文失败 (session=${sid}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return windows;
  }

  function indexable(m: Message): boolean {
    if (isVisibleReply(m) || isPersonSpeech(m)) return true;
    return m.role === 'notice' && DIRECTIVE_KINDS.includes(m.kind ?? '') && !m.metadata?.[WellKnownMetadataKeys.Source];
  }

  /** 一条消息该有的那一条向量：元数据，与怎样算向量。没有可收的正文时没有 */
  function entry(sessionId: string, message: Message) {
    const assistant = message.role === 'assistant';
    // 对方的存档正文已含发送者前缀、引用和附件描述。自己的回复取可见正文，只在向量化时加前缀。
    const content = indexedContent(message);
    if (!content) return;
    const meta = message.metadata ?? {};
    const fact = (key: string) => (typeof meta[key] === 'string' ? (meta[key] as string) : '');
    const userId = fact(WellKnownMetadataKeys.UserId);
    const nickname = fact(WellKnownMetadataKeys.Nickname);
    const mentioned = meta[WellKnownMetadataKeys.Mentions];
    const provider = pinned(embedding);
    const { modelId } = provider;
    const text = assistant ? prefixSender(content, nickname, userId) : content;
    const metadata: Record<string, unknown> = {
      sessionId,
      role: assistant ? 'assistant' : 'user',
      userId,
      nickname,
      platform: fact(WellKnownMetadataKeys.Platform),
      groupName: fact(WellKnownMetadataKeys.GroupName),
      groupId: fact(WellKnownMetadataKeys.GroupId),
      sessionType: fact(WellKnownMetadataKeys.SessionType),
      timestamp: message.timestamp,
      content,
      // 入站只算发言人自己写的，不把引用里的账号也加权。
      mentions: assistant ? extractMentions(content) : Array.isArray(mentioned) ? mentioned : [],
    };
    const senderLabel = fact(WellKnownMetadataKeys.SenderLabel);
    if (!assistant && senderLabel) metadata[WellKnownMetadataKeys.SenderLabel] = senderLabel;
    if (modelId) metadata.modelId = modelId;
    return { metadata, embed: (signal: AbortSignal) => provider.embed(text, { signal }) };
  }

  /** 照此刻选中的那家记忆后端收录，没有后端时没有 */
  let progress: ReturnType<typeof createProgress> | undefined;
  const changing = new Set<Promise<unknown>>();
  /** 各家后端先前那一份收录 */
  const previous = new WeakMap<MemoryService, { stopped: Promise<unknown>; floor: number }>();
  /**
   * 收录跟着选中的后端换：换走的那一刻旧的停、新的建。一次跟随只管一家：它的清理要等旧的把进度存下，提供旧的那一家的插件也等着，
   * 新的一家不能跟着等，另开一次跟随当场挂上
   */
  function track() {
    const leave = memory.follow(mem => {
      const home = selectedMemory()!;
      const controller = new AbortController();
      const tracker = createProgress({
        memory: mem,
        store: () => pinned(vectorstore),
        listSessions: () => (sessionManager.present ? sessionManager.use.listSessions().map(s => s.id) : undefined),
        indexable,
        entry,
        ...cfg.indexing,
        logger: logger.use,
        signal: lifecycle.use.signal,
        backendSignal: controller.signal,
        changing,
        previous: previous.get(home),
      });
      progress = tracker;
      void tracker.load();
      return () => {
        progress = undefined;
        resetMarker();
        const stopping = lifecycle.use.signal.aborted;
        if (!stopping) controller.abort(new TextError(t('clearSwitched')));
        const stopped = tracker.stop();
        previous.set(home, { stopped, floor: tracker.floor });
        leave();
        if (!stopping) track();
        return stopped;
      };
    });
  }
  track();

  events.use.on('message-archive:written', ({ sessionId, message }) =>
    progress?.written(sessionId, message.timestamp, !isPersonSpeech(message)),
  );
  events.use.on('inbound:message:archived', ({ sessionId, archivedMessage }) =>
    progress?.finalized(sessionId, archivedMessage.timestamp),
  );
  events.use.on('memory:messages-rewritten', async ({ sessionId, messages }) => {
    await Promise.all(messages.map(m => progress?.rewritten(sessionId, m.timestamp)));
  });
  events.use.on('memory:messages-inserted', async ({ sessionId, timestamps }) => {
    await Promise.all(timestamps.map(ts => progress?.inserted(sessionId, ts)));
  });
  events.use.on('memory:messages-deleted', ({ sessionId, timestamps }) => progress?.deleted(sessionId, timestamps));
  events.use.on('session:deleted', id => progress?.forget(id));

  // === 统一记忆清除（登记 vector 类型，/clear -t 才选得中）===

  contributions.use.contribute('memory:clear-type', { id: 'vector', label: t('displayName') });
  hooks.use.middleware('memory:clear', async (data, next) => {
    if (data.types && !data.types.includes('vector')) return next();
    const withHistory = !data.types || data.types.includes('context');
    const mem = selectedMemory();
    const id = data.scope === 'all' ? undefined : data.sessionId;
    // 历史也清完才接着收：两步之间写进历史的一句随后也清掉
    const hold = progress?.hold(id, withHistory);

    try {
      // 清到了哪里记在后端里，记不下的之后会收回来
      if (!hold || !mem) throw new TextError(t('clearWithoutMemory'));
      const store = pinned(vectorstore);
      if (data.scope === 'all') {
        await hold.clear(() => store.clear().then(() => store.save()));
        // 删没删成不影响清空的结果，不等
        void dropLegacyModel(mem);
        data.results.push({ source: 'vector', type: 'vector', success: true, message: t('clearedAll') });
        logger.use.info('向量记忆已全部清空');
      } else if (data.sessionId) {
        const { sessionId } = data;
        const deleted = await hold.clear(async () => {
          const count = await store.deleteByFilter({ sessionId });
          await store.save();
          return count;
        });
        data.results.push({
          source: 'vector',
          type: 'vector',
          success: true,
          message: t('clearedSession', { count: deleted }),
        });
        logger.use.info(`向量记忆已清空: session=${data.sessionId}, 删除 ${deleted} 条向量`);
      }
    } catch (err) {
      data.results.push({
        source: 'vector',
        type: 'vector',
        success: false,
        message: t('clearFailed', {
          error: err === lifecycle.use.signal.reason ? t('clearWhileStopping') : textOf(err),
        }),
      });
      logger.use.warn('向量清空失败:', err);
    }

    try {
      await next();
    } finally {
      hold?.release();
    }
  });

  // === 检索并注入上下文（agent:prompt 贡献 / turn-context 槽：按这一轮的输入检索、每轮必变，落历史后护前缀缓存）===

  contributions.use.contribute('agent:prompt', {
    id: 'memory-vector',
    anchor: 'turn-context',
    async build(data) {
      // 干跑(token 快照)不做真实的 embedding+检索——那是纯统计路径的昂贵副作用；不在会话里的一轮没有可召回的会话
      const curSessionId = data.sessionId;
      if (data.dryRun || curSessionId === undefined) return null;
      data.signal?.throwIfAborted();

      // 检索词：这一轮各条输入归档的正文按先后相接（与入库时同一份正文），超过上限时从最早的一条丢起；都没归档时不检索
      const texts = data.inputs.flatMap(({ archived }) => (archived?.content ? [archived.content] : []));
      if (texts.length === 0) return null;
      let start = texts.length - 1;
      let length = texts[start].length;
      while (start > 0 && length + 1 + texts[start - 1].length <= MAX_EMBED_CHARS) length += 1 + texts[--start].length;
      const query = clipForEmbed(texts.slice(start).join('\n'));

      try {
        const crossRecall = crossSessionRecallOf(curSessionId, data.platform);
        /** 同用户加权：这一轮各条输入的发言者 */
        const speakers = data.inputs.flatMap(({ message: { platform, userId } }) =>
          userId ? [{ platform, userId }] : [],
        );

        const mem = selectedMemory();
        const storeSize = await vectorstore.use.size();
        data.signal?.throwIfAborted();
        if (storeSize === 0 || cfg.search.topK === 0) return null;

        // 这一次请求里已经有的消息（上文各条、这一轮各条输入归档的与一到就记下的）不收，按会话与记下的时间戳认，不按正文（交给模型的
        // 输入带时间标注、回复取可见正文，与记下的正文对不上）
        const present = [...data.messages.map(m => m.timestamp), ...recordedStamps(data.inputs)].flatMap(ts =>
          ts === undefined ? [] : [`${curSessionId}|${ts}`],
        );

        // 自动发生的取法不带这一轮的人：别的会话的只留被动的取法能取的（在会话管理的「自动带进来的会话」里）
        const passive = (id: string) => {
          const take = accessOf(sessionManager, curSessionId, id, 'read');
          return take.ok && take.passive;
        };
        // 这一轮的截断点是第一条输入的位置
        const unsettled = unsettledIn(curSessionId, () => placeOf(data.inputs[0].message) ?? Number.NEGATIVE_INFINITY);
        const topResults = await rankCandidates(query, cfg.search.topK, {
          present,
          mem,
          unsettled,
          signal: data.signal,
          sessions: () =>
            crossRecall ? sessionsWhere(curSessionId, passive) : sessionTreeOf(curSessionId, sessionManager),
          speakers,
        });
        data.signal?.throwIfAborted();
        if (topResults.length === 0) return null;

        // 命中点 + 上下文窗口扩展（合并区间，去重）
        const W = cfg.contextExpand.window;
        const windows =
          W > 0 && mem
            ? await loadPivotWindows(mem, topResults, cfg.contextExpand.crossSession, curSessionId, data.signal)
            : new Map<string, PivotWindow>();
        const collected: Message[] = [];

        for (const [sid, { sorted, pivots }] of windows) {
          // 重叠窗口按历史下标合并，同毫秒仍按写入顺序呈现。
          const indices = new Set<number>();
          for (const { pivot } of pivots.values()) {
            for (const i of windowIndices(sorted, pivot, W, true)) {
              const m = sorted[i];
              if (present.includes(`${sid}|${m.timestamp}`) || (await unsettled(sid, m))) continue;
              indices.add(i);
            }
          }
          for (const i of [...indices].sort((a, b) => a - b)) collected.push(sorted[i]);
        }

        // 没有扩窗或历史里已没有这个位置时，用命中自身的元数据。
        const seen = new Set<string>();
        for (const hit of topResults) {
          const { sessionId: sid, timestamp: ts, role, content, userId, groupIndex } = hit.metadata;
          if (typeof sid !== 'string' || !sid || !isTimestamp(ts) || !content) continue;
          if (windows.get(sid)?.pivots.has(hit)) continue;
          const key = JSON.stringify([sid, ts, role, content, userId, groupIndex]);
          if (seen.has(key)) continue;
          seen.add(key);
          collected.push(hitMessage(hit));
        }

        if (!collected.length) return null;
        collected.sort((a, b) => a.timestamp! - b.timestamp!);

        const lines = collected.map(msg => renderMessage(msg, cfg.search.perItemMaxChars, typeLabel));

        // 片段含非 user 角色（扩窗带出的 Assistant/Notice/Tool）时在标题行内附加自指说明，
        // 防模型把自己的历史回复当他人发言引用、照着它自我强化。
        // 刻意并入标题行而非另起一行：本块会被 memoryTokenBudget 按字符比例截掉末尾，
        // 多一行说明会在预算贴线时挤掉一条真实记忆（实测 8→7 条）。
        const hasNonUser = collected.some(msg => msg.role !== 'user');
        const selfNote = hasNonUser ? '；标注 Assistant：你自己 的条目是你自己当时的回复' : '';

        // 收口句与 memory-history 同构：本块落在历史转录之后（turn-context 槽），
        // 双向夹住可降低模型把检索片段当续写素材、串上别的会话腔调的风险。
        return (
          `以下是从长期记忆中检索到的相关聊天记录片段（可能跨会话/跨群），按时间顺序呈现${selfNote}，仅供参考：\n` +
          lines.join('\n') +
          '\n（以上为检索片段结束；它们早于当前对话，不是正在进行的聊天。）'
        );
      } catch (err) {
        if (data.signal?.aborted) return null;
        logger.use.warn('向量记忆检索失败:', err);
        return null;
      }
    },
  });

  // === 工具：主动语义召回 ===
  // LLM 可在判断"被动注入不够用"时主动调用，按任意 query 检索
  tools.use.registerGroup({
    name: 'memory',
    label: t('groupLabel'),
    summary: t('groupSummary'),
    description: '按关键词或问题检索长期记忆里以前的对话片段',
    byDefault: true,
  });
  tools.use.register({
    definition: {
      type: 'function',
      function: {
        name: 'memory_recall',
        description:
          '从长期向量记忆中检索与某个关键词或问题相关的历史对话片段。' +
          '适用场景：用户提到「上次」「以前」「之前」等指代；' +
          '你需要核实自己或某个用户过往说过/承诺过什么；' +
          '当前对话上下文不足以回答而你怀疑历史里有线索时。' +
          `每轮开始前会自动带上相关的几条（最多 ${cfg.search.topK} 条，也可能一条都没有）：够用时不必再查，不够或要换关键词时用本工具。`,
        parameters: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: '检索关键词或自然语言问题。建议提炼成短句而非整段文本。',
            },
            topK: {
              type: 'number',
              description: `返回条数。默认 ${Math.min(cfg.search.topK, RECALL_MAX_TOP_K)}，最多 ${RECALL_MAX_TOP_K}。`,
            },
            sessions: SESSIONS_PARAM,
            contextWindow: {
              type: 'integer',
              description:
                `命中后是否再取该消息在原会话中前后 N 条相邻消息（含 user/assistant/notice/tool）还原情景。` +
                `0 = 仅命中本身。建议 2~5。负数会报错。` +
                `默认沿用插件配置（当前=${cfg.contextExpand.window}），且最终值不会超过插件上限。`,
            },
            crossSession: {
              type: 'boolean',
              description:
                '命中消息来自其他会话时，是否对那个会话也取上下文。' +
                `默认沿用插件配置（当前=${cfg.contextExpand.crossSession}）；若插件已停用则本参数传 true 也无效。`,
            },
          },
          required: ['query'],
          additionalProperties: false,
        },
      },
    },
    policy: RECALL_POLICY,
    groups: ['memory'],
    touches: ['session:read'],
    parallel: true,
    handler: async (args, callCtx): Promise<string> => {
      const {
        query: rawQuery,
        topK,
        contextWindow = cfg.contextExpand.window,
        crossSession = true,
        sessions,
      } = args as {
        query: string;
        topK?: number;
        contextWindow?: number;
        crossSession?: boolean;
        sessions?: string[];
      };
      const query = rawQuery.trim();
      if (!query) return JSON.stringify({ error: 'query 不能为空' });

      const requestedTopK = Math.min(RECALL_MAX_TOP_K, topK ? Math.max(1, topK) : cfg.search.topK);
      if (contextWindow < 0) return JSON.stringify({ error: 'contextWindow 必须是非负整数（0 表示仅命中本身）' });
      const effectiveWindow = Math.min(cfg.contextExpand.window, contextWindow);
      const effectiveCrossSession = cfg.contextExpand.crossSession && crossSession;

      const { sessionId: curSessionId, platform, userId } = callCtx;
      // 这个会话关了跨会话召回（会话管理不在时也算关着）时只在本会话树里找
      const crossRecall = crossSessionRecallOf(curSessionId, platform);
      const names = sessions?.length ? sessions : [crossRecall ? 'auto' : 'current'];
      if (!crossRecall && names.some(name => name !== 'current')) {
        return JSON.stringify({ error: '这个会话现在只能搜自己的记忆（跨会话召回关着）：sessions 不写，或写 current' });
      }
      const search = sessionsToSearch(sessionManager, curSessionId, names);
      if ('error' in search) return JSON.stringify(search);
      const mem = selectedMemory();
      const verdict = await callCtx.approveFor(search.judgments);
      if (!verdict.ok) return JSON.stringify({ error: toSource(verdict.reason) });

      const empty = (message = '无命中') => JSON.stringify({ ok: true, query, sessions: names, results: [], message });
      try {
        callCtx.signal?.throwIfAborted();
        if (requestedTopK === 0) return empty();
        const storeSize = await vectorstore.use.size();
        callCtx.signal?.throwIfAborted();
        if (storeSize === 0) return empty('向量库为空');

        // 工具没有这一轮的输入，取存下来的最后一条回合记录的截断点（schema-message 的 settledBefore）：比这一轮的早，之间到的话已在
        // 交给模型的上文里。一次召回只取一遍；取不出来时还没补成最终样子的都不收，别的照给
        let lastCut: Promise<number> | undefined;
        const readCut = async () => {
          const keep = (m: Message): m is Message => m.metadata?.[WellKnownMetadataKeys.TurnRecord] !== undefined;
          try {
            return settledBefore(mem ? await recentBefore(mem, curSessionId, { limit: 1, keep }) : []);
          } catch (err) {
            callCtx.signal?.throwIfAborted();
            logger.use.warn(`读回合截断点失败，还没定稿的都不召回 (session=${curSessionId}):`, err);
            return Number.NEGATIVE_INFINITY;
          }
        };
        const unsettled = unsettledIn(curSessionId, () => (lastCut ??= readCut()));
        // 与被动注入同一排序：对调用者本人相关的命中同样加权。调用者是物理发言者，这一轮几个人说话时没有，不加权（被动注入按各条
        // 输入的发言者加权）
        const top = await rankCandidates(query, requestedTopK, {
          present: [],
          mem,
          unsettled,
          signal: callCtx.signal,
          sessions: () => sessionsWhere(curSessionId, search.includes),
          speakers: platform && userId ? [{ platform, userId }] : [],
        });

        callCtx.signal?.throwIfAborted();
        if (top.length === 0) return empty();

        // 为每个命中按 sessionId 取 ±W 条相邻消息（情景扩展）
        type CtxEntry = { role: string; text: string };
        const contexts = new Map<RankedHit, { match?: Message; neighbors: CtxEntry[] }>();
        if (effectiveWindow > 0 && mem) {
          const windows = await loadPivotWindows(mem, top, effectiveCrossSession, curSessionId, callCtx.signal);
          for (const [sid, { sorted, pivots }] of windows) {
            for (const [hit, { pivot, match }] of pivots) {
              const ctxArr: CtxEntry[] = [];
              for (const i of windowIndices(sorted, pivot, effectiveWindow, false)) {
                const m = sorted[i];
                if (await unsettled(sid, m)) continue;
                ctxArr.push({
                  role: m.role,
                  text: renderMessage(m, cfg.search.perItemMaxChars, typeLabel),
                });
              }
              contexts.set(hit, { match, neighbors: ctxArr });
            }
          }
          callCtx.signal?.throwIfAborted();
        }

        const results = top.map(r => {
          const sid = r.metadata.sessionId as string;
          const context = contexts.get(r);
          const m = context?.match ?? hitMessage(r);
          const base: Record<string, unknown> = {
            score: Number(r.finalScore.toFixed(4)),
            text: renderMessage(m, cfg.search.perItemMaxChars, typeLabel),
            sessionId: sid,
          };
          if (context?.neighbors.length) base.context = context.neighbors;
          return base;
        });

        return JSON.stringify({
          ok: true,
          query,
          sessions: names,
          contextWindow: effectiveWindow,
          crossSession: effectiveCrossSession,
          count: results.length,
          results,
        });
      } catch (err) {
        // 调用被中止（回合被停下，或本插件停用、重启）不是检索故障，与被动注入同样不告警
        if (callCtx.signal?.aborted) return JSON.stringify({ error: '调用已中止' });
        const msg = err instanceof Error ? err.message : String(err);
        logger.use.warn(`memory_recall 失败: ${msg}`);
        return JSON.stringify({ error: `检索失败：${msg}` });
      }
    },
  });
}
