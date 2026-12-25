import { inOrder, type Tails } from '@aalis/api-gateway';
import { type I18nService, localizeFor, outputLanguageFor } from '@aalis/api-i18n';
import { type ChatResponse, chatModelPicker, type LLMModel } from '@aalis/api-llm';
import { type MediaService, settleBy } from '@aalis/api-media';
import { clearMetadataNamespaces, type MemoryService } from '@aalis/api-memory';
import type { Network } from '@aalis/api-network';
import { participantsForModel } from '@aalis/api-platform';
import type { ProcessService } from '@aalis/api-process';
import { isStorageNotFound, type StorageService } from '@aalis/api-storage';
import type { Logger, ServiceSelection } from '@aalis/core';
import { escapeMarkup, type ForwardedChat, forwardPlaceholder } from '@aalis/schema-message';
import { cacheOneAttachment, type StoreAttachment, warnNotStored } from './attachment-cache.js';
import type { ExpandedForward, ForwardMediaTask, ResolvedForwardMedia } from './forward.js';
import { collectInlineIds, expandForward, forwardedChat } from './forward.js';
import { rememberLandedAlias } from './media-alias.js';
import { t } from './texts.js';
import type { OneBotMessageSegment } from './types.js';
import { collectForwardSegments, truncateCodePoints } from './types.js';

/**
 * 合并转发摘要默认 system prompt，language 是输出语言（outputLanguageFor 给的语言名）。
 *
 * 设计重点：明确要求保留多人互动结构（谁说了什么 / 态度 / 回应关系）,
 * 避免出现「Alice 表达了对…」这种压成一句、丢掉互动的退化摘要。
 *
 * 用户可通过配置 `forward.summaryPrompt` 完全覆盖本默认值。
 */
export const defaultForwardSummaryPrompt = (language: string): string =>
  `你是聊天记录摘要助手。给定一段合并转发的原始内容，用 ${language}输出一段含多人互动细节的摘要：\n` +
  '- 按时间顺序串联主线，使用「某人：……」或「某人对某人说……」这种紧凑句式保留发言人轮次与互动关系，但不要逐条复述每句寒暄；\n' +
  '- 明确点出每位主要参与人的关键发言 / 立场 / 情绪变化，以及他们互相同意、反驳、调侃、追问的点；\n' +
  '- 原文里出现的请求 / 指令 / 待执行事项 / 希望机器人代发或转告的内容，必须原文输出并保留具体目标对象 / 群聊 / 要表达的观点；\n' +
  '- 图片识别结果、链接、文件名等视觉 / 附件信息也要写进来；\n' +
  '- 不要寒暄、不要解释自己、不要使用 markdown 列表或标题；输出单段落纯文本；\n' +
  '- 控制在目标字数以内，优先保留互动细节与可引用发言，寒暄/重复信息略去。';

/** 摘要模型没写完就停下的结束原因，与摘要末尾标的截断 */
const CUT_SHORT: ReadonlyMap<ChatResponse['finishReason'], 'summaryCutOff' | 'summaryFilteredOff'> = new Map([
  ['length', 'summaryCutOff'],
  ['content_filter', 'summaryFilteredOff'],
]);

/** 一条合并转发的展开结果（完整原文、元信息、两个截断标志与嵌套转发的 id）与摘要 */
type ForwardExpansion = Omit<ExpandedForward, 'id'> & { summary: string | null };

/**
 * 收到过的一条合并转发：收到它的会话（同一会话只记一次）。不论展开没展开、获取成功与否都记——关掉展开的、顶层获取失败
 * 的、什么也没展开出来的、展开出错的与嵌套在里面的同样记；工具按 id 取原文（命中展开结果或向实现端当场获取）时按它们过取别的会话的
 * 规则，从没收到过的判不出。messageIds 是带着它的那条消息在各会话里的平台 id（几条都带着它时是最后收到的），嵌套在里面的没有。
 * 展开了的另带展开结果与摘要
 */
type ForwardEntry = {
  sessionIds: string[];
  messageIds?: Record<string, string>;
  views?: Record<string, ForwardExpansion>;
} & (ForwardExpansion | { [K in keyof ForwardExpansion]?: undefined });

