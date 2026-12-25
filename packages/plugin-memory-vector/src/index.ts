import type {} from '@aalis/api-agent'; // agent:prompt 贡献点的键类型
import type { OperationPolicy, UserIdentity } from '@aalis/api-authority';
import { contributions } from '@aalis/api-contributions';
import { embedding } from '@aalis/api-embedding';
import { events } from '@aalis/api-events';
import { type HookContextMap, hooks } from '@aalis/api-hooks';
import { historyCleared, type MemoryService, memory, recentBefore, visibleText } from '@aalis/api-memory';
import type {} from '@aalis/api-message-archive'; // 存档事件的键类型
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
import { defineConfig, parseConfig } from '@aalis/schema-config';
import { textOf, toSource } from '@aalis/schema-i18n';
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
import { t } from './texts.js';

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

/** 各会话收到哪了（{ upTo }，历史里的时间戳）与首次启用的时刻（{ at }：没有进度的会话从它往后收），都存在记忆元数据里 */
const PROGRESS = 'memory-vector-progress';
const FLOOR = ['memory-vector', 'progress-floor'] as const;
/** 没记模型的旧向量是哪个模型算的（{ modelId }：第一次检索时的那个），也存在记忆元数据里 */
const LEGACY_MODEL = ['memory-vector', 'legacy-model'] as const;
/** 一次收几条：收完存一次，再轮到别的会话 */
const BATCH = 20;
/** 连着这么多条都收不进，当成服务不在，等下一次 */
const MAX_FAILURES = 5;
/** 送去算向量的文本上限（字符）：文件附件的正文整段在存档里，超过模型的输入上限会整条收不进 */
const MAX_EMBED_CHARS = 4000;

/** 一条召回 */
interface Recalled {
  sessionId: string;
  message: Message;
  /** 历史里有这一条；没有的照向量的元数据带出，不配前后句 */
  inHistory: boolean;
  score: number;
}

/** 收过的一处变了：定稿、补记或放回、改写，见 put */
type Change = 'settled' | 'set' | 'replace';

/** 一到就记下、还没定稿的：排着等她回，带图的还没补上描述 */
const arrived = (m: Message) => m.metadata?.[WellKnownMetadataKeys.Arrived] === true;

/** 召回的这一轮：在哪个会话，截断点（schema-message 的 afterCut）在哪，历史从头到尾读哪一家 */
interface Round {
  mem: MemoryService;
  current: string;
  cut: number;
}
/** 当前会话里还排着等她回的不带：它之后作为一轮的输入交给模型 */
const waiting = (sessionId: string, m: Message, { current, cut }: Round) => sessionId === current && afterCut(m, cut);

/** 一段操作固定选中的那一家：算向量与记模型、写入与存盘不能落在两家上 */
function pinned<P>(selection: ServiceSelection<P>): P {
  return selection.list().find(p => p.selected)?.use ?? selection.use;
}

/** 交来的一件接一件做，前一件失败不影响后一件 */
function serial() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const done = tail.then(work);
    tail = done.catch(() => {});
    return done;
  };
}

function recencyScore(timestampMs: number, nowMs: number): number {
  return Math.exp((-0.1 * Math.max(0, nowMs - timestampMs)) / 86_400_000);
}

/** 收进向量库的正文：真人说的、她的可见回复，与没写来源的指令类通知；不收的是空串 */
function indexedText(m: Message): string {
  const notice =
    m.role === 'notice' && DIRECTIVE_KINDS.includes(m.kind ?? '') && !m.metadata?.[WellKnownMetadataKeys.Source];
  const text = isVisibleReply(m) ? visibleText(m) : notice || isPersonSpeech(m) ? (m.content ?? '') : '';
  return truncateChars(text.trim(), MAX_EMBED_CHARS);
}

