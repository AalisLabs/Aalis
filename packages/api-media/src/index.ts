// ============================================================
// @aalis/api-media — 多模态媒体识别契约
//
// Aalis 把"媒体 → 文本"的处理路径抽象为 MediaProcessor。
// media 服务的提供者既是该契约的调度器，也是 LLM 服务的内置 adapter
// （任意声明了 vision / audio 能力的 LLM 都自动暴露为对应 processor）。
// 音频后端（如 whisper.cpp / 云 ASR）走 asr 服务（@aalis/api-asr），由提供者包成音频 processor。
// 识图只用配置里选的模型（前台的识图模型、后台的后台识图模型），能不能看图只看模型服务登记的能力标记。
// 另导出会话附件的约定与服务契约（session-attachments.ts：会话收发与产生的附件存在哪、什么格式，经手它们的服务）与附件判据
// （scope.ts：一次调用能取哪些会话附件，发附件、看图、取文件的工具、回复里的媒体标记与界面下载句柄共用）。
//
// 依赖：@aalis/core、@aalis/schema-message、@aalis/api-session-manager 与 @aalis/api-storage（判据用的纯函数）。
// ============================================================

import type {} from '@aalis/api-events'; // declaration merging 锚点（下方 EventMap 增强）
import { defineService } from '@aalis/core';
import type { TextRef } from '@aalis/schema-i18n';
import type { IncomingMessage, MessageAttachment } from '@aalis/schema-message';

/** 取出内联 data URL 的 base64 正文。允许 MIME 参数，data:/ 开头的存储地址不算。 */
export function inlineBase64(source: string): string | undefined {
  return /^data:[\w.+-]+\/[\w.+-]+(?:;[^;,]*)*;base64,(.+)$/i.exec(source)?.[1];
}

/** 媒体能力枚举（与 LLM Capability 互不重叠：LLM 描述模型能力，Media 描述处理动作） */
export type MediaCapability =
  /** 给图描述（含动图抽帧后整合） */
  | 'vision'
  /**
   * 音频→文本。同一个能力同时覆盖：
   * - 语音转写（whisper / LLM-as-ASR）
   * - 音乐/环境音/旋律描述（需 audio-LLM）
   * processor 在其 transcribe() 中返回适合该音频的文本表示。
   */
  | 'audio';

/** Processor 的处理动作语义。一个 backend 可同时声明多种 cap。 */
export interface MediaProcessor {
  /** 唯一标识，建议 `<provider>:<modelOrKind>` 形式 */
  name: string;
  /** 可处理的能力集 */
  capabilities: MediaCapability[];
  /** 显示名（UI 用）：可以是文字对象（@aalis/schema-i18n），出口按读者语言渲染 */
  displayName?: string | TextRef;
  /** 音频未命中 prefer 时数值大者优先，默认 0。识图按配置的模型条目选择 */
  priority?: number;
  /** 图片描述（含视频帧，用于 vision） */
  describe?(input: DescribeInput): Promise<DescribeResult>;
  /**
   * 音频→文本（用于 audio cap）。返回的 text 应能让下游 LLM
   * “听懂”该音频：语音输原文转写；音乐/环境音输描述；听不清也要说出听到什么。
   */
  transcribe?(input: TranscribeInput): Promise<TranscribeResult>;
}

export interface DescribeInput {
  /** 待描述的附件（同一 batch 内 mime/kind 由调用方保证一致） */
  attachments: MessageAttachment[];
  /**
   * 主提示词覆盖（可选）：调用方决定本次 describe 用哪段 prompt 时，
   * 应该传 basePrompt 而非 hint —— adapter 会用 basePrompt 完全替换默认 base，
   * 不会让默认 prompt 和调用方 prompt 同时存在产生指令冲突。
   * 未指定时，逐张描述或只传一张图用 vision.prompt 或内置单图模板。
   * 合并多张图依次取 vision.batchPrompt、vision.prompt、内置多图模板。
   */
  basePrompt?: string;
  /**
   * 追加约束提示（可选）：在 base prompt 与 context 之后追加，
   * 语义是"再加一条要求"，例如 "请重点描述左上角"。
   * ⚠️ 不要把另一段完整 prompt 放入 hint，会与 base 冲突；那种场景请用 basePrompt。
   */
  hint?: string;
  /**
   * 对话上下文文本（可选）：提供者从近期聊天历史构建，
   * processor 可拼接到 prompt 里让 LLM 能联系上下文理解附件。
   */
  context?: string;
  /** 期望最大输出 token */
  maxTokens?: number;
  /** 调用语义：'single' 每个 attachment 单独描述；'combined' 合并描述 */
  mode?: 'single' | 'combined';
  /** 附件所在的会话：识别的模型调用按它记账（api-llm 的 ChatModelRequest.sessionId）；不在会话里识别时不填 */
  sessionId?: string;
  /** 中止信号：交给识别的模型调用（ChatModelRequest.signal），中止时识别随之停下 */
  signal?: AbortSignal;
}