export interface ForwardConfig {
  enabled: boolean;
  maxDepth: number;
  maxNodesPerLevel: number;
  /** 同一条消息的转发展开内媒体识别（图片/语音/视频）并发上限。默认 8。 */
  imageRecognitionConcurrency: number;
  /** 单条合并转发内媒体识别数量上限（图片/语音/视频合计，超出的以占位符保留）。0=不限。默认 32。 */
  recognitionMaxItems: number;
  summarize: boolean;
  summaryMaxChars: number;
  /** 交给摘要 LLM 的原文最大字符数。原文超过时保留开头、截掉后面；<=0 表示不截断 */
  summaryInputLimit: number;
  /**
   * 摘要使用的 system prompt。为空字符串 / undefined 时使用 `defaultForwardSummaryPrompt`，输出语言取全局层语言列表的
   * 第一项。
   * 传入非空字符串则完全覆盖默认 prompt。
   */
  summaryPrompt?: string;
}

/**
 * 展开器要用到的能力。逐项传入而非整包转交：这里只碰日志、五个服务的选择层与 storage、网络服务的业务句柄，
 * 每次调用都打到当时选中的那一家（展开发生在消息到达时，提供者可能已换人）。
 */
interface ForwardExpanderDeps<TState> {
  logger: Logger;
  /** 原文持久化 */
  memory: ServiceSelection<MemoryService>;
  /** 转发内媒体识别（缺席时仍保存附件和引用） */
  media: ServiceSelection<MediaService>;
  /** 摘要模型（缺席时不生成摘要） */
  llm: ServiceSelection<LLMModel>;
  /** 默认摘要 prompt 的输出语言：取全局层的语言列表（缺席时按中文） */
  i18n: ServiceSelection<I18nService>;
  /**
   * storage 的业务句柄，按 URI 路由到对应根：转发里的语音转码写 tmp 根（媒体存在哪由 expandForwards 收到的 store 定）。
   * 缺对应根时抛错，落盘回退原始 src。
   */
  storage: StorageService;
  processService: ServiceSelection<ProcessService>;
  /** 转发里媒体的网址来自外来消息：经它当不可信网址取 */
  network: Pick<Network, 'fetchUntrusted'>;
  forwardCfg: ForwardConfig;
  /** 单附件落盘字节上限（与入站附件缓存同源） */
  attachmentMaxBytes: number;
  /** 本插件这次激活的中止信号：停用、停机时转发内媒体的下载、转码、识别与摘要的模型调用随之停下 */
  signal: AbortSignal;
  /** 没有网址的文件节点按文件号换下载地址，用收件会话换。 */
  fileUrl: (state: TState, sessionId: string, fileId: string) => Promise<string>;
  /** 调用 OneBot action 的回调（已绑定到具体的连接状态） */
  sendAction: (state: TState, action: string, params: Record<string, unknown>) => Promise<unknown>;
}

interface ForwardExpander<TState> {
  /** 取收到过的转发条目（展开了的带展开结果）：按持久化条目查各实例的收件会话；没收到过的没有 */
  getOrLoadForward(id: string): Promise<ForwardEntry | undefined>;
  /**
   * 展开消息段里的各段转发，按出现先后交出（同一 id 只交一次），各项是给模型的信封加给界面的事实；正文里它们的占位由归档文本
   * 换回展开。各段（连同嵌套在里面的）都记下这个会话收到了它。转发里的媒体经 store 存：收消息时是这一条消息的附件的存法，
   * 随它丢弃时一并删掉、还在路上时清理不删。补存档不传 store，只登记收件。messageId 是带着这些段的消息的平台 id。没有 forward 段
   * 时交空数组
   */
  expandForwards(
    state: TState,
    segments: OneBotMessageSegment[],
    sessionId: string,
    store?: StoreAttachment,
    messageId?: string,
  ): Promise<ForwardedChat[]>;
  /**
   * 清空转发原文：本展开器的内存缓存与持久化层（/clear all 用），返回持久化层删除的条数。
   * 会话级清理不清除转发条目。
   */
  clearAll(): Promise<number>;
  /** 等在后台写的转发原文（持久化与过期清理）都落定：本插件关闭时调 */
  settled(): Promise<void>;
}

