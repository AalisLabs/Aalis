import { type I18nService, localizeFor, outputLanguageFor } from '@aalis/api-i18n';
import { type ChatResponse, chatModelPicker, type LLMModel } from '@aalis/api-llm';
import { type MediaService, settleBy } from '@aalis/api-media';
import { clearMetadataNamespaces, type MemoryService } from '@aalis/api-memory';
import type { Network } from '@aalis/api-network';
import { participantsForModel } from '@aalis/api-platform';
import type { ProcessService } from '@aalis/api-process';
import type { StorageService } from '@aalis/api-storage';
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
type ForwardExpansion = ExpandedForward & { summary: string | null };

/**
 * 一个会话收到过的一条合并转发。不论展开没展开、获取成功与否都记——关掉展开的、顶层获取失败的、展开出错的与嵌套在里面的同样记；工具按 id
 * 取原文时按收到它的会话过取别的会话的规则，从没收到过的判不出
 */
type ForwardRecord = {
  id: string;
  sessionId: string;
  /** 带着它的那条消息的平台 id（几条都带着它时是最后收到的），嵌套在里面的没有 */
  messageId?: string;
  /** 展开了的才有 */
  expansion?: ForwardExpansion;
};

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
  /** 单附件落盘字节上限（与入站附件缓存同源，取自 attachmentCache） */
  attachmentMaxBytes: number;
}

/**
 * 展开器要用到的能力。逐项传入而非整包转交：这里只碰日志、五个服务的选择层与 storage、网络服务的业务句柄，
 * 每次调用都打到当时选中的那一家（展开发生在消息到达时，提供者可能已换人）。
 */
interface ForwardExpanderDeps<TState> {
  logger: Logger;
  /** 收到过的转发与展开出的原文存在它的元数据里 */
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
  /** 读此刻的配置：每次展开在开头读一次，这一次都用它 */
  readConfig: () => ForwardConfig;
  /** 本插件这次激活的中止信号：停用、停机时转发内媒体的下载、转码、识别与摘要的模型调用随之停下 */
  signal: AbortSignal;
  /** 没有网址的文件与图片按文件号换下载地址，文件用收件会话换 */
  fileUrl: (state: TState, sessionId: string, fileId: string, kind: ForwardMediaTask['kind']) => Promise<string>;
  /** 调用 OneBot action 的回调（已绑定到具体的连接状态） */
  sendAction: (state: TState, action: string, params: Record<string, unknown>) => Promise<unknown>;
}

interface ForwardExpander<TState> {
  /** 收到过它的会话，各带着它的那条消息的 id：sessionId 自己收到过时只交它，没有时交别的各个 */
  receipts(id: string, sessionId: string): Promise<Array<Pick<ForwardRecord, 'sessionId' | 'messageId'>>>;
  /**
   * 会话 sessionId 收到过的一条的展开；还没展开过的当场展开（媒体经 store 存，不写摘要）并记下，取不到原文时抛错。stop 断开时停下
   */
  read(
    state: TState,
    id: string,
    sessionId: string,
    store: StoreAttachment,
    stop: AbortSignal,
  ): Promise<ForwardExpansion>;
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
  /** 清空各会话收到过的转发与原文（/clear all 用），返回删除的条数；在展开的不再记下。会话级清理不清除 */
  clearAll(): Promise<number>;
}

/** 转发条目的保留期为七天。 */
const FORWARD_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** 两次回收之间的最小间隔：保留期是 7 天，每次扫要把整个命名空间连完整原文读回来 */
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const FORWARD_METADATA_NS = 'onebot:forward';
const recordKey = (id: string, sessionId: string) => `${sessionId} ${id}`;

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

function pendingForward(id: string): ForwardedChat {
  return { id, content: forwardPlaceholder(id) };
}

/**
 * 合并转发展开器工厂。
 *
 * 收到一条带 forward 段的消息时，立即递归拉取原文、做图像识别、生成摘要，并把完整原文按会话与转发 id 写进 memory 元数据：
 *   1) LLM 在对话上下文里看到的是"信封 + 摘要"，不被超长原文淹没；
 *   2) 想看细节时调 onebot_get_forward_msg 工具取回原文；
 *   3) 展开随 inbound:message 的 forwards 交出，存档拼回正文里占位的位置，随历史归档进入向量库，被语义召回。
 */