/** 向量的元数据：找与排序用的几项，另存正文与说话人，历史清掉之后照它带出 */
function metadataOf(sessionId: string, m: Message, content: string): Record<string, unknown> {
  const assistant = m.role === 'assistant';
  const fact = (key: string) => (typeof m.metadata?.[key] === 'string' ? m.metadata[key] : '');
  const mentions = m.metadata?.[WellKnownMetadataKeys.Mentions];
  const label = fact(WellKnownMetadataKeys.SenderLabel);
  return {
    sessionId,
    role: assistant ? 'assistant' : 'user',
    userId: fact(WellKnownMetadataKeys.UserId),
    nickname: fact(WellKnownMetadataKeys.Nickname),
    platform: fact(WellKnownMetadataKeys.Platform),
    groupName: fact(WellKnownMetadataKeys.GroupName),
    groupId: fact(WellKnownMetadataKeys.GroupId),
    sessionType: fact(WellKnownMetadataKeys.SessionType),
    timestamp: m.timestamp,
    content,
    // 入站只算发言人自己写的，不把引用里的账号也加权
    mentions: assistant ? extractMentions(content) : Array.isArray(mentions) ? mentions : [],
    ...(!assistant && label ? { [WellKnownMetadataKeys.SenderLabel]: label } : {}),
  };
}

/** 照向量的元数据拼回当时那一条 */
function storedMessage({ metadata }: VectorSearchResult): Message {
  return {
    role: (metadata.role as Message['role']) ?? 'user',
    content: (metadata.content as string) ?? '',
    timestamp: metadata.timestamp as number | undefined,
    metadata,
  };
}

function truncate(text: string, max: number) {
  if (max <= 0 || text.length <= max) return text;
  const shown = truncateChars(text, max);
  return `${shown}…[已截断，还剩 ${text.length - shown.length} 个字符未展示]`;
}

/** 一条消息写成给模型看的一行。她自己的话、通知与工具结果标明角色，不写成别人的发言 */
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

/** memory_recall 的权限声明：读的可含别的会话的日志与记忆，范围内 1 级起可用、不确认，范围外只限 owner、由守卫一律要确认 */
const RECALL_POLICY: OperationPolicy = { level: 'owner', inScope: 1, confirm: false };
/** memory_recall 一次最多给的条数：写的条数与 search.topK 大于它时都按它 */
const RECALL_MAX_TOP_K = 15;