const FORWARD_CACHE_TTL_MS = 60 * 60 * 1000;
/** 转发条目的保留期为七天。 */
const FORWARD_PERSIST_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * 两次回收之间的最小间隔。保留期是 7 天，每小时扫一次已经比需要的密 168 倍；
 * 而每次扫的代价是把整表连完整原文读回来（见 sweepPersisted）。
 */
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const FORWARD_METADATA_NS = 'onebot:forward';
/**
 * 多个实例可写同一份记忆。按提供者排队，回收扫描与删除之间不能插入同一 id 的新收件。进程内本模块的各份共用（经全局符号表取同一个
 * 对象）：从市场更新本插件时换上的新代码是另起的一份模块，先换好的实例与还在收尾的照样排同一队
 */
const FORWARD_WRITES = Symbol.for('@aalis/plugin-adapter-onebot.forwardWrites');
const kept = globalThis as Record<symbol, Tails | undefined>;
kept[FORWARD_WRITES] ??= new Map();
const forwardWrites = kept[FORWARD_WRITES];

/**
 * 把一个异步函数包成"同时最多 N 路"的并发受限版本，排队的按调用先后。
 * 用于合并转发内大量图片识别请求与她回复里媒体标记的下载削峰，避免压垮上游 / 触发限流、占满内存。
 */
export function createConcurrencyLimited<TArg, TRet>(
  fn: (arg: TArg) => Promise<TRet>,
  limit: number,
): (arg: TArg) => Promise<TRet> {
  let active = 0;
  const queue: Array<() => void> = [];
  const acquire = (): Promise<void> => {
    if (active < limit) {
      active++;
      return Promise.resolve();
    }
    return new Promise<void>(resolve => {
      queue.push(() => {
        active++;
        resolve();
      });
    });
  };
  const release = (): void => {
    active--;
    const next = queue.shift();
    if (next) next();
  };
  return async (arg: TArg) => {
    await acquire();
    try {
      return await fn(arg);
    } finally {
      release();
    }
  };
}

/**
 * 向实现端取一条合并转发的内容：按 OneBot v11 标准的参数名 id 调 get_forward_msg（NapCat 也收它），失败原样抛出。send 是发请求的
 * 函数，随不随停用落定由它定
 */
export function fetchForward<TState>(
  send: (state: TState, action: string, params: Record<string, unknown>) => Promise<unknown>,
  state: TState,
  id: string,
): Promise<unknown> {
  return send(state, 'get_forward_msg', { id });
}

function pendingForward(id: string): ForwardedChat {
  return { id, content: forwardPlaceholder(id) };
}

/**
 * 合并转发展开器工厂。
 *
 * 收到一条带 forward 段的消息时，立即递归拉取原文、做图像识别、生成摘要，
 * 并把完整原文写入此缓存（也会同步到 MemoryService.saveMetadata 做持久化），
 * 这样：
 *   1) LLM 在对话上下文里看到的是"信封 + 摘要"，不被超长原文淹没；
 *   2) 想看细节时调 onebot_get_forward_msg 工具直接命中缓存/持久化层；
 *   3) 展开随 inbound:message 的 forwards 交出，存档拼回正文里占位的位置，随历史归档进入向量库，被语义召回。
 * 每个收到的转发 id（不论展开没展开）都在同一份缓存里记下收到它的会话，工具取原文时按它们过取用判定。
 *
 * 展开结果在内存缓存 1 小时，按编号查收件时读取 memory 元数据。
 */