export function createForwardExpander<TState>(deps: ForwardExpanderDeps<TState>): ForwardExpander<TState> {
  const { logger, memory, media, llm, i18n, storage, processService, network, sendAction, readConfig, signal } = deps;
  /** 清空过几次：清空之前开始展开的不再记下 */
  let clears = 0;
  /** 上次回收过期条目的时刻。0 = 本次启动还没扫过 */
  let lastSweepAt = 0;
  /** 正在写摘要的各条：同一会话里同一份又来了（发完马上被引用）的等它写完，用它的 */
  const summarizing = new Map<string, Promise<unknown>>();

  async function recordOf(id: string, sessionId: string): Promise<ForwardRecord | undefined> {
    return (await memory.use.getMetadata(FORWARD_METADATA_NS, recordKey(id, sessionId))) as ForwardRecord | undefined;
  }

  /** 记下这个会话收到了它，已记着的别的字段照留。写不进的只记日志，消息照常交出；停用、清空之后不写 */
  async function remember(record: ForwardRecord, started: number): Promise<void> {
    const { id, sessionId } = record;
    try {
      const known = await recordOf(id, sessionId);
      if (started !== clears || signal.aborted) return;
      await memory.use.saveMetadata(FORWARD_METADATA_NS, recordKey(id, sessionId), { ...known, ...record });
      await sweep(memory.use).catch(err => logger.debug(`合并转发的过期原文没能回收: ${err}`));
    } catch (err) {
      logger.warn(`合并转发没能记下 id=${id}: ${err}`);
    }
  }

  /**
   * 回收过期的条目：跟在写入之后跑，不另设定时器，没有消息进来就没有增长。必须限频：`listMetadata` 没有投影，一次把整个命名空间连完整原文
   * 读回来逐条解析，实测 2000 条时每次约 5.69 MB、41 毫秒，而绝大多数时候什么也删不掉
   */
  async function sweep(store: MemoryService): Promise<void> {
    const now = Date.now();
    if (now - lastSweepAt < SWEEP_INTERVAL_MS) return;
    lastSweepAt = now;
    const stale = (await store.listMetadata(FORWARD_METADATA_NS)).filter(e => e.updatedAt < now - FORWARD_TTL_MS);
    if (stale.length === 0) return;
    await store.commitMetadata(stale.map(e => ({ op: 'del', namespace: FORWARD_METADATA_NS, key: e.key })));
    logger.debug(`合并转发已回收 ${stale.length} 条过期原文`);
  }

  const pickChatModel = chatModelPicker(llm, () => logger.warn('没有可用的对话模型，转发摘要跳过'));

  /**
   * 用 LLM 给一段 forward 原文生成摘要；失败/没有能对话的模型则返回 null。模型取 llm 服务给本插件挑的能对话的那一个
   * （见 chatModelPicker）。输出上限不另设、用模型自己的：会思考的模型把思考也算在上限里，思考多长由模型定，写死的小上限会被
   * 思考用光、正文为空；摘要的长度由提示里的目标字数管。模型没写完就停下（见 CUT_SHORT）时末尾标出截断，标记与摘要的输出语言按
   * 同一读者（host）。这个会话先前收到它时写过的（written）直接用，不再叫模型
   */
  async function summarizeForward(
    config: ForwardConfig,
    sessionId: string,
    expanded: ExpandedForward,
    written: string | null | undefined,
  ): Promise<string | null> {
    if (!config.summarize) return null;
    if (written) {
      logger.debug(`转发摘要命中缓存 id=${expanded.id} | session=${sessionId}`);
      return written;
    }

    const entry = pickChatModel();
    if (!entry) return null;
    const model = entry.use;

    const inputLimit = config.summaryInputLimit;
    const trimmedInput =
      inputLimit > 0 ? truncateCodePoints(expanded.fullText, inputLimit, '\n…（原文已截断）') : expanded.fullText;

    const userPrompt = `合并转发包含 ${expanded.count} 条消息，主要参与人：${participantsForModel(expanded) || '未知'}。\n目标字数：≤${config.summaryMaxChars} 个字符（可超出 10% 以完整保留互动结构）。\n\n原文：\n${trimmedInput}`;

    try {
      // 摘要 prompt：用户可通过 forward.summaryPrompt 覆盖默认值，默认 prompt
      // 明确要求保留多人互动结构，避免压成一句的退化摘要。
      const sys =
        config.summaryPrompt && config.summaryPrompt.trim().length > 0
          ? config.summaryPrompt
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
        logger.debug(`forward 摘要返回空内容: model=${entry.id}, chars=${config.summaryMaxChars}`);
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
   * 转发媒体两阶段解析器工厂（每条消息、每次当场展开一个，识别信号量在同消息的多条转发间共享）。
   *
   * 阶段一：全部任务并发落盘（下载信号量），趁展开瞬间 URL 尚新鲜——QQ 媒体 URL 的
   * rkey 短时效，识别队列可能排几分钟到几小时，排到时地址可能已经失效。
   * 落盘失败回退原始 src（识别侧自行再试），渲染时不带引用。
   * 阶段二：模型识别（识别信号量 = imageRecognitionConcurrency，本机视觉产能有限，
   * 转发批量识别是后台工作，靠低并发给实时入站识别让行）。图片按会话的后台识图设置处理，视频按视频识别模式和
   * 可用模型处理。识别失败的只写引用、记一条 warn。
   * 识别共用 media 的一条消息的识别上限（recognitionTimeoutMs，从造这个解析器算）：这条消息交出之前
   * 同一会话后到的都等它，识别卡住不能一直挡着。到时还在识别的不再等（不理会中止信号的也不等）、交给它的信号随之断开，还没轮到的不再开始，都按
   * 识别失败处理，warn 写识别超时。
   * 单条转发识别数量受 recognitionMaxItems 截断，超出项保持占位符。
   */
  function createMediaResolver(
    config: ForwardConfig,
    state: TState,
    store: StoreAttachment,
    sessionId: string,
    stop: AbortSignal,
  ): (tasks: ForwardMediaTask[]) => Promise<ResolvedForwardMedia[]> {
    const mediaSvc = media.present ? media.use : undefined;
    // 全身 try：任何单点异常（含服务解析）都只降级本项为原始 src，绝不让整批 Promise.all 崩掉
    const download = createConcurrencyLimited(async (task: ForwardMediaTask): Promise<string | null> => {
      try {
        const src = task.src || (await deps.fileUrl(state, sessionId, task.fileId!, task.kind));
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
          config.attachmentMaxBytes,
          stop,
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

    const within = mediaSvc ? AbortSignal.any([stop, AbortSignal.timeout(mediaSvc.recognitionTimeoutMs)]) : stop;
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
          // 随停用、调用停下中止的不是识别失败：不告警
          if (!stop.aborted) {
            const reason = within.aborted
              ? `识别超时（${mediaSvc.recognitionTimeoutMs / 1000} 秒）`
              : err instanceof Error
                ? err.message
                : String(err);
            logger.warn(`合并转发里的媒体没识别出来 [${input.kind}]: ${reason}（session=${sessionId}）`);
          }
        }
      },
      config.imageRecognitionConcurrency,
    );
    /** 同一张图发了几次的只识别一次：存下的地址按内容取，同一份内容是同一个 */
    const recognized = new Map<string, ReturnType<typeof recognize>>();

    return tasks => {
      const cap = config.recognitionMaxItems;
      let count = 0;
      const results = tasks.map(async (task): Promise<ResolvedForwardMedia> => {
        if (task.kind !== 'file' && ++count > cap && cap > 0) return {};
        const ref = (await download(task)) ?? undefined;
        const src = ref ?? task.src;
        if (!src || task.kind === 'file') return { ref };
        const key = `${task.kind}|${src}`;
        const work = recognized.get(key) ?? recognize({ kind: task.kind, src });
        recognized.set(key, work);
        return { desc: await work, ref };
      });
      if (cap > 0 && count > cap) {
        logger.info(`合并转发媒体识别超出上限（${count} 项 > ${cap}），后 ${count - cap} 项按占位符保留`);
      }
      return Promise.all(results);
    };
  }

  /** 取原文，连同里面的媒体与嵌套的转发展开；取不到原文、停下时抛错 */
  async function expand(
    { maxDepth, maxNodesPerLevel }: ForwardConfig,
    state: TState,
    id: string,
    nodes: unknown[] | null,
    resolveMedia: ReturnType<typeof createMediaResolver>,
    stop: AbortSignal,
  ): Promise<ExpandedForward> {
    stop.throwIfAborted();
    let failure: unknown;
    const expanded = await expandForward(id, nodes, {
      // 按 OneBot v11 标准的参数名 id 调（NapCat 也收它）
      fetchForward: childId =>
        sendAction(state, 'get_forward_msg', { id: childId }).catch((err: unknown) => {
          if (childId === id) failure = err;
          else if (!stop.aborted) logger.warn(`get_forward_msg 失败 id=${childId}: ${err}`);
          return null;
        }),
      resolveMedia,
      maxDepth,
      maxNodesPerLevel,
    });
    stop.throwIfAborted();
    if (failure !== undefined) throw failure;
    return expanded;
  }

  /**
   * 先把收到的各段与随消息带来的内层都记下（关掉展开的、没展开的各层也记）。消息段里随帧带来 inline content 的（部分 NapCat 版本会内嵌），
   * 顶层不走网络。取不到原文的展开写明原因；关掉展开时各项的展开就是占位本身（归档正文因此带占位）。展开过的各记这一次的起止
   */
  async function expandForwards(
    state: TState,
    segments: OneBotMessageSegment[],
    sessionId: string,
    store?: StoreAttachment,
    messageId?: string,
  ): Promise<ForwardedChat[]> {
    const started = clears;
    const forwards = collectForwardSegments(segments);
    const inline = new Map(forwards.map(f => [f.id, f.inlineNodes]));
    if (inline.size === 0) return [];
    const config = readConfig();
    const receive = (id: string) =>
      remember({ id, sessionId, ...(inline.has(id) && messageId !== undefined && { messageId }) }, started);
    await Promise.all(Array.from(inline.keys(), receive));
    const inner = (ids: Iterable<string>) =>
      Promise.all(
        Array.from(ids)
          .filter(id => !inline.has(id))
          .map(receive),
      );
    if (!store || !config.enabled) {
      // 即使 id 相同，也要遍历每份节点里的内层转发
      const ids = new Set<string>();
      collectInlineIds(
        forwards.flatMap(f => f.inlineNodes ?? []),
        ids,
      );
      await inner(ids);
      return store ? Array.from(inline.keys(), pendingForward) : [];
    }

    const resolveMedia = createMediaResolver(config, state, store, sessionId, signal);
    // 各条转发并行取源、落盘，共享识别并发上限，后面的下载不等前面的识别。
    return Promise.all(
      Array.from(inline, async ([id, nodes]): Promise<ForwardedChat> => {
        const startedAt = Date.now();
        const timed = (chat: ForwardedChat, reused = false): ForwardedChat => ({
          ...chat,
          expansion: { startedAt, endedAt: Date.now(), ...(reused && { reused }) },
        });
        try {
          const expanded = await expand(config, state, id, nodes ?? null, resolveMedia, signal);
          await inner(expanded.nested);
          if (expanded.count === 0) return timed({ id, content: forwardedChat(expanded, null).content });
          const key = recordKey(id, sessionId);
          const turn = Promise.resolve(summarizing.get(key)).then(async () => {
            const written = (await recordOf(id, sessionId).catch(() => undefined))?.expansion?.summary;
            const summary = await summarizeForward(config, sessionId, expanded, written);
            signal.throwIfAborted();
            await remember({ id, sessionId, expansion: { ...expanded, summary } }, started);
            return timed(forwardedChat(expanded, summary), summary !== null && summary === written);
          });
          const settled = turn
            .catch(() => {})
            .then(() => {
              if (summarizing.get(key) === settled) summarizing.delete(key);
            });
          summarizing.set(key, settled);
          return await turn;
        } catch (err) {
          // 被停用打断的这一段留占位，同一条消息里别的段照常交出
          if (signal.aborted) return pendingForward(id);
          logger.warn(`合并转发展开失败 id=${id}: ${err}`);
          const reason = escapeMarkup(err instanceof Error ? err.message : String(err));
          return timed({ id, content: `<forward id="${id}">[合并转发消息：拉取失败：${reason}]</forward>` });
        }
      }),
    );
  }

  return {
    expandForwards,
    async receipts(id, sessionId) {
      const own = await recordOf(id, sessionId);
      if (own) return [own];
      const all = await memory.use.listMetadata(FORWARD_METADATA_NS);
      return all.map(({ data }) => data as ForwardRecord).filter(record => record.id === id);
    },
    async read(state, id, sessionId, store, stop) {
      const known = await recordOf(id, sessionId);
      if (known?.expansion) return known.expansion;
      const started = clears;
      const auto = readConfig();
      // 工具一次最多要 100 条：条数上限设得更小的是给自动展开的
      const config = { ...auto, maxNodesPerLevel: Math.max(auto.maxNodesPerLevel, 100) };
      const resolveMedia = createMediaResolver(config, state, store, sessionId, stop);
      const expanded = await expand(config, state, id, null, resolveMedia, stop);
      const expansion = { ...expanded, summary: null };
      await Promise.all(expanded.nested.map(child => remember({ id: child, sessionId }, started)));
      if (expanded.count) await remember({ id, sessionId, expansion }, started);
      return expansion;
    },
    async clearAll() {
      clears++;
      const [keys] = await clearMetadataNamespaces(memory.use, [FORWARD_METADATA_NS], logger);
      return keys.length;
    },
  };
}