export interface DescribeResult {
  /** 与 attachments 等长（mode=single）或单元素（mode=combined） */
  descriptions: string[];
  /** 用于审计 / debug */
  meta?: { processor: string; model?: string; tokens?: number };
}

export interface TranscribeInput {
  /** 单条音频 attachment */
  attachment: MessageAttachment;
  /** 期望语种（ISO 639-1，如 'zh' / 'en'）；不填由 backend 自检 */
  language?: string;
  /**
   * 是否需要时间戳分段。后端可忽略：给不出分段的（如音频 LLM）只给整段 text。
   */
  withTimestamps?: boolean;
  /**
   * 对话上下文文本（可选）：仅当 backend 为 LLM-as-audio（如 gemma4:e4b）时有意义；
   * 传统 Whisper 类 ASR 端点会忽略。
   */
  context?: string;
  /** 音频所在的会话：转写的模型调用按它记账（api-llm 的 ChatModelRequest.sessionId）；不在会话里转写时不填 */
  sessionId?: string;
  /** 中止信号：交给转写前的转码与转写（模型调用或 asr 的转写），中止时转写随之停下 */
  signal?: AbortSignal;
}

export interface TranscribeResult {
  /** 完整文本 */
  text: string;
  /** 分段（如 backend 提供） */
  segments?: Array<{ start: number; end: number; text: string }>;
  /** 检测到的语种 */
  language?: string;
  meta?: { processor: string; model?: string };
}

// ----- 服务接口 -----

/**
 * media 服务（subsystem='media'）。
 *
 * 识图分前台与后台：前台是她要回、交给她之前要等描述的那一轮（带 turn 的 processMessage、看图工具），用识图模型；后台是一到就
 * 开始的识别、判定与归档等它、她发出的图补描述、转发里的图（不带 turn 的 processMessage、`describeImage` 的 background），用
 * 后台识图模型（留空跟随识图模型）。两个模型与看图方式按会话设；模型没选、不在、没在模型服务登记看图能力都算用不了，用不了不换
 * 别的模型。描述缓存按模型分键
 */
export interface MediaService {
  /**
   * 识别上限（毫秒）。`processMessage` 从后台处理开始为识图、语音和视频共同计时。前台复用同模型的后台识图，另起识图时重新计时。
   * 到时不再等内联图落盘，保留缓存描述和已有引用。未完成的识别按失败处理。调用方展开转发等媒体时也按此上限中止识别并停止等待。
   */
  readonly recognitionTimeoutMs: number;

  /** 列出当前可用 processor */
  listProcessors(cap?: MediaCapability): MediaProcessor[];

  /** 转写单条音频。转不出文字（包括只返回空白）时为 undefined。调用方中止、提供方停用或停机时抛中止原因 */
  transcribe(attachment: MessageAttachment, opts?: TranscribeOptions): Promise<string | undefined>;

  /**
   * 一站式：处理整条 IncomingMessage 的所有 attachments，
   * 把每条附件的文本描述写入 msg._attachmentDescriptions（与 attachments 同长度；
   * 本服务不写描述的位，如文件，保留调用前已有的值）。图片和视频的识别文字也写入对应附件的 description。
   * 同一条消息只处理一次：同一个消息对象与它的展开拷贝（`{ ...msg }`，处理途中与之后做的都算）重复调用共享同一次处理（进行中则等
   * 它、返回同一份报告），不重复识别，结果写回这次传进来的那个对象；结构化克隆、JSON 拷贝算另一条消息。
   * 写回时按当前附件的种类（kind）与来源（data）匹配处理开始时的附件，两者都相同的按出现次序一一对应。附件换序时结果跟着附件走，
   * 删掉的附件与匹配不到的新增附件不写，同一来源的不同种类互不影响。
   * 不带 options.turn 的是后台处理（语音、视频，与按后台识图的设置识图或只落盘写引用），交回它的报告：消息存档一到就记下一条入站
   * 时调用（开始处理）；agent 在逐条处理开始时、要看附件描述的触发插件与存档归档时调用。后台报告的发送条件见 media:processed。
   * 带 options.turn 的是这一轮在等这条：给了 acceptsImages 时按这个会话的看图方式定这一轮的图（见 {@link turnImages}），要识图
   * 模型的描述时开始前台识图（与后台这次识图是同一个模型时等后台那一次，不另识别），落定时交回它的报告；前台写回的描述位不被后台
   * 的写回盖掉。不用前台识图的照不带 turn 的处理。
   * 处理出错时拒绝，由提供者记一条告警；各调用方拿到的是同一次拒绝，接住即可，不另记。
   */
  processMessage(msg: IncomingMessage, options?: ProcessMessageOptions): Promise<MediaProcessReport>;