export function createForwardExpander<TState>(deps: ForwardExpanderDeps<TState>): ForwardExpander<TState> {
  const {
    logger,
    memory,
    media,
    llm,
    i18n,
    storage,
    processService,
    network,
    sendAction,
    forwardCfg,
    attachmentMaxBytes,
    signal,
  } = deps;
  type Cached = { entry: ForwardEntry; expiresAt: number; writing?: Promise<void> };
  const forwardCache = new Map<string, Cached>();
  /** 在后台写的转发原文（持久化与过期清理）：本插件关闭时等它们落定 */
  const persisting = new Set<Promise<void>>();
  let generation = 0;
  let clearing: Promise<number> | undefined;
  const obsolete = (started: number) => started !== generation || signal.aborted;
  /** 上次回收过期持久化条目的时刻。0 = 本次启动还没扫过，首条消息即扫一次。 */
  let lastSweepAt = 0;

  function getCachedForward(id: string): ForwardEntry | undefined {
    const c = forwardCache.get(id);
    if (!c) return undefined;
    if (c.expiresAt < Date.now()) {
      forwardCache.delete(id);
      return undefined;
    }
    return c.entry;
  }

  function setCachedForward(id: string, entry: ForwardEntry, expiresAt = Infinity) {
    const now = Date.now();
    const cached: Cached = { entry, expiresAt: Math.min(now + FORWARD_CACHE_TTL_MS, expiresAt) };
    forwardCache.set(id, cached);
    for (const [k, v] of forwardCache) if (v.expiresAt < now) forwardCache.delete(k);
    return cached;
  }

  /**
   * 回收过期的持久化条目。**惰性触发 + 限频**。
   *
   * 惰性：跟在写入之后跑，不另设定时器——没有消息进来就没有增长，也就不需要清理。
   *
   * 限频是必须的，不是优化。`listMetadata` 没有投影，一次调用会把整表连**完整原文**
   * 一起读回来并逐条 JSON.parse；实测库内 2000 条时每次约 5.69 MB / 41 ms。跟在每条
   * 合并转发之后跑，就是拿一个 O(全表) 的读换删 0 条——保留期是 7 天，绝大多数调用什么
   * 也删不掉。按 `SWEEP_INTERVAL_MS` 限频后，同样的清理效果只需 1/N 的代价。
   *
   * 单次 `commitMetadata` 批量删除而非逐条 delete。原子性**按后端分档**（见 api-memory
   * 契约）：sqlite/inmemory 真原子，mongodb 只保证按序执行遇错即停。对本场景够用——
   * 回收是幂等的，这次没删干净下次还会再扫。
   */
  async function sweepPersisted(store: MemoryService): Promise<void> {
    const now = Date.now();
    if (now - lastSweepAt < SWEEP_INTERVAL_MS) return;
    lastSweepAt = now;
    try {
      const cutoff = Date.now() - FORWARD_PERSIST_TTL_MS;
      const stale = (await store.listMetadata(FORWARD_METADATA_NS)).filter(e => e.updatedAt < cutoff);
      if (stale.length === 0) return;
      await store.commitMetadata(stale.map(e => ({ op: 'del', namespace: FORWARD_METADATA_NS, key: e.key })));
      logger.debug(`forward metadata 已回收 ${stale.length} 条过期原文`);
    } catch (err) {
      logger.debug(`forward metadata 回收失败: ${err}`);
    }
  }

  function clearAll(): Promise<number> {
    if (clearing) return clearing;
    generation++;
    forwardCache.clear();
    // 已排队的写入先落定，清理期间来的读取等删除完成再查。
    clearing = Promise.all(persisting)
      .then(async () => {
        const store = memory.list()[0]?.use ?? memory.use;
        const [keys] = await clearMetadataNamespaces(store, [FORWARD_METADATA_NS], logger);
        return keys.length;
      })
      .finally(() => {
        clearing = undefined;
      });
    return clearing;
  }

  /** 只读有效期内的条目。缺少收件会话时，展开结果按空会话列表判定取用，纯收件记录按没收到过处理。 */
  async function loadPersistedForward(store: MemoryService, id: string) {
    const strings = (value: unknown) =>
      Array.isArray(value) ? value.filter((s): s is string => typeof s === 'string') : [];
    // 按 id 读取拿不到元数据的更新时间，在条目里记下保存时刻，避免为查一条而读全部原文。
    const { savedAt, ...data } = (await store.getMetadata(FORWARD_METADATA_NS, id)) ?? {};
    if (!Number.isSafeInteger(savedAt)) return undefined;
    const expiresAt = (savedAt as number) + FORWARD_PERSIST_TTL_MS;
    if (expiresAt < Date.now()) return undefined;
    const sessionIds = strings(data.sessionIds);
    if (typeof data.fullText === 'string') {
      const entry: ForwardEntry = {
        ...(data as unknown as ForwardExpansion),
        nested: strings(data.nested),
        sessionIds,
      };
      return { entry, expiresAt };
    }
    if (!sessionIds.length) return undefined;
    const { messageIds, views } = data as ForwardEntry;
    const entry: ForwardEntry = { sessionIds, ...(messageIds && { messageIds }), ...(views && { views }) };
    return { entry, expiresAt };
  }

  async function getOrLoadForward(id: string): Promise<ForwardEntry | undefined> {
    if (clearing) await clearing;
    const started = generation;
    await forwardCache.get(id)?.writing;
    const cached = getCachedForward(id);
    if (obsolete(started) || !memory.present) return cached;
    const persisted = await loadPersistedForward(memory.use, id).catch((err: unknown) => {
      logger.debug(`forward metadata 读取失败 id=${id}: ${err}`);
      return undefined;
    });
    if (obsolete(started)) return undefined;
    const current = getCachedForward(id);
    if (current !== cached) return current;
    // 没存成的只在内存里有
    return persisted ? setCachedForward(id, persisted.entry, persisted.expiresAt).entry : cached;
  }

  /** 只把本次收件与本会话的展开合入各自的最新记录，其他会话的视图以各自存储里的为准。 */
  function remember(
    id: string,
    sessionId: string,
    { messageId, expansion }: { messageId?: string; expansion?: ForwardExpansion },
  ): void {
    const entry = getCachedForward(id);
    const known = messageId === undefined || entry?.messageIds?.[sessionId] === messageId;
    if (!expansion && known && entry?.sessionIds.includes(sessionId)) return;
    function merge(base?: ForwardEntry): ForwardEntry {
      const messageIds = messageId === undefined ? base?.messageIds : { ...base?.messageIds, [sessionId]: messageId };
      const received = {
        sessionIds: [...new Set([...(base?.sessionIds ?? []), sessionId])],
        ...(messageIds && { messageIds }),
      };
      if (!expansion) return { ...base, ...received };
      if (expansion.refs || base?.views) return { ...received, views: { ...base?.views, [sessionId]: expansion } };
      return { ...expansion, ...received };
    }
    const local = setCachedForward(id, merge(entry));
    const provider = memory.list()[0];
    if (!provider) return;
    const store = provider.use;
    // 读取失败时不能用本地副本覆盖记忆。
    const work = inOrder(forwardWrites, provider.id, async () => async () => {
      const saved = merge((await loadPersistedForward(store, id))?.entry);
      await store.saveMetadata(FORWARD_METADATA_NS, id, { ...saved, savedAt: Date.now() });
      // 后续收件或清理会替换或移除这个缓存项，迟到的写入不能把它放回去。
      local.entry = saved;
      await sweepPersisted(store);
    }).catch((err: unknown) => logger.debug(`forward metadata 持久化失败 id=${id}: ${err}`));
    local.writing = work;
    persisting.add(work);
    void work.then(() => persisting.delete(work));
  }

  const pickChatModel = chatModelPicker(llm, () => logger.warn('没有可用的对话模型，转发摘要跳过'));

  /**
   * 用 LLM 给一段 forward 原文生成摘要；失败/没有能对话的模型则返回 null。模型取 llm 服务给本插件挑的能对话的那一个
   * （见 chatModelPicker）。输出上限不另设、用模型自己的：会思考的模型把思考也算在上限里，思考多长由模型定，写死的小上限会被
   * 思考用光、正文为空；摘要的长度由提示里的目标字数管。模型没写完就停下（见 CUT_SHORT）时末尾标出截断，标记与摘要的输出语言按
   * 同一读者（host），带标记的摘要照常进缓存
   */
  async function summarizeForward(
    sessionId: string,
    text: string,
    hint: Pick<ExpandedForward, 'count' | 'participants' | 'unlisted'>,
  ): Promise<string | null> {
    if (!forwardCfg.summarize) return null;

    const entry = pickChatModel();
    if (!entry) return null;
    const model = entry.use;

    const inputLimit = forwardCfg.summaryInputLimit;
    const trimmedInput = inputLimit > 0 ? truncateCodePoints(text, inputLimit, '\n…（原文已截断）') : text;

    const userPrompt = `合并转发包含 ${hint.count} 条消息，主要参与人：${participantsForModel(hint) || '未知'}。\n目标字数：≤${forwardCfg.summaryMaxChars} 个字符（可超出 10% 以完整保留互动结构）。\n\n原文：\n${trimmedInput}`;

    try {
      // 摘要 prompt：用户可通过 forward.summaryPrompt 覆盖默认值，默认 prompt
      // 明确要求保留多人互动结构，避免压成一句的退化摘要。
      const sys =
        forwardCfg.summaryPrompt && forwardCfg.summaryPrompt.trim().length > 0
          ? forwardCfg.summaryPrompt
          : defaultForwardSummaryPrompt(outputLanguageFor(i18n, { host: true }, 'zh-CN'));
      const resp = await model.chat({
        messages: [
          { role: 'system', content: sys },
          { role: 'user', content: userPrompt },
        ],
        temperature: 0.3,
        think: model.thinking?.background,
        sessionId,
        purpose: '转发摘要',
        signal,
      });
      const out = (resp.content ?? '').trim();
      if (!out) {
        logger.debug(`forward 摘要返回空内容: model=${entry.id}, chars=${forwardCfg.summaryMaxChars}`);
        return null;
      }
      const note = CUT_SHORT.get(resp.finishReason);
      if (!note) return out;
      return localizeFor(
        i18n,
        t(note, { summary: out }),
        { host: true },
        {
          onError: err => logger.warn(`按全局层的语言渲染摘要的截断标记出错，按原文写: ${err}`),
        },
      );
    } catch (err) {
      signal.throwIfAborted();
      logger.warn(`forward 摘要生成失败: ${err}`);
      return null;
    }
  }

  /** 转发媒体落盘的下载并发（纯网络 IO，与模型识别并发解耦） */
  const MEDIA_DOWNLOAD_CONCURRENCY = 4;

  /**
   * 转发媒体两阶段解析器工厂（每条消息一个，识别信号量在同消息的多条转发间共享）。
   *
   * 阶段一：全部任务并发落盘（下载信号量），趁展开瞬间 URL 尚新鲜——QQ 媒体 URL 的
   * rkey 短时效，识别队列可能排几分钟到几小时，排到时地址可能已经失效。
   * 落盘失败回退原始 src（识别侧自行再试），渲染时不带引用。
   * 阶段二：模型识别（识别信号量 = imageRecognitionConcurrency，本机视觉产能有限，
   * 转发批量识别是后台工作，靠低并发给实时入站识别让行）。图片按会话的后台识图设置处理，视频按视频识别模式和
   * 可用模型处理。识别失败的只写引用、记一条 warn。
   * 识别共用 media 的一条消息的识别上限（recognitionTimeoutMs，从造这个解析器算，一次 expandForwards 一个）：这条消息交出之前
   * 同一会话后到的都等它，识别卡住不能一直挡着。到时还在识别的不再等（不理会中止信号的也不等）、交给它的信号随之断开，还没轮到的不再开始，都按
   * 识别失败处理，warn 写识别超时。
   * 单条转发识别数量受 recognitionMaxItems 截断，超出项保持占位符。
   */
  function createMediaResolver(
    state: TState,
    store: StoreAttachment,
    mediaSvc: MediaService | undefined,
    sessionId: string,
  ): (tasks: ForwardMediaTask[]) => Promise<Map<string, ResolvedForwardMedia>> {
    // 全身 try：任何单点异常（含服务解析）都只降级本项为原始 src，绝不让整批 Promise.all 崩掉
    const download = createConcurrencyLimited(async (task: ForwardMediaTask): Promise<string | null> => {
      try {
        const src = task.src || (await deps.fileUrl(state, sessionId, task.fileId!));
        if (!src) return null;
        const proc = processService.use;
        const local = await cacheOneAttachment(
          storage,
          proc,
          network,
          task.kind,
          src,
          task.name,
          store,
          attachmentMaxBytes,
          signal,
          warnNotStored(logger, task.kind),
        );
        // 落盘成功即登记「原始 URL → 落盘 ref」描述缓存别名：识别阶段按落盘 ref 写入的
        // 描述，此后经原始 URL（引用消息手里只有它）也查得到。
        if (local && task.kind !== 'file') rememberLandedAlias(mediaSvc, src, local);
        return local;
      } catch {
        return null;
      }
    }, MEDIA_DOWNLOAD_CONCURRENCY);

    const within = mediaSvc ? AbortSignal.any([signal, AbortSignal.timeout(mediaSvc.recognitionTimeoutMs)]) : signal;
    const recognize = createConcurrencyLimited(
      async (input: { kind: ForwardMediaTask['kind']; src: string }): Promise<string | undefined> => {
        if (!mediaSvc) return;
        try {
          within.throwIfAborted();
          const options = { sessionId, signal: within };
          return await settleBy(
            input.kind === 'image'
              ? mediaSvc.describeImage(input.src, { ...options, background: true })
              : input.kind === 'audio'
                ? mediaSvc.transcribe({ kind: 'audio', data: input.src }, options)
                : mediaSvc.describeVideo(input.src, options),
            within,
          );
        } catch (err) {
          // 随停用中止的不是识别失败：不告警
          if (!signal.aborted) {
            const reason = within.aborted
              ? `识别超时（${mediaSvc.recognitionTimeoutMs / 1000} 秒）`
              : err instanceof Error
                ? err.message
                : String(err);
            logger.warn(`合并转发里的媒体没识别出来 [${input.kind}]: ${reason}（session=${sessionId}）`);
          }
        }
      },
      forwardCfg.imageRecognitionConcurrency,
    );

    return async (tasks: ForwardMediaTask[]): Promise<Map<string, ResolvedForwardMedia>> => {
      const results = new Map<string, ResolvedForwardMedia>();
      const cap = forwardCfg.recognitionMaxItems;
      let count = 0;
      const active = cap > 0 ? tasks.filter(task => task.kind === 'file' || ++count <= cap) : tasks;
      if (active.length < tasks.length) {
        logger.info(`合并转发媒体识别超出上限（${count} 项 > ${cap}），后 ${count - cap} 项按占位符保留`);
      }
      await Promise.all(
        active.map(async task => {
          const ref = (await download(task)) ?? undefined;
          const desc = task.kind === 'file' ? undefined : await recognize({ kind: task.kind, src: ref ?? task.src });
          results.set(task.token, { desc, ref });
        }),
      );
      return results;
    };
  }

  async function attachmentsPresent(refs: string[]): Promise<boolean> {
    if (!refs.length) return false;
    for (const ref of refs) {
      try {
        if ((await storage.stat(ref)).isDirectory) return false;
      } catch (err) {
        if (!isStorageNotFound(err)) logger.warn(`核对转发附件失败 ${ref}: ${err}`);
        return false;
      }
    }
    return true;
  }

  /**
   * 完整原文写入 forwardCache 与 memory metadata。顶层拉取失败、什么也没展开出来与展开出错时不带事实、条目里不带展开结果（只记
   * 收到它的会话），展开写明原因；关掉展开时各项的展开就是占位本身（归档正文因此带占位），同样只记会话。
   *
   * 优先使用消息段里随帧带来的 inline content（部分 NapCat 版本会内嵌），
   * 这种情况下顶层无需走网络。
   */
  async function expandForwards(
    state: TState,
    segments: OneBotMessageSegment[],
    sessionId: string,
    store?: StoreAttachment,
    messageId?: string,
  ): Promise<ForwardedChat[]> {
    const started = generation;
    const stopped = () => obsolete(started);
    const forwards = collectForwardSegments(segments);
    const ids = new Set(forwards.map(f => f.id));
    if (ids.size === 0) return [];
    const own = new Set(ids);
    // 先登记收件。
    async function receive(id: string) {
      const entry = getCachedForward(id) ?? (await getOrLoadForward(id));
      if (!stopped()) remember(id, sessionId, own.has(id) ? { messageId } : {});
      return entry;
    }
    if (!store || !forwardCfg.enabled) {
      const placeholders = store ? Array.from(ids, pendingForward) : [];
      // 只登记随消息收到的转发。即使 id 相同，也要遍历每份节点里的内层转发。
      collectInlineIds(
        forwards.flatMap(f => f.inlineNodes ?? []),
        ids,
      );
      await Promise.all(Array.from(ids, receive));
      return placeholders;
    }
    const inlineMap = new Map<string, unknown[]>();
    for (const f of forwards) if (f.inlineNodes) inlineMap.set(f.id, f.inlineNodes);

    const resolveMedia = createMediaResolver(state, store, media.present ? media.use : undefined, sessionId);

    // 各条转发并行取源、落盘，共享识别并发上限，后面的下载不等前面的识别。
    return Promise.all(
      Array.from(ids, async (id): Promise<ForwardedChat> => {
        const startedAt = Date.now();
        const settled = (chat: ForwardedChat, reused?: true): ForwardedChat => ({
          ...chat,
          expansion: { startedAt, endedAt: Date.now(), ...(reused ? { reused } : {}) },
        });
        try {
          const entry = await receive(id);
          const view = entry?.views?.[sessionId] ?? entry;
          const cached = view?.fullText !== undefined && (!view.refs || (await attachmentsPresent(view.refs)));
          if (stopped()) return pendingForward(id);
          let expanded: ExpandedForward;
          if (cached) expanded = { id, ...view };
          else {
            // 别的会话的附件不能复用，但已知的内层编号同样属于本次收件。
            if (entry?.views) {
              const known = new Set(Object.values(entry.views).flatMap(v => v.nested));
              await Promise.all(Array.from(known, receive));
              if (stopped()) return pendingForward(id);
            }
            let fetchFailure: unknown;
            expanded = await expandForward(id, inlineMap.get(id) ?? null, {
              fetchForward: (childId: string) =>
                fetchForward(sendAction, state, childId).catch((err: unknown) => {
                  if (stopped()) return null;
                  logger.warn(`get_forward_msg 失败 id=${childId}: ${err}`);
                  if (childId === id) fetchFailure = err;
                  return null;
                }),
              resolveMedia,
              maxDepth: forwardCfg.maxDepth,
              maxNodesPerLevel: forwardCfg.maxNodesPerLevel,
            });
            if (stopped()) return pendingForward(id);
            if (fetchFailure !== undefined) {
              const reason = escapeMarkup(fetchFailure instanceof Error ? fetchFailure.message : String(fetchFailure));
              return settled({ id, content: `<forward id="${id}">[合并转发消息：拉取失败：${reason}]</forward>` });
            }
            if (expanded.count === 0) return settled({ id, content: forwardedChat(expanded, null).content });
          }
          await Promise.all(expanded.nested.map(receive));
          if (stopped()) return pendingForward(id);
          if (cached) {
            logger.debug(`合并转发命中缓存 id=${id} | session=${sessionId}`);
            return settled(forwardedChat(expanded, view.summary), true);
          }
          const summary = await summarizeForward(sessionId, expanded.fullText, expanded);
          if (stopped()) return pendingForward(id);
          const { id: _id, ...forward } = expanded;
          remember(id, sessionId, { expansion: { ...forward, summary } });

          const truncFlag = expanded.truncatedDepth || expanded.truncatedNodes ? ' [truncated]' : '';
          const fullPreview = (summary ?? expanded.fullText).replace(/\n/g, ' ');
          logger.debug(
            `forward 展开完成 id=${id} count=${expanded.count} participants=[${participantsForModel(expanded)}]` +
              ` summary=${summary ? `${summary.length}字` : 'null'}${truncFlag} content="${fullPreview}"`,
          );

          return settled(forwardedChat(expanded, summary));
        } catch (err) {
          // 被停用打断的这一段留占位，同一条消息里别的段照常交出
          if (stopped()) return pendingForward(id);
          logger.warn(`forward 展开失败 id=${id}: ${err}`);
          return settled({ id, content: `<forward id="${id}">[合并转发消息：展开过程出错]</forward>` });
        }
      }),
    );
  }

  return {
    getOrLoadForward,
    expandForwards,
    clearAll,
    async settled() {
      while (persisting.size > 0) await Promise.all(persisting);
    },
  };
}