const uses = {
  vectorstore,
  embedding,
  memory,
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
  const { vectorstore, embedding, memory, tools, sessionManager, events, hooks, contributions, lifecycle } = caps;
  const logger = caps.logger.use;
  const { signal } = lifecycle.use;
  const cfg = parseConfig(configSchema, caps.config.use, logger);
  const fields = caps.sessionFields.use.fields(configSchema, caps);
  const topKDefault = Math.max(0, Math.ceil(cfg.search.topK));
  const timeWeight = Math.max(0, Math.min(1, cfg.search.timeWeight));
  const userBoost = Math.max(1, cfg.search.userPriorityBoost);
  const minScore = Math.max(0, Math.min(1, cfg.search.minScore));

  logger.info(
    `向量记忆已启动: ${await vectorstore.use.size()} 条向量, ` +
      `userBoost=${userBoost}, expandWindow=${cfg.contextExpand.window}, ` +
      `单条截断=${cfg.search.perItemMaxChars > 0 ? `${cfg.search.perItemMaxChars}字` : '不截断'}, minScore=${minScore}`,
  );

  // ===== 收录：每个会话从收到的那一处往后读历史，一条条收 =====

  const inTurn = serial();
  /** 动向量库的几步排成一队：写入之前先看这一条还在不在历史里，删的一方都先动历史，删过的不会再被写回来 */
  const onStore = serial();
  lifecycle.use.onDispose(() => inTurn(() => onStore(async () => {})), '等在写的向量写完');

  function collect(work: () => Promise<void>, failure: string) {
    inTurn(async () => {
      if (!signal.aborted) await work();
    }).catch(err => {
      if (!signal.aborted) logger.warn(failure, err);
    });
  }

  const startedAt = Date.now();
  /** 没有进度的会话从首次启用的那一刻往后收：不重收以前的历史 */
  async function floorOf(mem: MemoryService): Promise<number> {
    const floor = await mem.getMetadata(...FLOOR);
    if (floor) return (floor.at as number) - 1;
    await mem.saveMetadata(...FLOOR, { at: startedAt });
    return startedAt - 1;
  }
  /** 这次运行里各会话收到了哪里。向量没存进盘时它走在存下的前面：不重算，照样召回得到，下次启动从存下的那一处补 */
  const reached = new Map<string, number>();
  const progressOf = async (mem: MemoryService, sessionId: string) =>
    reached.get(sessionId) ??
    ((await mem.getMetadata(PROGRESS, sessionId))?.upTo as number | undefined) ??
    floorOf(mem);

  /** 没收成的：又有收得成的时各再试一次。一个会话的往后收只占一项，服务停再久也不越攒越多 */
  const later = new Map<string, () => void>();
  /** 各会话最近一批收成的各条（按时间戳）与收的正文：几句连着来时，后几句常在定稿的通知之前就收了 */
  const fresh = new Map<string, Map<number, string>>();

  /**
   * 把一条消息现在的样子放进库里，交回成没成。先算成了再动旧的。add 是库里还没有的，set 先去掉这一处原有的，settled 同 set、刚收过
   * 而正文没变的不再算，replace 只换原有的：清掉的不因为改写又收回来
   */
  async function put(mem: MemoryService, sessionId: string, message: Message, mode: 'add' | Change) {
    const timestamp = message.timestamp!;
    const content = indexedText(message);
    if (mode === 'settled' && fresh.get(sessionId)?.get(timestamp) === content) return true;
    const metadata = metadataOf(sessionId, message, content);
    try {
      const provider = pinned(embedding);
      const { modelId } = provider;
      // 对方的存档正文已带发送者前缀，她的只在算向量时加
      const text =
        message.role === 'assistant'
          ? prefixSender(content, metadata[WellKnownMetadataKeys.Nickname] as string, metadata.userId as string)
          : content;
      const vector = content && (await provider.embed(text, { signal }));
      await onStore(async () => {
        const store = pinned(vectorstore);
        const [still] = await mem.getMessagesBySessionRange(sessionId, timestamp, timestamp);
        const had = mode !== 'add' && (await store.deleteByFilter({ sessionId, timestamp })) > 0;
        if (vector && still && (had || mode !== 'replace'))
          await store.add(vector, modelId ? { ...metadata, modelId } : metadata);
      });
      fresh.set(sessionId, (fresh.get(sessionId) ?? new Map()).set(timestamp, content));
      if (vector && later.size) {
        const retries = [...later.values()];
        later.clear();
        for (const retry of retries) retry();
      }
      return true;
    } catch (err) {
      signal.throwIfAborted();
      logger.warn(`向量收录失败 (session=${sessionId}, timestamp=${timestamp}):`, err);
      return false;
    }
  }

  /** 这次运行里读到过历史末尾的会话：之后的都是新说的，库里不会有；之前的可能上次写进了库、没来得及记下 */
  const caughtUp = new Set<string>();
  /** 排着往后收的会话 */
  const waking = new Set<string>();
  function wake(sessionId: string, again = false) {
    if (waking.has(sessionId)) return;
    waking.add(sessionId);
    collect(() => {
      waking.delete(sessionId);
      return catchUp(sessionId, again);
    }, `收录向量失败 (session=${sessionId}):`);
  }

  /** 往后收一批。有进展就排到队尾接着收，存盘成功才记下。again 是没收成的那次重试，还不成不再登记 */
  async function catchUp(sessionId: string, again: boolean) {
    const mem = pinned(memory);
    const from = await progressOf(mem, sessionId);
    fresh.delete(sessionId);
    let upTo = from;
    const mode = caughtUp.has(sessionId) ? 'add' : 'set';
    const take = (m: Message) => put(mem, sessionId, m, mode);
    /** 没收成的。后面有收成的，它们各再试一次：还不行是它自己的毛病，越过去 */
    const failed: Message[] = [];
    for (let at = from; upTo === from && failed.length < MAX_FAILURES; ) {
      const page = (await mem.readEntries(sessionId, { after: at, limit: BATCH })).map(({ message }) => message);
      if (page.length < BATCH) caughtUp.add(sessionId);
      // 末尾这次启动之后才到、还没定稿的等定稿：带图的等描述补上再收
      const ready = page.slice(0, page.findLastIndex(m => !arrived(m) || m.timestamp! < startedAt) + 1);
      if (!ready.length) break;
      for (const message of ready) {
        at = message.timestamp!;
        if (indexedText(message)) {
          if (await take(message)) for (const earlier of failed.splice(0)) await take(earlier);
          else if (failed.push(message) === MAX_FAILURES) break;
        }
        // 后面没有收成的停在它们前面：这个会话再有消息时、别处又收得成时、下次启动时再收
        if (!failed.length) upTo = at;
      }
    }
    if (upTo === from) {
      if (failed.length && !again) later.set(sessionId, () => wake(sessionId, true));
      return;
    }
    reached.set(sessionId, upTo);
    wake(sessionId);
    await pinned(vectorstore).save();
    await mem.saveMetadata(PROGRESS, sessionId, { upTo });
  }

  /** 历史里这几处变了：已经收过的换成现在的样子，还没收到的往后收时读得到 */
  function changed(sessionId: string, timestamps: (number | undefined)[], mode: Change, again = false) {
    collect(async () => {
      const mem = pinned(memory);
      const upTo = await progressOf(mem, sessionId);
      const passed = timestamps.filter(ts => ts !== undefined && ts <= upTo) as number[];
      const failed: number[] = [];
      for (const ts of passed)
        for (const message of await mem.getMessagesBySessionRange(sessionId, ts, ts))
          if (!(await put(mem, sessionId, message, mode))) failed.push(ts);
      if (failed.length && !again)
        later.set(`${sessionId}|${failed}|${mode}`, () => changed(sessionId, failed, mode, true));
      if (passed.length > failed.length) await pinned(vectorstore).save();
    }, `更新向量失败 (session=${sessionId}):`);
    if (!again) wake(sessionId);
  }

  // 真人的话等定稿
  events.use.on('message-archive:written', ({ sessionId, message }) => {
    if (!isPersonSpeech(message)) wake(sessionId);
  });
  events.use.on('inbound:message:archived', ({ sessionId, archivedMessage }) =>
    changed(sessionId, [archivedMessage.timestamp], 'settled'),
  );
  events.use.on('memory:messages-rewritten', ({ sessionId, messages }) =>
    changed(
      sessionId,
      messages.map(m => m.timestamp),
      'replace',
    ),
  );
  events.use.on('memory:messages-inserted', ({ sessionId, timestamps }) => changed(sessionId, timestamps, 'set'));
  // 没删成的只占地方：召回时历史里没有的不带
  events.use.on('memory:messages-deleted', async ({ sessionId, timestamps }) => {
    try {
      await onStore(async () => {
        const store = pinned(vectorstore);
        await store.deleteByFilter({ sessionId, timestamp: timestamps });
        await store.save();
      });
    } catch (err) {
      logger.warn(`删除向量失败 (session=${sessionId}，${timestamps.length} 个位置):`, err);
    }
  });
  // 启动时、换了记忆后端时，各会话都补收
  memory.follow(mem => {
    reached.clear();
    caughtUp.clear();
    collect(async () => {
      await floorOf(mem);
      for (const id of await mem.listSessions()) wake(id);
    }, '补收向量失败:');
  });

  // ===== 清空（登记 vector 类型，/clear -t 才选得中）=====

  contributions.use.contribute('memory:clear-type', { id: 'vector', label: t('displayName') });
  hooks.use.middleware('memory:clear', async (data, next) => {
    try {
      await next();
    } finally {
      if (!data.types || data.types.includes('vector')) await clearVectors(data);
    }
    if (data.scope === 'session' && historyCleared(data)) {
      await memory.use
        .deleteMetadata(PROGRESS, data.sessionId!)
        .catch(err => logger.warn(`删除收录进度失败 (session=${data.sessionId}):`, err));
    }
  });
  async function clearVectors({ scope, sessionId, results }: HookContextMap['memory:clear']) {
    const line = { source: 'vector', type: 'vector' };
    try {
      const count = await onStore(async () => {
        const store = pinned(vectorstore);
        const deleted = scope === 'all' ? await store.clear() : await store.deleteByFilter({ sessionId });
        await store.save();
        return deleted;
      });
      if (scope === 'all')
        await memory.use.deleteMetadata(...LEGACY_MODEL).catch(err => logger.warn('删除存量向量的模型标记失败:', err));
      const message = typeof count === 'number' ? t('clearedSession', { count }) : t('clearedAll');
      results.push({ ...line, success: true, message });
      logger.info(toSource(message));
    } catch (err) {
      results.push({ ...line, success: false, message: t('clearFailed', { error: textOf(err) }) });
      logger.warn('向量清空失败:', err);
    }
  }

  // ===== 召回：向量只说哪个会话的哪一刻，正文以历史里现在的为准 =====

  /** 平台声明的类型显示名，取原文（召回片段是写给模型的）；平台不在、没声明显示名时为类型名 */
  const typeLabel = (platformName: string, type: string) =>
    toSource(sessionTypeLabel(caps.platform, platformName, type) ?? type);

  /**
   * 这个会话此刻用不用跨会话召回（每次检索现读，改了下一轮即生效）；坏值按关着。会话管理不在时判不出别的会话取不取得到，
   * 按关着。platform 是入口平台
   */
  const crossSessionRecallOf = (sessionId: string, platform: string | undefined) =>
    sessionManager.present && fields.get(sessionId, { platform }).crossSessionRecall === true;

  /** 会话表里的各会话与 currentId（会话管理不在时只有它）里，keep 留下的 */
  function sessionsWhere(currentId: string, keep: (sessionId: string) => boolean): string[] {
    const listed = sessionManager.present ? sessionManager.use.listSessions() : [];
    return [...new Set([currentId, ...listed.map(({ id }) => id)])].filter(keep);
  }

  /** 已为哪些当前模型告警过「排除了其它模型的向量」 */
  const mismatchWarned = new Set<string>();

  /** 只留与查询向量同一个模型算出的：别的模型的不可比。提供者没声明模型时照留 */
  async function comparable(mem: MemoryService, found: VectorSearchResult[], modelId: string | undefined) {
    if (!modelId) return found;
    let legacy: unknown = modelId;
    try {
      const marker = await mem.getMetadata(...LEGACY_MODEL);
      if (marker) legacy = marker.modelId;
      else await mem.saveMetadata(...LEGACY_MODEL, { modelId });
    } catch (err) {
      logger.warn('读写存量向量的模型标记失败，没记模型的这次按当前模型对待:', err);
    }
    const modelOf = ({ metadata }: VectorSearchResult) => (metadata.modelId ?? legacy) as string;
    const others = new Set(found.map(modelOf).filter(model => model !== modelId));
    if (others.size && !mismatchWarned.has(modelId)) {
      mismatchWarned.add(modelId);
      logger.warn(
        `向量库里有其它 embedding 模型生成的向量（${[...others].join('、')}），与当前模型 ${modelId} ` +
          '的向量不可比较，检索时已排除。要继续召回这些记忆，改回原模型或用当前模型重新 embed 这些向量；' +
          '不再需要时可用指令 clear all -t vector 清空向量库，由新消息重建。',
      );
    }
    return found.filter(hit => modelOf(hit) === modelId);
  }

  /**
   * 按意思找，交回前 topK 条。只在 sessions 的向量里找；present（`<会话>|<时间戳>`，这次请求里已经有的）当作库里没有。候选是最像的
   * topK 乘以倍数那么多条，按相似度、远近与是不是 speakers 说的（或 @ 到他们的）算分，从高到低逐条对着历史核，凑满为止
   */
  async function recall(
    query: string,
    topK: number,
    scope: Round & {
      sessions: () => readonly string[];
      present: ReadonlySet<string>;
      speakers: readonly UserIdentity[];
      signal?: AbortSignal;
    },
  ): Promise<Recalled[]> {
    const { mem, present, speakers, signal } = scope;
    const provider = pinned(embedding);
    const { modelId } = provider;
    const vector = await provider.embed(query, { signal });
    signal?.throwIfAborted();
    // 算查询向量的途中删掉、移出范围的会话不找
    const sessions = scope.sessions();
    // 只召回对方时，她自己的回复占着候选，多取一倍
    const wanted = Math.ceil(topK * (cfg.recallRoles === 'others-only' ? 8 : 4));
    const found = await vectorstore.use.search(vector, wanted + present.size, { sessionId: sessions });
    signal?.throwIfAborted();
    const now = Date.now();
    const candidates = found
      // 存储不认 filter 时交回的是全库最近的，别的会话的不收
      .filter(({ metadata }) => sessions.includes(metadata.sessionId as string))
      .filter(({ metadata }) => !present.has(`${metadata.sessionId}|${metadata.timestamp}`))
      .slice(0, wanted);
    const ranked = (await comparable(mem, candidates, modelId))
      .filter(({ metadata }) => cfg.recallRoles === 'all' || metadata.role !== 'assistant')
      .filter(({ score }) => Number.isFinite(score) && (minScore === 0 || score >= minScore))
      .map(hit => {
        const { platform, userId, mentions, timestamp } = hit.metadata;
        const mine = speakers.some(
          who =>
            who.platform === platform &&
            (who.userId === userId || (Array.isArray(mentions) && mentions.includes(who.userId))),
        );
        const weighed = (1 - timeWeight) * hit.score + timeWeight * recencyScore((timestamp as number) ?? 0, now);
        return { hit, score: !mine ? weighed : weighed < 0 ? weighed / userBoost : weighed * userBoost };
      })
      .sort((a, b) => b.score - a.score);

    /** 各会话历史里最早一条的时间戳，没有历史的是 Infinity */
    const earliest = new Map<string, number>();
    const recalled: Recalled[] = [];
    for (const { hit, score } of ranked) {
      if (recalled.length >= topK) break;
      const { sessionId, timestamp = 0 } = hit.metadata as { sessionId: string; timestamp?: number };
      const found = await mem.getMessagesBySessionRange(sessionId, timestamp, timestamp);
      // 很早以前同一毫秒可能有几条，按收录时的正文认
      let message = found.find(m => indexedText(m).includes(hit.metadata.content as string)) ?? found[0];
      const inHistory = message !== undefined;
      if (!message) {
        // 历史里没有这一处：比最早一条还早的，历史没留到那时候（只清了消息历史、换过记忆后端），照元数据带出；没记角色的是以前
        // 收的，那时记的时间戳与历史里的可能对不上，同样带出；别的是删掉的
        if (!earliest.has(sessionId)) {
          const [first] = await mem.readEntries(sessionId, { limit: 1 });
          earliest.set(sessionId, first?.message.timestamp ?? Number.POSITIVE_INFINITY);
        }
        if (timestamp >= earliest.get(sessionId)! && hit.metadata.role) continue;
        message = storedMessage(hit);
      }
      signal?.throwIfAborted();
      if (waiting(sessionId, message, scope)) continue;
      recalled.push({ sessionId, message, inHistory, score });
    }
    return recalled;
  }

  /**
   * 命中的那一条与它前后各 count 条对话，按时间升序，隔多久都算；事件标记、写给模型的指令与当前会话里还排着的不算。往前没有
   * 倒着读的口子，从命中前一小时读起，不够就放宽八倍
   */
  async function around({ sessionId, message, inHistory }: Recalled, count: number, round: Round): Promise<Message[]> {
    const at = message.timestamp ?? 0;
    if (count === 0 || !inHistory) return [message];
    async function read(after: number, enough: (talk: Message[], last: number) => boolean): Promise<Message[]> {
      const talk: Message[] = [];
      for (let last = after; ; ) {
        const page = (await round.mem.readEntries(sessionId, { after: last, limit: 100 })).map(entry => entry.message);
        if (!page.length) return talk;
        last = page.at(-1)!.timestamp!;
        for (const m of page) {
          const aside = [...CONTROL_KINDS, ...DIRECTIVE_KINDS].includes(m.kind ?? '');
          if (m.role !== 'system' && !aside && m.content?.trim() && !waiting(sessionId, m, round)) talk.push(m);
        }
        if (enough(talk, last)) return talk;
      }
    }
    const after = await read(at, talk => talk.length >= count);
    let before: Message[];
    let span = 3_600_000;
    do {
      before = (await read(at - span, (_, last) => last >= at)).filter(m => m.timestamp! < at);
      span *= 8;
    } while (before.length < count && span < at * 8);
    return [...before.slice(-count), message, ...after.slice(0, count)];
  }

  // ===== 自动带进提示（turn-context 槽：按这一轮的输入检索、每轮必变，落历史后护前缀缓存）=====

  contributions.use.contribute('agent:prompt', {
    id: 'memory-vector',
    anchor: 'turn-context',
    async build(data) {
      const { sessionId: current, signal } = data;
      if (data.dryRun || current === undefined || topKDefault === 0) return null;
      // 检索词：这一轮各条输入的存档正文相接，超过上限时留后面的；都没存档时不检索
      const texts = data.inputs.flatMap(({ archived }) => (archived?.content ? [archived.content] : []));
      if (texts.length === 0) return null;
      while (texts.length > 1 && texts.join('\n').length > MAX_EMBED_CHARS) texts.shift();
      const query = truncateChars(texts.join('\n'), MAX_EMBED_CHARS);

      try {
        // 自动发生的取法：别的会话的只留在会话管理的「自动带进来的会话」里的
        const passive = (id: string) => {
          const take = accessOf(sessionManager, current, id, 'read');
          return take.ok && take.passive;
        };
        if ((await vectorstore.use.size()) === 0) return null;
        const present = new Set(
          [...data.messages.map(m => m.timestamp), ...recordedStamps(data.inputs)]
            .filter(ts => ts !== undefined)
            .map(ts => `${current}|${ts}`),
        );
        const round = {
          mem: pinned(memory),
          current,
          cut: placeOf(data.inputs[0].message) ?? Number.NEGATIVE_INFINITY,
        };
        const hits = await recall(query, topKDefault, {
          ...round,
          present,
          signal,
          sessions: () =>
            crossSessionRecallOf(current, data.platform)
              ? sessionsWhere(current, passive)
              : sessionTreeOf(current, sessionManager),
          speakers: data.inputs.flatMap(({ message: { platform, userId } }) => (userId ? [{ platform, userId }] : [])),
        });
        const collected = new Map<string, Message>();
        for (const hit of hits) {
          const { window, crossSession } = cfg.contextExpand;
          const count = crossSession || hit.sessionId === current ? window : 0;
          for (const m of await around(hit, count, round)) {
            const at = `${hit.sessionId}|${m.timestamp}`;
            if (!present.has(at)) collected.set(`${at}|${m.content}`, m);
          }
        }
        signal?.throwIfAborted();
        if (!collected.size) return null;
        const messages = [...collected.values()].sort((a, b) => a.timestamp! - b.timestamp!);
        const lines = messages.map(m => renderMessage(m, cfg.search.perItemMaxChars, typeLabel));
        // 写在标题行里，不另起一行：这一块按比例截末尾，多一行会挤掉一条记忆
        const selfNote = messages.some(m => m.role !== 'user')
          ? '；标注 Assistant：你自己 的条目是你自己当时的回复'
          : '';
        return (
          `以下是从长期记忆中检索到的相关聊天记录片段（可能跨会话/跨群），按时间顺序呈现${selfNote}，仅供参考：\n` +
          lines.join('\n') +
          '\n（以上为检索片段结束；它们早于当前对话，不是正在进行的聊天。）'
        );
      } catch (err) {
        if (!signal?.aborted) logger.warn('向量记忆检索失败:', err);
        return null;
      }
    },
  });

  // ===== 工具 =====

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
          `每轮开始前会自动带上相关的几条（最多 ${topKDefault} 条，也可能一条都没有）：够用时不必再查，不够或要换关键词时用本工具。`,
        parameters: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: '检索关键词或自然语言问题。建议提炼成短句而非整段文本。',
            },
            topK: {
              type: 'number',
              description: `返回条数。默认 ${Math.min(topKDefault, RECALL_MAX_TOP_K)}，最多 ${RECALL_MAX_TOP_K}。`,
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

      const requestedTopK = Math.min(RECALL_MAX_TOP_K, topK ? Math.max(1, topK) : topKDefault);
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
      const verdict = await callCtx.approveFor(search.judgments);
      if (!verdict.ok) return JSON.stringify({ error: toSource(verdict.reason) });

      const empty = (message = '无命中') => JSON.stringify({ ok: true, query, sessions: names, results: [], message });
      try {
        callCtx.signal?.throwIfAborted();
        if (requestedTopK === 0) return empty();
        if ((await vectorstore.use.size()) === 0) return empty('向量库为空');
        // 工具没有这一轮的输入，截断点取存下来的最后一条回合记录的
        const mem = pinned(memory);
        const turns = await recentBefore(mem, curSessionId, {
          limit: 1,
          keep: (m): m is Message => m.metadata?.[WellKnownMetadataKeys.TurnRecord] !== undefined,
        });
        const round = { mem, current: curSessionId, cut: settledBefore(turns) };
        const top = await recall(query, requestedTopK, {
          ...round,
          present: new Set(),
          signal: callCtx.signal,
          sessions: () => sessionsWhere(curSessionId, search.includes),
          // 这一轮几个人说话时没有调用者，不加权
          speakers: platform && userId ? [{ platform, userId }] : [],
        });
        if (top.length === 0) return empty();
        const line = (m: Message) => renderMessage(m, cfg.search.perItemMaxChars, typeLabel);
        const results = [];
        for (const hit of top) {
          const count = effectiveCrossSession || hit.sessionId === curSessionId ? effectiveWindow : 0;
          const near = (await around(hit, count, round)).filter(m => m.timestamp !== hit.message.timestamp);
          results.push({
            score: Number(hit.score.toFixed(4)),
            text: line(hit.message),
            sessionId: hit.sessionId,
            context: near.length ? near.map(m => ({ role: m.role, text: line(m) })) : undefined,
          });
        }
        callCtx.signal?.throwIfAborted();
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
        if (callCtx.signal?.aborted) return JSON.stringify({ error: '调用已中止' });
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn(`memory_recall 失败: ${msg}`);
        return JSON.stringify({ error: `检索失败：${msg}` });
      }
    },
  });
}