  /**
   * 这一轮（主模型能不能看图是 acceptsImages）怎么看这条消息带的图，同步交回，按这条消息所在的会话的看图方式：
   * - 原图交给主模型（看图方式交图）：都不给；
   * - 交给它的是识图模型写的描述：wait 为真时描述还没写回这条消息，带 turn 的 processMessage 等它；关了生成描述时不等（她看到的是
   *   引用，要看用看图工具）；
   * - 看不了（看图方式不识别、识图模型用不了、看图方式是主模型而这一轮的主模型看不了）：note 是写给主模型的一行原因，写明怎么改、
   *   去哪改，调用方接在这条输入后面交给模型、记一条 error。
   * 没有图的都不给
   */
  turnImages(msg: IncomingMessage, acceptsImages: boolean): TurnImages;

  // ===== 单图、单视频识别与描述缓存（image-rec 合并而来）=====

  /**
   * 主动描述单张图片（含动图自动多帧，抽不出帧的按整图识别）。前台（不带 background）用识图模型：看图方式设成不识别、识图模型
   * 用不了时抛出原因；后台（background）用后台识图模型：关了生成描述或后台识图、看图方式不识别、模型用不了时返回空串（模型用不了
   * 的同一原因日志只告警一次）。
   * 识别结果为空时返回空串；识别过程出错（识别模型调用失败、图取不到等）时抛出，调用方需自行 try/catch。
   * 描述自最近一次写入或命中起保留 30 天，从快照恢复时重新计时。缓存按模型分键，会话附件用文件名里的内容哈希（见 contentHashOf），
   * 网址与 data URI 经别名使用落盘地址的键。有别名的网址图优先读落盘文件，读不到时取网址但不缓存结果。带 hint 不读写缓存。
   */
  describeImage(imageUrl: string, opts?: DescribeImageOptions): Promise<string>;

  /**
   * 主动描述视频。本地视频可在 videoUrl 传 file:// 地址，或在 opts.localPath 传绝对路径。网址有落盘别名时优先读落盘文件，
   * 读不到时取网址且不缓存结果。有后台识图模型时抽帧，可选音轨转写。禁用视频识别或识别失败时返回空串。
   */
  describeVideo(videoUrl: string, opts?: DescribeVideoOptions): Promise<string>;

  /**
   * 查描述缓存（不触发识别）。未命中返回 null。传原始来源（网址、data URI、存储地址）；落盘方登记过别名的来源按
   * 原始来源同样命中落盘后的描述。按 sessionId 所在会话（不给时全局层）的后台识图模型查，没有再按识图模型查。带会话语境识别的
   * 描述只在本会话命中（键是落盘的存储地址），这里查不到
   */
  lookupDescription(imageUrl: string, sessionId?: string): string | null;

  /**
   * 登记「原始来源（网址、data URI）→ 落盘的存储地址」别名：由**落盘方**在落盘成功后调一次
   * （如适配器把远端网址存成会话附件 `attachments:/…` 时）。
   * 此后按**原始来源**查描述（lookupDescription）、识别后写描述都落到落盘地址的那条描述上——
   * OneBot 引用消息只拿得到原始网址时也不必重认。别名按来源串相等命中；
   * QQ 直链的 rkey 会轮换，由适配器在登记与查询两侧剥掉后再登记/再查一次。
   */
  rememberDescriptionAlias(source: string, landedRef: string): void;
}

export interface DescribeImageOptions {
  /** 用户意图 / 上下文（如 "找出图中的猫"） */
  hint?: string;
  /** 本地缓存路径。网址有落盘别名时优先用别名指向的文件。 */
  localPath?: string;
  /** 跳过缓存读写（true 时即使有缓存也会重新识别） */
  noCache?: boolean;
  /** 最大输出 token */
  maxTokens?: number;
  /**
   * 静图及抽不出帧时按整图识别的动图按详略档选择提示词（默认 'auto'）。抽出帧时使用动图提示词。
   * - `'casual'`：简洁日常描述（200 字以内、识别梗/游戏标志、不列点），用于聊天截图/表情包/生活照
   * - `'detailed'`：详细图像识别（不限字数、聚焦图像整体详情/网络梗/代码/表格），用于一般信息密度高的图
   * - `'professional'`：专业学科题目识别（严格 LaTeX、几何坐标识别、几何形状反幻觉），用于数学/物理/化学题
   * - `'auto'`：单次推理自路由——模型看图自判类型并按类型给相应详略（不再前置分类推理）
   *
   * 描述缓存按档分键：`'auto'` 与不带前文的到达识别共用一条，其余三档各自一条；带 hint 不进缓存。
   */
  detailLevel?: 'auto' | 'casual' | 'detailed' | 'professional';
  /**
   * 图片所在的会话：识别的模型调用按它记账（同 {@link DescribeInput.sessionId}），看图方式与识图模型按它的设置取；不在会话里识别
   * 时不填（取全局层）
   */
  sessionId?: string;
  /** 后台识别（不是她要回的这一轮要看的，如转发里的图、她发出的图补描述）：用后台识图模型，见 {@link MediaService.describeImage} */
  background?: boolean;
  /** 中止信号：网址来源的下载随之停下，并经 {@link DescribeInput.signal} 交给识别的模型调用（如 analyze_image 传执行器给这次调用的信号） */
  signal?: AbortSignal;
}

export interface DescribeVideoOptions {
  /** 用户意图 / 上下文（如 "提取视频中出现的所有人名"） */
  hint?: string;
  /** 本地缓存文件的绝对路径。videoUrl 仍传视频来源。 */
  localPath?: string;
  /** 视频所在的会话：帧交给它的后台识图模型，识别按它记账；不填时取全局层 */
  sessionId?: string;
  /** 中止信号：调用方不再要结果时（停用、回合中止等）下载、抽帧、转写与识别随之停下 */
  signal?: AbortSignal;
}

/** processMessage 的选项 */
export interface ProcessMessageOptions {
  /**
   * 调用方是等着这条消息的一轮，在这一轮的异步上下文里调：id 是这一轮的回合 id，acceptsImages 是这一轮的主模型能不能亲眼看图
   * （还不知道时不给，这时不开始前台识图）。这一轮要等的识别还在等识别模型时，提供者在调用方的异步上下文里报一步（schema-message
   * 的 session:step，会话服务按报开始时的异步上下文把它归到这一轮），处理完报结束。这一轮要等的是带的语音、视频，与要识图模型的
   * 描述的图（见 {@link MediaService.turnImages}）。一次识别在每个这样等它的回合里各报一次；这之前已落定的、这一轮不等的不报。
   * 不带这一项的调用（一到就开始的、判定与归档时等它的）不报
   */
  turn?: { id: string; acceptsImages?: boolean };
}

/** {@link MediaService.turnImages} 的结果 */
export interface TurnImages {
  /** 交给主模型的是识图模型写的描述，还没写回这条消息 */
  wait?: boolean;
  /** 看不了：写给主模型的一行原因 */
  note?: string;
}

export interface TranscribeOptions {
  language?: string;
  /** 中止信号：调用方不再要结果时下载、转码与转写随之停下 */
  signal?: AbortSignal;
}

export interface MediaProcessReport {
  total: number;
  /** 拿到识别文字的附件数：只留引用的、直通的、没识别出来的不算 */
  successCount: number;
  /** 与 msg.attachments 同长度，对应每条的处理结果摘要 */
  items: Array<{
    kind: MessageAttachment['kind'];
    cap?: MediaCapability;
    processor?: string;
    description?: string;
    error?: string;
  }>;
}

// ----- 事件 -----

declare module '@aalis/api-events' {
  interface EventMap {
    /**
     * processMessage 归一后有附件，且后台报告就绪时插件仍在运行，才发送一次该报告。附件识别失败也发，与是否交给 agent 无关。
     * 同一个消息对象与它的展开拷贝算一条，前台另起的识图不另发事件。
     */
    'media:processed': [data: { sessionId: string; report: MediaProcessReport }];
  }
}

// ----- 服务描述符（调用型：业务层就是提供者的形状）-----
export const media = defineService<MediaService>('media');

export * from './scope.js';
export * from './session-attachments.js';

/**
 * 等 work 落定，signal 先中止时不再等、抛中止原因：处理器可以不理会交给它的中止信号，到了识别上限也不再等它，它之后交回的
 * 结果不用；输入阶段的中间件在 agent 停下时不再等这条的处理，处理照样做完
 */
export function settleBy<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}
