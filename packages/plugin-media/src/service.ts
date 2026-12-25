// ============================================================
// service.ts — MediaService 实现
// ============================================================

import type { ASRService } from '@aalis/api-asr';
import type { Events } from '@aalis/api-events';
import { entryIdOf, LLMCapabilities, type LLMModel, type ModelRef } from '@aalis/api-llm';
import type {
  DescribeImageOptions,
  DescribeVideoOptions,
  MediaCapability,
  MediaProcessReport,
  MediaService,
  ProcessMessageOptions,
  SessionAttachmentsService,
  TranscribeOptions,
  TurnImages,
} from '@aalis/api-media';
import { inlineBase64, settleBy } from '@aalis/api-media';
import type { MemoryService } from '@aalis/api-memory';
import { isStorageUri, isWebUrl, withoutLocations } from '@aalis/api-storage';
import type { LifecycleCap, Logger, ServiceSelection } from '@aalis/core';
import { asText, type TextRef, textOf, toSource } from '@aalis/schema-i18n';
import type { IncomingMessage, MessageAttachment, SessionStepMessage, TimeSpan } from '@aalis/schema-message';
import {
  ATTACHMENT_REF_KINDS,
  AttachmentRefKind,
  arrivalTag,
  escapeMarkup,
  formatAttachmentRef,
  parseAttachmentRefs,
  refAddress,
} from '@aalis/schema-message';
import { completeImageSize, type MediaFormatName } from '@aalis/util-file-signature';

import {
  AUDIO_VARIANT,
  type Content,
  descriptionGeneration,
  knownContent,
  lookupCachedDescription,
  readContent,
  rememberDescription,
  rememberDescriptionAlias,
  VIDEO_ASR_VARIANT,
  VIDEO_FAILURE_TEXTS,
  VIDEO_VARIANT,
} from './cache.js';
import { buildIncomingImageContext } from './context.js';
import {
  dataUrl,
  extractAudioTrack,
  extractFrames,
  getFrameCount,
  hasAudioTrack,
  materializeAttachment,
  materializeBytes,
  needsFrames,
  readSourceBytes,
  SourceUnread,
  selectFrameIndices,
  staticImageSource,
} from './ffmpeg.js';
import {
  DEFAULT_VISION_AUTO_PROMPT,
  DEFAULT_VISION_BATCH_PROMPT,
  DEFAULT_VISION_DETAILED_PROMPT,
  DEFAULT_VISION_PROFESSIONAL_PROMPT,
  DEFAULT_VISION_PROMPT,
  type MediaProcessor,
  scanLLMProcessors,
  type TranscribeInput,
  wrapLLMAsProcessor,
} from './llm-adapter.js';
import { DEFAULT_MAX_BYTES } from './safe-fetch.js';
import { t } from './texts.js';

/** 这条消息带图 */
const hasImage = (msg: IncomingMessage): boolean => msg.attachments?.some(a => a.kind === 'image') === true;

/** 附件取不到或识别失败（含识别返回空串）时写进描述位的实话 */
const UNRECOGNIZED = '获取或识别失败，内容未知';

/** 能描述图片的识图处理器 */
type ImageDescriber = MediaProcessor & Required<Pick<MediaProcessor, 'describe'>>;
/** 能听语音的处理器 */
type Listener = MediaProcessor & Required<Pick<MediaProcessor, 'transcribe'>>;
/** 语音识别服务包成的：处理器名里没有它用的模型，另带着 */
type AsrProcessor = Listener & { model: string };
/** 描述缓存里「识别它的」怎么写听语音的一方：能听语音的模型，名字里就有是哪个；语音识别服务的另写上模型 */
const listenerId = (p: Listener | AsrProcessor) => ('model' in p ? `${p.name}#${p.model}` : p.name);

/** 工具交回具体原因，公开的转写接口用 undefined 表示没有文字。 */
class NoTranscript extends Error {}
/** 语音识别服务回了空文字：没有人声。模型的空响应不是（见 docs/services/media.md 第 7 节） */
class NoSpeech extends NoTranscript {}

/** 识别出的文字。cacheable 为假的不进描述缓存，下次照样识别；reused 是用了描述缓存里的，没有识别 */
type Recognized = { text: string; cacheable: boolean; reused?: true };

/** 日志里识别各种内容的叫法 */
const RECOGNITION = { image: '识图', video: '视频识别', audio: '语音转写' } as const;

/** 日志行写在动作后面的：到达序号与会话，没有的不写；不写正文与昵称 */
const logWhere = (sessionId: string | undefined, msg: Pick<IncomingMessage, 'arrival'> = {}): string =>
  `${arrivalTag(msg)}${sessionId ? ` | session=${sessionId}` : ''}`;

/**
 * processVideo 的结果：识别出的文字，或写进描述位的失败说明（失败不进描述缓存，下次照样重试）。画面与音轨里有一段这一次没识别出来时，
 * 文字是另一段的，cacheable 为假；没有音轨、没有人声（NoSpeech）的不算缺。error：抽出了帧或音轨，识图模型没返回内容或转写没成的原因。
 * framed：抽出了帧，识图模型没返回内容
 */
type VideoResult = Recognized | { failure: string; error?: unknown; framed?: boolean };

/** 看图方式与两个识图模型在一个会话里的生效值（会话设置字段，见 index.ts） */
export interface VisionSettings {
  visionMode: 'auto' | 'main' | 'model' | 'off';
  visionModel?: ModelRef;
  backgroundVisionModel?: ModelRef;
}

/**
 * 识图的两种角色：前台是她要回的那一轮要看的图（带 turn 的 processMessage、看图工具），用识图模型；后台是一到就开始的识别与
 * 别的不让她回的（不带 turn 的 processMessage、describeImage 的 background、视频的画面），用后台识图模型
 */
type Role = 'foreground' | 'background';

/** 用得了的识图模型：模型条目 id（描述缓存按它分键）与包成的识图处理器 */
interface VisionModel {
  id: string;
  describer: ImageDescriber;
}

/** 视频交给谁识别：画面的识图模型与转写音轨的，至少有一样。识别一个视频只在开始时定一次，描述缓存的键也按它定 */
interface VideoPlan {
  vision?: VisionModel;
  listener?: Listener;
}

/** 描述缓存里的哪一条（内容之外的部分，见 cache.ts 文件头） */
interface CacheSlot {
  by: string;
  contextSession?: string;
  variant?: string;
}

/** 一次识别：接的中止信号，与挡住期间清理的登记（见 cache.descriptionGeneration） */
interface RecognitionRun {
  signal: AbortSignal;
  generation: ReturnType<typeof descriptionGeneration>;
  /** 日志里写明是哪一次的（见 {@link logWhere}） */
  where: string;
  /** 没有存下的、要等识别模型时调 */
  working?: () => void;
  /** 调过 working */
  waits?: true;
}

/** 这一轮的图怎么看：images 是原图交给主模型，describe 是交识图模型写的描述，reason 是看不了的原因 */
type VisionRoute = 'images' | 'describe' | { reason: TextRef };

/**
 * 一个附件写进描述位的结果：text 是写进去的话（没有的不写），description 是识别文字、reused 是它用了描述缓存里的（写回附件的
 * description 与 descriptionReused）；识图失败的记原因与引用，前台与后台写回时写法不同。recognition 是识别它的起止，没有识别的没有
 */
type Outcome = (
  | { text: string | undefined; description?: string; reused?: true }
  | { failure: string; ref: string | null }
) & { recognition?: TimeSpan };

/** 一部分处理的结果：各附件的描述位结果与报告条目（按附件下标），拿到识别文字的个数 */
interface UnitResult {
  outcomes: Map<number, Outcome>;
  items: Map<number, MediaProcessReport['items'][number]>;
  success: number;
}

/**
 * 一条消息的一部分处理：语音与视频（others），图（images：后台识图，或只落盘写引用），前台识图（front，只在这一轮要识图模型的
 * 描述时有）。各部分同时跑，互不等
 */
interface Unit {
  /** 处理完；处理出错时拒绝 */
  done: Promise<UnitResult>;
  /** 第一次真的要等识别模型时落定（描述现成的、只留引用的、没有能用的模型的不算） */
  modelWait: Promise<void>;
  /** 在等它的各个回合里报过的一步：回合 id → 这一步的 id 与开始那次上报（派发完才报结束） */
  steps: Map<string, { stepId: string; started: Promise<void> }>;
  /** 已落定：之后不再报开始 */
  over: boolean;
  /** 这一步报开始、报完成用的话 */
  texts: { start: TextRef; done: TextRef };
  /** 识图用的模型条目 id（只有识图的部分有）：前台识图与后台这次是同一个模型时共用后台那一次 */
  model?: string;
}

/** 同一条消息的各部分共用的：附件、识别上下文、落盘 */
interface Shared {
  msg: IncomingMessage;
  attachments: MessageAttachment[];
  /** 交给识别模型的近期聊天：没开、构造失败时为 undefined。带了它的描述只在本会话复用（见 cache.rememberDescription） */
  context: Promise<string | undefined>;
  /** 落盘第 i 个附件（同一个附件只落一次），交回写进描述位的引用：正文里已有的不再写，为 null */
  land: (i: number, within: AbortSignal) => Promise<string | null>;
  /** 内联数据落了盘的地址：写回时补到附件的 ref 上，存档的附件清单按它记（不读描述） */
  landed: Array<string | undefined>;
}

/** 处理落定的一种：共用的、语音视频与识图两部分的结果、交给调用方的报告（同一种落定交同一份） */
interface Settled {
  shared: Shared;
  others: UnitResult;
  images: UnitResult;
  report: MediaProcessReport;
}

/** 一条消息的那一次处理 */
interface Recognition {
  msg: IncomingMessage;
  /** 各部分共用调用时的附件清单 */
  shared: Promise<Shared>;
  others: Unit;
  images: Unit;
  /** 后台处理和事件派发结束后落定 */
  background: Promise<Settled>;
  /** 前台识图与它连同语音视频的落定 */
  front?: { unit: Unit; settled: Promise<Settled> };
  /** 前台落定后，随描述一起传给此后展开的拷贝。 */
  frontSettled?: true;
  /** 调过 processMessage 的各个对象各自拿到的：先把结果写回这个对象，再交出报告；后台、前台各一份 */
  copies: Record<Role, WeakMap<IncomingMessage, Promise<MediaProcessReport>>>;
}

/** 记着处理的消息对象：键是服务实例各自的符号（见 MediaServiceImpl 的 recognitionKey） */
type Recognizing = IncomingMessage & Record<symbol, Recognition | undefined>;

/** 直通给主模型的静图只交这几种格式：别的图片格式（BMP、AVIF、HEIC、SVG 等）服务商多半不收，一张就让整轮请求被拒 */
const MODEL_IMAGE_FORMATS: ReadonlySet<MediaFormatName> = new Set(['PNG', 'JPEG', 'WebP', 'GIF']);
/** 直通给主模型的静图每边至多这么多像素：更大的服务商多半拒收，一张就让整轮请求被拒 */
const MODEL_IMAGE_MAX_SIDE = 8000;

/** 静图编码前按文件头认出的格式和原始字节检查主模型的交付限制。 */
function checkModelImage(bytes: Uint8Array, format: MediaFormatName): void {
  if (!MODEL_IMAGE_FORMATS.has(format)) {
    throw new Error(`格式是 ${format}，主模型只收 PNG、JPEG、WebP 与 GIF`);
  }
  if (bytes.byteLength > DEFAULT_MAX_BYTES)
    throw new Error(`有 ${bytes.byteLength} 字节，超过每张 ${DEFAULT_MAX_BYTES} 字节的上限`);
  const image = completeImageSize(bytes);
  if (!image) throw new Error(`${format} 文件不完整（可能下载或保存时被截断）或读不出宽高`);
  if (Math.max(image.width, image.height) > MODEL_IMAGE_MAX_SIDE) {
    throw new Error(`宽高 ${image.width}×${image.height}，超过每边 ${MODEL_IMAGE_MAX_SIDE} 像素的上限`);
  }
}

/**
 * 图片附件写进描述位的形态：带落盘的引用，没有引用的（落盘失败、正文里已有这个引用）加「[图片描述]」。抽帧识别的动图与
 * 静图同一形态，缓存命中时照样包装，不必为判动图再读一次来源
 */
function imageDescription(desc: string, ref: string | null): string {
  return ref ? formatAttachmentRef({ kind: AttachmentRefKind.Image, desc, ref }) : `[图片描述] ${desc}`;
}

/** 只留引用的图写进描述位的形态；没有引用的不写 */
function imagePointer(ref: string | null): string | undefined {
  return ref ? formatAttachmentRef({ kind: AttachmentRefKind.Image, ref }) : undefined;
}

/** 识别失败写进描述位的实话：已落盘的带上引用，按需看还找得到它；reason 给了时写明原因（前台识图的，与没取到的语音、视频） */
function unrecognizedText(kind: MessageAttachment['kind'], ref: string | null, reason?: string): string {
  const desc = reason === undefined ? UNRECOGNIZED : toSource(t('unrecognizedBecause', { reason }));
  return ref
    ? formatAttachmentRef({ kind: AttachmentRefKind.Image, desc, ref })
    : `[${ATTACHMENT_REF_KINDS[kind]}：${desc}]`;
}

/** 一个描述位结果按角色写成的话：识图失败的，前台写明原因，后台照旧只写失败 */
function outcomeText(outcome: Outcome, role: Role): string | undefined {
  if ('text' in outcome) return outcome.text;
  return unrecognizedText('image', outcome.ref, role === 'foreground' ? outcome.failure : undefined);
}

/**
 * 调度器用到的能力。llm / asr 是 processor 池的两个来源；memory 供识别上下文取历史；attachments 存内联交来的图（缺席时这些图
 * 存不下，按落盘失败记）。四者都可缺席（各自路径降级）。
 * lifecycle 给本插件这次激活的中止信号：来消息即识别是本插件自己发起的处理，下载、ffprobe、ffmpeg 与模型调用接它；替调用方做的
 * （transcribe、describeImage、describeVideo 等）把调用方的信号与它合起来（见 callSignal）。停用时这些都随之停下。
 * visionSettings 交回一个会话（不给时全局层）的看图方式与两个识图模型；platform 是入口平台，只对没有出生平台的会话起作用
 */
export interface MediaServiceCaps {
  logger: ServiceSelection<Logger>;
  llm: ServiceSelection<LLMModel>;
  asr: ServiceSelection<ASRService>;
  memory: ServiceSelection<MemoryService>;
  lifecycle: ServiceSelection<LifecycleCap>;
  events: ServiceSelection<Events>;
  attachments: ServiceSelection<SessionAttachmentsService>;
  visionSettings: (sessionId?: string, platform?: string) => VisionSettings;
}

export interface MediaConfigResolved {
  /**
   * 语音、视频与后台识图共用的时限（毫秒），包括等待内联图落盘。前台复用同模型的后台识图，另起识图时重新计时。
   */
  recognitionTimeoutMs: number;
  vision: {
    /**
     * 生成图片描述：关掉时不做任何自动识图，图只存引用 `[图片 | ref:…]`；主模型能看图时照样交原图，看图方式
     * 要识图模型的那一轮看到的是引用，要看用看图工具。
     */
    recognizeOnArrival: boolean;
    /** 后台识图：关掉时只识别要她回的那一轮要识图模型描述的图，别的图只存引用 */
    background: boolean;
    /** 输出上限，不填用模型自己的（会思考的模型把思考也算在里面） */
    maxTokens?: number;
    prompt?: string;
    /** 多图批量描述 prompt，留空则回落 prompt / 内置默认 */
    batchPrompt?: string;
  };
  /**
   * 音频识别（单一 cap，完成转写 + 描述双重职责）。
   * - LLM-as-audio backend：全能 prompt 驱动，语音输原文、音乐/环境输描述。
   * - Whisper 类 ASR：仅转写语音，非语音输出为空（service 会补充占位描述）。
   */
  audio: {
    mode: 'enabled' | 'passthrough' | 'disabled';
    /** 优先音频处理器（processor.name，统一池含 whisper/asr 与 audio LLM）。留空=按优先级自动选。 */
    prefer?: string;
    language?: string;
    /** 输出上限，不填用模型自己的（思考与正文共用） */
    maxTokens?: number;
    /** 自定义 prompt。留空使用 LLM adapter 内置的全能描述 prompt */
    prompt?: string;
  };
  video: {
    mode: 'frames+asr' | 'frames-only' | 'disabled';
    maxFrames: number;
    /** 抽帧后给 vision 模型的 hint，留空为内置默认 */
    framesHint?: string;
    /** 到达识别和按需识图抽出动图帧时的主提示词，留空使用内置多图模板 */
    animatedPrompt?: string;
    /** 综合描述中画面部分的前缀 */
    framePrefix: string;
    /** 综合描述中音轨部分的前缀 */
    audioTrackPrefix: string;
  };
  /** 动图/GIF 的关键帧抽取上限（与视频拆分，便于给动图更小的预算） */
  animatedImage: { maxFrames: number };
  /** 是否在调用多模态 processor 时注入聊天上下文 */
  contextHistory: { enabled: boolean; maxMessages: number };
}

export class MediaServiceImpl implements MediaService {
  private readonly logger: Logger;
  /**
   * 一条消息的处理记在消息对象上，键是这个实例的符号：展开拷贝（`{ ...msg }`）带着它，结构化克隆与 JSON 拷贝不带。同一条消息的
   * 原对象与它的展开拷贝据此在同一个实例里共用一次处理（见 processMessage）。每个实例一个键：改配置、重载换了实例时，旧实例
   * 停用中止了的在途识别不算这条消息的结果，新实例照常识别
   */
  private readonly recognitionKey = Symbol('aalis.media.recognition');
  /** 后台识图模型用不了时告警过的原因：同一原因只记一次，不每条消息记一行 */
  private readonly warnedUnusable = new Set<string>();

  constructor(
    private readonly caps: MediaServiceCaps,
    private readonly cfg: MediaConfigResolved,
  ) {
    this.logger = caps.logger.use;
  }

  get recognitionTimeoutMs(): number {
    return this.cfg.recognitionTimeoutMs;
  }

  /** 同名模型重新登记时会换句柄，每次按当前登记顺序包 */
  listProcessors(cap: MediaCapability): MediaProcessor[] {
    const llmProcessors = scanLLMProcessors({ llm: this.caps.llm, logger: this.logger }, this.cfg);
    return [...llmProcessors, ...this.asrProcessors()].filter(p => p.capability === cap);
  }

  /**
   * 把核心 `asr` 服务的每个 provider（whisper-cpp / 云 ASR…）包成 cap='audio' 的 MediaProcessor，
   * 与「audio 能力的 LLM」同池，供 pickListener 按配置选择。transcribe 转调 asr 服务，交它收到的中止信号；音频先由本插件读成
   * 内联数据再交，取不到的原因由 {@link SourceUnread} 写明，与能听的模型一样。会话语境不交：只转写的用不上，结果才能跨会话复用
   */
  private asrProcessors(): AsrProcessor[] {
    return this.caps.asr.list().map(e => {
      const asr = e.use;
      const name = `asr:${e.id}`;
      return {
        name,
        model: asr.model,
        capability: 'audio',
        displayName: t('asrLabel', { label: asText(e.label) ?? e.id }),
        priority: e.priority,
        transcribe: async input => {
          const data = dataUrl(await readSourceBytes(input.attachment.data, '音频', input.signal));
          const attachment = { ...input.attachment, data };
          const { text } = await asr.transcribe({ attachment, language: input.language, signal: input.signal });
          if (!text.trim()) throw new NoSpeech('没有转写出文字，可能没有人声');
          return text;
        },
      };
    });
  }

  /** 按 prefer（processor.name）选一个处理器，没给或不在时按 priority 取最高的；音频用（识图只用配置里选的模型，见 visionModel） */
  private pickListener(): Listener | undefined {
    const { prefer } = this.cfg.audio;
    const candidates = this.listProcessors('audio') as Listener[];
    const named = prefer ? candidates.find(p => p.name === prefer) : undefined;
    return named ?? candidates.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))[0];
  }

  /**
   * 这种角色的识图模型：前台取识图模型，后台取后台识图模型（留空跟随识图模型）。没选、模型服务里没有这个条目、条目没登记看图
   * 能力的用不了，交回原因（写明哪一项、去哪改）；不按优先级另挑
   */
  visionModel(role: Role, settings: VisionSettings): VisionModel | { reason: TextRef } {
    const own = role === 'background' ? settings.backgroundVisionModel : undefined;
    const ref = own ?? settings.visionModel;
    const field = t(own ? 'backgroundVisionModelLabel' : 'visionModelLabel');
    if (!ref) return { reason: t('visionModelUnsetReason', { field }) };
    const id = entryIdOf(ref);
    // 条目 id 由登记方自己起、可以重名：取排在前面的、登记了看图能力的那一个，只包它
    const named = this.caps.llm.list().filter(e => e.id === id);
    const entry = named.find(e => e.use.capabilities.includes(LLMCapabilities.Vision));
    if (!entry) return { reason: t(named.length > 0 ? 'visionModelBlind' : 'visionModelAbsent', { field, model: id }) };
    return { id, describer: wrapLLMAsProcessor(entry, 'vision', this.logger, this.cfg.vision) as ImageDescriber };
  }

  /** 这一轮（主模型能不能看图是 acceptsImages）的图怎么看，按看图方式：自动按主模型的看图能力在原图与描述之间选 */
  private routeOf(settings: VisionSettings, acceptsImages: boolean): VisionRoute {
    switch (settings.visionMode) {
      case 'off':
        return { reason: t('visionOff') };
      case 'main':
        return acceptsImages ? 'images' : { reason: t('mainModelBlind') };
      case 'model':
        return 'describe';
      default:
        return acceptsImages ? 'images' : 'describe';
    }
  }

  /** 一个会话（不给时全局层）这一轮的图怎么看：出口变换与看图工具按它定交原图、交描述还是回原因 */
  route(sessionId: string | undefined, platform: string | undefined, acceptsImages: boolean): VisionRoute {
    return this.routeOf(this.caps.visionSettings(sessionId, platform), acceptsImages);
  }

  turnImages(msg: IncomingMessage, acceptsImages: boolean): TurnImages {
    const count = msg.attachments?.filter(a => a.kind === 'image').length ?? 0;
    if (count === 0) return {};
    const settings = this.caps.visionSettings(msg.sessionId, msg.platform);
    const route = this.routeOf(settings, acceptsImages);
    if (route === 'images') return { originals: true };
    let reason: TextRef;
    if (route === 'describe') {
      // 关了生成描述：不识别，她看到的是引用
      if (!this.cfg.vision.recognizeOnArrival) return {};
      const model = this.visionModel('foreground', settings);
      if (!('reason' in model)) return { wait: !this.frontSettled(msg) };
      reason = model.reason;
    } else reason = route.reason;
    return { note: toSource(t('unviewableNote', { count, reason })) };
  }

  /**
   * 转写一条音频，转不出时为 undefined 并告警。处理器（内置 LLM 处理器、asr 桥接）的转写接调用方的信号与本插件这次激活的
   * （见 callSignal）：调用方中止、停用、停机时抛中止原因，不当成转不出，调用方据此按中止收尾
   */
  async transcribe(attachment: MessageAttachment, opts: TranscribeOptions = {}): Promise<string | undefined> {
    const signal = this.callSignal(opts.signal);
    try {
      return await this.hear({ ...opts, attachment, signal });
    } catch (err) {
      signal.throwIfAborted();
      if (!(err instanceof NoTranscript)) this.logger.warn(`音频识别失败: ${err instanceof Error ? err.message : err}`);
      return undefined;
    }
  }

  /**
   * 包内的转写入口，描述缓存里有的直接用。指定了语种的不读写缓存：同一段语音各语种的结果不同。调用方用 callSignal 把整次操作（含
   * 下载、抽音轨）接到同一个信号上
   */
  async hear(input: TranscribeInput): Promise<string> {
    using generation = descriptionGeneration();
    return (await this.heard(input, { signal: input.signal, generation, where: logWhere(input.sessionId) })).text;
  }

  private async heard(input: TranscribeInput, run: RecognitionRun): Promise<Recognized> {
    if (this.cfg.audio.mode === 'disabled') {
      throw new NoTranscript('音频识别已关闭，请在媒体插件的「音频识别」里把「模式」设为「启用」');
    }
    const listener = this.pickListener();
    if (!listener) {
      this.logger.debug('无音频处理器可用（asr / audio LLM 均未注册）');
      throw new NoTranscript('没有能转写音频的模型或语音识别服务');
    }
    const { attachment } = input;
    const slot = input.language
      ? undefined
      : {
          by: listenerId(listener),
          contextSession: input.context && listener.usesContext ? input.sessionId : undefined,
          variant: AUDIO_VARIANT,
        };
    return this.described('audio', attachment.data, slot, run, async source => {
      const data = typeof source === 'string' ? source : dataUrl(source);
      return { text: await this.listen(listener, { ...input, attachment: { ...attachment, data } }), cacheable: true };
    });
  }

  /** 交给 listener 转写，没有文字时抛 {@link NoTranscript} */
  private async listen(listener: Listener, input: TranscribeInput): Promise<string> {
    const text = await listener.transcribe({ ...input, language: input.language ?? this.cfg.audio.language });
    input.signal.throwIfAborted();
    if (!text) throw new NoTranscript('识别模型没有返回内容');
    return text;
  }

  /**
   * 识别一份内容，描述缓存里有的直接用：不识别，来源定得出内容的也不取，时限到了照样用。slot 是缓存里的哪一条，不读写缓存的不给。
   * 没有时按 recognize 识别取到的内容，成了的记下（cacheable 为假、内容定不出的不记）。用了存下的记一行日志
   */
  private async described<R extends VideoResult>(
    kind: keyof typeof RECOGNITION,
    source: string,
    slot: CacheSlot | undefined,
    run: RecognitionRun,
    recognize: (data: string | Uint8Array) => Promise<R>,
  ): Promise<R | Recognized> {
    const { signal } = run;
    const missed = () => {
      run.waits = true;
      run.working?.();
    };
    const stored = (hash: string | undefined): Recognized | undefined => {
      const text = slot && hash && lookupCachedDescription(slot.by, hash, slot.contextSession, slot.variant);
      if (!text) return undefined;
      this.logger.debug(`${RECOGNITION[kind]}命中缓存${run.where}`);
      return { text, cacheable: true, reused: true };
    };
    const known = knownContent(source);
    const saved = stored(known);
    if (saved) return saved;
    let content: Content;
    try {
      signal.throwIfAborted();
      content = await settleBy(readContent(source, known, ATTACHMENT_REF_KINDS[kind], signal), signal);
    } catch (err) {
      missed();
      throw err;
    }
    const { data, hash } = content;
    const same = stored(hash);
    if (same) return same;
    missed();
    const result = await settleBy(recognize(data), signal);
    if (slot && hash && 'text' in result && result.cacheable) {
      rememberDescription(slot.by, hash, result.text, slot.contextSession, slot.variant, run.generation);
    }
    return result;
  }

  /**
   * 对入站附件图片进行落盘，返回写进附件引用的存储地址。
   *
   * - `data:` URI（内联交来的 base64，入口没先存下的）→ 解码后存成这个会话的附件（来历记这条消息的平台与发来的人）。
   * - 其它无法处理的格式 → 返回 null（描述仍写入，不含 ref）。
   * - 落盘失败（磁盘满、没有写权限、会话附件服务不在）→ 抛出，消息以「图片落盘失败」开头：无法识别时调用方整条按失败写，
   *   还能识别时照常识别、描述不带引用。
   */
  private async cacheImageRef(att: MessageAttachment, msg: IncomingMessage): Promise<string | null> {
    // base64 data URI（入口没先存下、内联交来的图片）
    const payload = inlineBase64(att.data);
    if (!payload) return null;
    const file = { kind: 'image' as const, bytes: Buffer.from(payload, 'base64'), name: att.name };
    try {
      return await this.caps.attachments.use.write(msg.sessionId, file, { from: msg.platform, sender: msg.userId });
    } catch (err) {
      throw new Error(`图片落盘失败：${toSource(withoutLocations(textOf(err)))}`, { cause: err });
    }
  }

  /**
   * 同一条消息在一个实例里只处理一次：记号挂在第一次交来的消息对象上，展开拷贝带着它，一到就记下时开始的处理，判定、输入阶段的
   * 中间件与归档拿原对象或它的展开拷贝再调时拿到同一次处理（进行中则等它），不重复识别，结果写回各自交来的那个对象。成败都不重来；
   * 换了实例的照常识别（见 recognitionKey）。后台处理完时，有附件且插件仍在运行才发一次 media:processed。处理被拒时记一条告警，各调用方
   * 拿到同一次拒绝、接住即可，不各记一条。带 options.turn 的是等它的一轮：给了 acceptsImages 时按看图方式开始前台识图（见
   * frontOf），这一轮要等的识别还在等模型时，在调用方的异步上下文里报一步（见 reportIn）
   */
  processMessage(msg: IncomingMessage, options?: ProcessMessageOptions): Promise<MediaProcessReport> {
    const recognition = this.recognitionOf(msg);
    const turn = options?.turn;
    const front = turn?.acceptsImages === undefined ? undefined : this.frontOf(recognition, turn.acceptsImages);
    if (turn) {
      this.reportIn(recognition.others, msg.sessionId, turn.id);
      if (front) this.reportIn(front.unit, msg.sessionId, turn.id);
    }
    const role: Role = front ? 'foreground' : 'background';
    let settled = recognition.copies[role].get(msg);
    if (!settled) {
      settled = (async () => {
        try {
          const { shared, others, images, report } = await (front?.settled ?? recognition.background);
          this.writeBack(shared, msg, others, { result: images, role });
          return report;
        } finally {
          // 标记和描述同步写回。此前展开的拷贝仍要等写回，各份状态共用识别任务和报告。
          if (front) (msg as Recognizing)[this.recognitionKey] = { ...recognition, frontSettled: true };
        }
      })();
      recognition.copies[role].set(msg, settled);
    }
    return settled;
  }

  /**
   * 输入阶段的中间件等的：这条消息的语音与视频处理完，结果写回 msg（与 processMessage 同一次处理）。不等图：主模型能看图时原图
   * 直通，要识图模型描述的由 agent 在交给模型之前带 turn 等
   */
  async othersOf(msg: IncomingMessage): Promise<void> {
    const recognition = this.recognitionOf(msg);
    const [shared, others] = await Promise.all([recognition.shared, recognition.others.done]);
    this.writeBack(shared, msg, others);
  }

  private frontSettled(msg: IncomingMessage) {
    return (msg as Recognizing)[this.recognitionKey]?.frontSettled;
  }

  /** 这条消息的那一次处理：没开始的从这里开始，记号挂在它上面 */
  private recognitionOf(msg: IncomingMessage): Recognition {
    const marked = msg as Recognizing;
    const existing = marked[this.recognitionKey];
    if (existing) return existing;
    const shared = this.shared(msg);
    const settings = this.caps.visionSettings(msg.sessionId, msg.platform);
    // 语音、视频与后台识图共用时限，内联图即使命中描述缓存或只留引用，也只等落盘到这个时刻。
    const deadline = AbortSignal.timeout(this.cfg.recognitionTimeoutMs);
    const others = this.othersUnit(shared, msg.sessionId, settings, deadline);
    const model = hasImage(msg) ? this.backgroundModel(settings) : undefined;
    const images = this.imagesUnit(shared, msg.sessionId, model, deadline);
    const background = this.settle(shared, others, images).then(async settled => {
      if (settled.shared.attachments.length > 0 && !this.caps.lifecycle.use.signal.aborted) {
        await this.caps.events.use.emit('media:processed', { sessionId: msg.sessionId, report: settled.report });
      }
      return settled;
    });
    background.catch(err => this.logger.warn(`附件识别出错${arrivalTag(msg)}（session=${msg.sessionId}）:`, err));
    const recognition: Recognition = {
      msg,
      shared,
      others,
      images,
      background,
      copies: { background: new WeakMap(), foreground: new WeakMap() },
    };
    marked[this.recognitionKey] = recognition;
    return recognition;
  }

  /** 同一条消息的各部分共用的：调用时的附件清单、识别上下文（在任何模型调用之前构造一次）与落盘 */
  private async shared(msg: IncomingMessage): Promise<Shared> {
    const attachments = [...(msg.attachments ?? [])];
    const context =
      attachments.length > 0 && this.cfg.contextHistory.enabled
        ? buildIncomingImageContext(
            { memory: this.caps.memory, logger: this.logger },
            msg,
            this.cfg.contextHistory.maxMessages,
          ).then(text => text || undefined)
        : Promise.resolve(undefined);
    // 落盘后的引用写进描述位；正文里已有这个引用的（适配器落盘后按消息段写下了引用）不再重复写
    const contentRefs = new Set(parseAttachmentRefs(msg.content).map(r => r.ref));
    const missingRef = (ref: string | null) => (ref && !contentRefs.has(refAddress(ref)) ? ref : null);
    const landed: Array<string | undefined> = new Array(attachments.length).fill(undefined);
    const landing = new Map<number, Promise<string | null>>();
    const land: Shared['land'] = async (i, within) => {
      // 已有地址的图不用等落盘，即使轮到时已超时，失败说明里也能保留引用。
      const { data } = attachments[i];
      if (isWebUrl(data) || isStorageUri(data)) return missingRef(data);
      if (within.aborted) return null;
      let pending = landing.get(i);
      if (!pending) {
        pending = this.cacheImageRef(attachments[i], msg);
        landing.set(i, pending);
      }
      const ref = await settleBy(pending, within);
      if (ref) landed[i] = ref;
      return missingRef(ref);
    };
    return { msg, attachments, context, land, landed };
  }

  /**
   * 后台识图用的模型：生成描述与后台识图开着、看图方式不是不识别、后台识图模型用得了时是它；否则 undefined，图只落盘写引用。
   * 模型用不了的同一原因只告警一次（后台识图失败不主动上报）
   */
  private backgroundModel(settings: VisionSettings): VisionModel | undefined {
    if (!this.cfg.vision.recognizeOnArrival || !this.cfg.vision.background || settings.visionMode === 'off') {
      return undefined;
    }
    const model = this.visionModel('background', settings);
    if (!('reason' in model)) return model;
    const reason = toSource(model.reason);
    if (!this.warnedUnusable.has(reason)) {
      this.warnedUnusable.add(reason);
      this.logger.warn(`后台识图用不了，图只存引用：${reason}`);
    }
    return undefined;
  }

  /**
   * 这一轮要识图模型描述的图的前台识图：这一轮按看图方式交描述、生成描述开着、识图模型用得了时有（用不了的原因由 turnImages
   * 交给调用方写进正文）。识图模型与后台这次识图是同一个模型时就是后台那一次，不另识别；另识别的从开始时另算识别上限。落定时
   * 有没识别出来的记一条 error
   */
  private frontOf(recognition: Recognition, acceptsImages: boolean): Recognition['front'] {
    const { msg } = recognition;
    if (!this.cfg.vision.recognizeOnArrival || !hasImage(msg)) return undefined;
    const settings = this.caps.visionSettings(msg.sessionId, msg.platform);
    if (this.routeOf(settings, acceptsImages) !== 'describe') return undefined;
    if (recognition.front) return recognition.front;
    const model = this.visionModel('foreground', settings);
    if ('reason' in model) return undefined;
    const front =
      model.id === recognition.images.model
        ? recognition.images
        : this.imagesUnit(recognition.shared, msg.sessionId, model, AbortSignal.timeout(this.cfg.recognitionTimeoutMs));
    recognition.front = { unit: front, settled: this.settle(recognition.shared, recognition.others, front) };
    front.done.then(
      ({ outcomes }) => {
        const failures = [...outcomes.values()].flatMap(o => ('failure' in o ? [o.failure] : []));
        if (failures.length === 0) return;
        this.logger.error(
          `这一轮要看的图有 ${failures.length} 张没识别出来${arrivalTag(msg)}（session=${msg.sessionId}）：${failures.join('；')}`,
        );
      },
      // 与后台共用的那一次出错已由后台记过
      err => {
        if (front !== recognition.images) {
          this.logger.warn(`前台识图出错${arrivalTag(msg)}（session=${msg.sessionId}）:`, err);
        }
      },
    );
    return recognition.front;
  }

  /** 语音视频与一部分识图都处理完：交出各自的结果与这一种落定的报告（各部分的条目按附件下标合起来） */
  private async settle(sharing: Promise<Shared>, othersUnit: Unit, imagesUnit: Unit): Promise<Settled> {
    const [shared, others, images] = await Promise.all([sharing, othersUnit.done, imagesUnit.done]);
    const report: MediaProcessReport = {
      total: shared.attachments.length,
      successCount: others.success + images.success,
      items: shared.attachments.map((_, i) => others.items.get(i) ?? images.items.get(i)!),
    };
    return { shared, others, images, report };
  }

  /**
   * 开始一部分处理：work 第一次真的要等模型时调 working（等它的各回合据此报一步），处理完给等过它的各回合报结束：要等模型的附件
   * 有没识别出来的（中途停用时还没处理的也算）报成出错
   */
  private unit(
    sessionId: string,
    texts: Unit['texts'],
    model: string | undefined,
    work: (working: () => void) => Promise<{ result: UnitResult; unrecognized: boolean }>,
  ): Unit {
    let working!: () => void;
    const state: Omit<Unit, 'done'> = {
      modelWait: new Promise<void>(resolve => (working = resolve)),
      steps: new Map(),
      over: false,
      texts,
      model,
    };
    const done = work(working).then(async ({ result, unrecognized }) => {
      state.over = true;
      await Promise.all(
        [...state.steps.values()].map(async ({ stepId, started }) => {
          await started;
          await this.step(
            sessionId,
            stepId,
            unrecognized ? 'error' : 'done',
            unrecognized ? t('unrecognized') : texts.done,
          );
        }),
      );
      return result;
    });
    return Object.assign(state, { done });
  }

  /**
   * 等这一部分的一轮（turn）：它第一次等模型时（已在等的当下）还没落定，就在调用方的异步上下文里报一步的开始（会话服务据此把它
   * 显示成这一轮里的一步）；一部分处理在每个回合里只报一次，结束由它落定时报
   */
  private reportIn(unit: Unit, sessionId: string, turnId: string): void {
    void unit.modelWait.then(() => {
      if (unit.over || unit.steps.has(turnId)) return;
      const stepId = crypto.randomUUID();
      unit.steps.set(turnId, { stepId, started: this.step(sessionId, stepId, 'start', unit.texts.start) });
    });
  }

  /** 报一步的进度（session:step） */
  private step(sessionId: string, stepId: string, status: SessionStepMessage['status'], text: TextRef): Promise<void> {
    return this.caps.events.use.emit('session:step', { sessionId, stepId, kind: 'media', status, text });
  }

  private unitContext(context: Shared['context'], deadline: AbortSignal) {
    const signal = this.caps.lifecycle.use.signal;
    const within = AbortSignal.any([signal, deadline]);
    const failureReason = (err: unknown, waits: boolean | undefined) =>
      waits && deadline.aborted
        ? `识别超时（${this.cfg.recognitionTimeoutMs / 1000} 秒）`
        : err instanceof Error
          ? err.message
          : String(err);
    const result: UnitResult = { outcomes: new Map(), items: new Map(), success: 0 };
    /** 第 i 个附件的识别落定：有结果的记下起止 */
    const recognized = (i: number, startedAt: number) => {
      const outcome = result.outcomes.get(i);
      if (outcome) outcome.recognition = { startedAt, endedAt: Date.now() };
    };
    return {
      signal,
      within,
      failureReason,
      result,
      recognized,
      text: settleBy(context, within).catch(() => undefined),
    };
  }

  private get animatedPrompt(): string {
    return this.cfg.video.animatedPrompt || DEFAULT_VISION_BATCH_PROMPT;
  }

  /** 转写视频音轨的：没开或没有能转写的时没有，不转写 */
  private get trackListener(): Listener | undefined {
    return this.cfg.video.mode === 'frames+asr' && this.cfg.audio.mode === 'enabled' ? this.pickListener() : undefined;
  }

  /** 入站与主动描述共用视频开关和后台模型选择，图片开关只管图片。 */
  private videoPlan(settings: VisionSettings): VideoPlan | undefined {
    if (this.cfg.video.mode === 'disabled') return undefined;
    const model = this.visionModel('background', settings);
    const vision = 'reason' in model ? undefined : model;
    const listener = this.trackListener;
    return vision || listener ? { vision, listener } : undefined;
  }

  /** 视频的描述记在哪一条：转写音轨的也算识别它的。context 是交给识别的语境，带了它的那一样用语境时只在本会话复用 */
  private videoSlot({ vision, listener }: VideoPlan, context?: string, sessionId?: string): CacheSlot {
    return {
      by: [vision?.id, listener && listenerId(listener)].filter(Boolean).join('\n'),
      contextSession: context && (vision?.describer.usesContext || listener?.usesContext) ? sessionId : undefined,
      variant: listener ? VIDEO_ASR_VARIANT : VIDEO_VARIANT,
    };
  }

  /**
   * 语音与视频这一部分（文件交给 file-reader 等插件，本插件不处理）。视频的帧交给后台识图模型（不看后台识图开关），音轨
   * （frames+asr）交给听语音的模型：两样都没有就不用等
   */
  private othersUnit(
    sharing: Promise<Shared>,
    sessionId: string,
    settings: VisionSettings,
    deadline: AbortSignal,
  ): Unit {
    return this.unit(sessionId, { start: t('recognizing'), done: t('recognized') }, undefined, async working => {
      using generation = descriptionGeneration();
      const { msg, attachments, context } = await sharing;
      const { signal, within, failureReason, result, recognized, text } = this.unitContext(context, deadline);
      const ctxText = await text;
      const plan = attachments.some(a => a.kind === 'video') ? this.videoPlan(settings) : undefined;
      let unrecognized = false;
      for (let i = 0; i < attachments.length; i++) {
        const att = attachments[i];
        if (att.kind === 'image') continue;
        const item: MediaProcessReport['items'][number] = { kind: att.kind };
        result.items.set(i, item);
        const run: RecognitionRun = { signal: within, generation, where: logWhere(sessionId, msg), working };
        const usable = att.kind === 'video' ? plan : this.pickListener();
        const startedAt = Date.now();
        try {
          if (att.kind === 'audio') {
            // 统一音频识别：LLM-as-audio 返回转写或描述，Whisper 仅返回转写。没有文字的补上占位，让主 LLM 知情有附件但未能识别，
            // 避免幻觉。
            // passthrough：保留原始音频，跳过自动转写，仍可按需转写
            if (this.cfg.audio.mode !== 'enabled') continue;
            signal.throwIfAborted();
            const heard = await this.heard({ attachment: att, context: ctxText, sessionId, signal: within }, run);
            item.cap = 'audio';
            const description = escapeMarkup(heard.text);
            item.description = `[音频] ${description}`;
            result.outcomes.set(i, { text: item.description, description, reused: heard.reused });
            result.success++;
          } else if (att.kind === 'video' && plan) {
            signal.throwIfAborted();
            const slot = this.videoSlot(plan, ctxText, sessionId);
            const video = await this.described('video', att.data, slot, run, data =>
              this.processVideo({ video: data }, within, plan, { hint: ctxText, sessionId }),
            );
            const seen = 'text' in video;
            if (!seen && video.error) throw video.error;
            const text = seen ? escapeMarkup(video.text) : video.failure;
            item.description = text;
            result.outcomes.set(i, { text, ...(seen ? { description: text, reused: video.reused } : {}) });
            if (seen) result.success++;
            else if (video.failure !== VIDEO_FAILURE_TEXTS.noSpeech) unrecognized = true;
            item.cap = 'vision';
          }
        } catch (err) {
          const silent = err instanceof NoSpeech;
          // 要等识别模型的没识别出来（模型出错、没返回内容、停用时还没处理）才算这一步出错，没有人声的不算
          if ((run.waits || signal.aborted) && !silent) unrecognized = true;
          if (!silent) item.error = failureReason(err, run.waits);
          if (err instanceof NoTranscript) {
            // 没有文字的写明是哪一种；为什么没有已由识别的一方写进日志
            const reason = silent ? err.message : `识别失败（${err.message}）`;
            item.description = `[${ATTACHMENT_REF_KINDS[att.kind]}] ${reason}`;
            result.outcomes.set(i, { text: item.description });
          } else if (!signal.aborted) {
            // 停用、停机时中止不是识别失败：不告警，描述位不写「未能识别」
            this.logger.warn(`附件处理失败${arrivalTag(msg)} [${att.kind}]: ${item.error}（session=${msg.sessionId}）`);
            // 把失败如实写进描述位：留空的话渲染出来只是个裸占位，LLM 无从区分「这里有个附件但没识别出来」和「这条消息本来就没有」。
            // 没取到的写明原因，她能照实说；识别模型的报错只进日志
            const reason = err instanceof SourceUnread ? item.error : undefined;
            result.outcomes.set(i, { text: unrecognizedText(att.kind, null, reason) });
          }
        }
        if (usable) recognized(i, startedAt);
      }
      return { result, unrecognized };
    });
  }

  /**
   * 识图这一部分：model 给了时用它识别这条消息的每张图（描述现成的直接用），没给时只落盘写引用（不识别：关了生成描述或后台识图、
   * 看图方式不识别、后台识图模型用不了；适配器已把引用写进正文的不再写，内联交来的落一份并写引用，否则档案里图片零痕迹、按需看
   * 无从下手）。识别失败的记原因与引用（写回时按角色写，见 outcomeText），告警一条。停用后不写回消息
   */
  private imagesUnit(
    sharing: Promise<Shared>,
    sessionId: string,
    model: VisionModel | undefined,
    deadline: AbortSignal,
  ): Unit {
    const texts = { start: t('recognizingImage'), done: t('recognizedImage') };
    return this.unit(sessionId, texts, model?.id, async working => {
      using generation = descriptionGeneration();
      const { msg, attachments, context, land } = await sharing;
      const { signal, within, failureReason, result, recognized, text } = this.unitContext(context, deadline);
      const ctxText = await text;
      // 带了本会话对话上下文的描述属于「此群此刻的解读」，只在本会话内复用，否则会把 A 群语境搬进 B 群
      const contextSession = ctxText ? msg.sessionId : undefined;
      let unrecognized = false;
      const where = logWhere(msg.sessionId, msg);
      /** 一张图识别结束的一行，另写耗时与成败 */
      const recognitionEnded = (began: number, outcome: '成功' | '失败') =>
        this.logger.debug(`识图结束${where} | 耗时=${Date.now() - began}ms | ${outcome}`);
      for (let i = 0; i < attachments.length; i++) {
        const att = attachments[i];
        if (att.kind !== 'image') continue;
        const item: MediaProcessReport['items'][number] = { kind: 'image' };
        result.items.set(i, item);
        /** 这张图落盘后的引用；识别失败时照留 */
        let imageRef: string | null = null;
        const run: RecognitionRun = { signal: within, generation, where, working };
        const startedAt = Date.now();
        try {
          signal.throwIfAborted();
          // 落盘等待都受时限约束。到时只放弃尚未取得的引用，已有描述仍可用。
          imageRef = await land(i, within).catch(err => {
            if (within.aborted) return null;
            if (!model) throw err;
            item.error = failureReason(err, false);
            this.logger.warn(`${item.error}，描述不带引用（session=${msg.sessionId}）`);
            return null;
          });
          signal.throwIfAborted();
          if (!model) {
            item.description = imagePointer(imageRef);
            result.outcomes.set(i, { text: item.description });
            continue;
          }
          item.cap = 'vision';
          const { text: raw, reused } = await this.described(
            'image',
            att.data,
            { by: model.id, contextSession },
            run,
            async source => {
              const began = Date.now();
              item.processor = model.describer.name;
              // 开始一行与结束那一行配对（动图抽帧与静图同一行）
              this.logger.debug(`识图开始${where}`);
              try {
                const bytes = await settleBy(readSourceBytes(source, '图片', within), within);
                const described = await this.recognizeImage(model, bytes, ctxText, msg.sessionId, within);
                within.throwIfAborted();
                recognitionEnded(began, '成功');
                return described;
              } catch (err) {
                recognitionEnded(began, '失败');
                throw err;
              }
            },
          );
          // 缓存只存裸描述，各消费点按自己的形态包装
          const description = escapeMarkup(raw);
          item.description = imageDescription(description, imageRef);
          result.outcomes.set(i, { text: item.description, description, reused });
          result.success++;
        } catch (err) {
          if (run.waits || (model && signal.aborted)) unrecognized = true;
          const reason = failureReason(err, run.waits);
          item.error = reason;
          if (!signal.aborted) {
            this.logger.warn(`附件处理失败${arrivalTag(msg)} [image]: ${reason}（session=${msg.sessionId}）`);
            result.outcomes.set(i, { failure: reason, ref: imageRef });
          }
        }
        if (model) recognized(i, startedAt);
      }
      return { result, unrecognized };
    });
  }

  /**
   * 用 model 识别一张图，交回裸描述与它能不能进描述缓存。动图（多帧的 GIF、APNG、动态 WebP 与视频容器）走视频帧流程获得综合
   * 描述，按读到的字节判。抽不出帧的动图退回整图识别，直通主模型时则跳过；抽出了帧、识图模型没返回内容的同样退回，这一次的描述
   * 不进缓存。没返回内容时抛出；到了识别上限不再等
   */
  private async recognizeImage(
    model: VisionModel,
    bytes: Uint8Array,
    ctxText: string | undefined,
    sessionId: string,
    within: AbortSignal,
  ): Promise<Recognized> {
    const context = { hint: ctxText, sessionId };
    const frames = needsFrames(bytes)
      ? await settleBy(
          this.processVideo({ animated: bytes }, within, { vision: model, listener: this.trackListener }, context),
          within,
        )
      : undefined;
    if (frames && 'text' in frames) return frames;
    // 自动归档路径：单次自路由推理（模型看图自判类型、按类型给相应详略），不再前置一次分类推理。显式覆盖的 cfg.vision.prompt
    // 视为用户强意图，直接尊重。basePrompt（完整 prompt 覆盖）vs hint（额外追加约束）语义分离，避免两段 prompt 同时存在产生指令冲突
    const basePrompt = this.cfg.vision.prompt || DEFAULT_VISION_AUTO_PROMPT;
    this.logger.info(`[vision.describe] source=auto promptChars=${basePrompt.length} (session=${sessionId})`);
    const raw = await settleBy(
      model.describer.describe({
        images: [staticImageSource(bytes)],
        basePrompt,
        context: ctxText,
        sessionId,
        signal: within,
      }),
      within,
    );
    if (!raw) throw new Error('识别模型没有返回内容');
    return { text: raw, cacheable: !frames?.framed };
  }

  /**
   * 写回交来的消息对象：只补不换，都按写回这一刻的对象读。识别期间 file-reader 可能已把文件附件的 data 换成存成的附件地址、写好
   * 文件描述（输入阶段中间件的先后取决于登记方的位次，file-reader 在前；一到就开始的识别，输入阶段不一定等它），整表覆盖会把地址
   * 改回原始数据、把文件描述冲掉。识别期间输入阶段的中间件还可能增、删或换了附件的顺序：写回这一刻的附件按种类和 data 对上这次处理的
   * 附件（种类与 data 都相同的按先后一一对上），对不上的（删掉的、新加的、换了 data 的）不写。data 是附件内容的来源，本插件只读
   * 不改（落盘的地址另写在 ref 上），描述缓存也按它认图。attachments 逐项只补落盘的地址（ref）、识别文字（description，连同
   * 它是不是用了存下的 descriptionReused）与写进描述位的那一次识别的起止（recognition，失败的也写），描述位只填本插件写了的位（文件、直通音频等保留已有值）。后台写回不覆盖前台已经写好的
   * 图位和描述。
   */
  private writeBack(
    { attachments, landed }: Shared,
    target: IncomingMessage,
    others: UnitResult,
    images?: { result: UnitResult; role: Role },
  ): void {
    if (this.caps.lifecycle.use.signal.aborted) return;
    const current = target.attachments ?? [];
    const unclaimed = new Map<string, number[]>();
    const keyOf = (a: MessageAttachment) => `${a.kind}:${a.data}`;
    for (let i = attachments.length - 1; i >= 0; i--) {
      const key = keyOf(attachments[i]);
      const indices = unclaimed.get(key);
      if (indices) indices.push(i);
      else unclaimed.set(key, [i]);
    }
    /** 写回这一刻的各个附件是这次处理的第几个；对不上的没有 */
    const origin = current.map(a => unclaimed.get(keyOf(a))?.pop());
    const slots = current.map((_, j) => target._attachmentDescriptions?.[j]);
    const written = new Map<number, Pick<MessageAttachment, 'description' | 'descriptionReused' | 'recognition'>>();
    const fill = (result: UnitResult, role: Role) => {
      origin.forEach((i, j) => {
        const outcome = i === undefined ? undefined : result.outcomes.get(i);
        if (!outcome) return;
        const text = outcomeText(outcome, role);
        if (text !== undefined) slots[j] = text;
        written.set(j, {
          ...('description' in outcome && outcome.description
            ? { description: outcome.description, descriptionReused: outcome.reused }
            : {}),
          ...(outcome.recognition ? { recognition: outcome.recognition } : {}),
        });
      });
    };
    fill(others, 'background');
    if (images && (images.role === 'foreground' || !this.frontSettled(target))) fill(images.result, images.role);
    target.attachments = current.map((a, j) => {
      const i = origin[j];
      if (i === undefined) return a;
      return { ...a, ...(landed[i] ? { ref: landed[i] } : {}), ...written.get(j) };
    });
    target._attachmentDescriptions = slots;
  }

  /**
   * 抽帧内核：本地动图/视频文件 → 均匀采样的关键帧 data URI（识图、describeImage 与直通三处共用）。抽不出返回 []。
   * signal 交给 ffprobe 与 ffmpeg，调用中止时由 process 服务停掉它们，不等到各自的超时
   */
  private async framesFromLocal(path: string, maxFrames: number, signal: AbortSignal): Promise<string[]> {
    const totalFrames = await getFrameCount(path, signal);
    if (totalFrames <= 0) {
      this.logger.debug(`[frames] ffprobe 未数出帧（探测失败或非视频容器）`);
      return [];
    }
    try {
      const frames = await extractFrames(path, selectFrameIndices(totalFrames, maxFrames), signal);
      this.logger.debug(`[frames] total=${totalFrames} → 采样 ${frames.length}/${maxFrames}`);
      return frames;
    } catch (err) {
      // 中止不按抽帧失败处理：返回 [] 会让调用方退回整图识别，中止之后还发起一次识图
      signal.throwIfAborted();
      this.logger.warn(`[frames] 抽帧失败: ${(err as Error).message}`);
      return [];
    }
  }

  /** 已读到的动图或视频字节 → 关键帧：写进临时文件再抽；写不出、抽不出或抽帧出错时为 []，中止时抛中止原因 */
  private async framesOf(bytes: Uint8Array, maxFrames: number, signal: AbortSignal): Promise<string[]> {
    const local = await materializeBytes(bytes);
    if (!local) {
      this.logger.debug('[frames] 动图写不进临时文件，不抽帧');
      return [];
    }
    try {
      return await this.framesFromLocal(local.path, maxFrames, signal);
    } finally {
      await local.cleanup();
    }
  }

  /**
   * 原图交给主模型之前的形态变换（agent:llm:before 中间件内核 / analyze_image 直通分支）：动图抽帧为多张静图，静图规范化后交出；
   * 交不出的那一张不交，交回原因（failures），由调用方写给主模型并记日志。要不要抽帧按来源的字节判（见 needsFrames），
   * 网址先下载下来判，静图按读到的字节转成 data URL 交出。
   *
   * 读到静图字节时，按文件头确定类型并编码为 data URI。无法取到图片的网址不交给模型。
   * 规范化出的静图只交完整的 PNG、JPEG、WebP 与 GIF，每张至多 20 MiB、每边至多 8000 像素（见
   * checkModelImage）；动图只交抽出的帧，帧过同一道关，一帧不过或抽不出帧的整张不交。
   *
   * signal（analyze_image 直通分支交这次调用的）与本插件这次激活的合起来（见 callSignal），交给读来源字节与抽帧：中止时
   * 抛中止原因，不等满 ffprobe、ffmpeg 的超时。
   */
  async transformModelImages(
    images: string[],
    callerSignal?: AbortSignal,
  ): Promise<{ images: string[]; failures: string[] }> {
    const signal = this.callSignal(callerSignal);
    const out: Awaited<ReturnType<MediaServiceImpl['transformModelImages']>> = { images: [], failures: [] };
    for (const source of images) {
      try {
        const bytes = await readSourceBytes(source, '图片', signal);
        if (needsFrames(bytes)) {
          const frames = await this.framesOf(bytes, this.cfg.animatedImage.maxFrames, signal);
          if (frames.length > 0) {
            // 抽出的帧是 PNG（见 extractFrames）、保持源图的宽高，与静图过同一道关：一帧不过就抛出，整张不交、原因记一条
            for (const frame of frames)
              checkModelImage(Buffer.from(frame.slice(frame.indexOf(',') + 1), 'base64'), 'PNG');
            this.logger.info(`[passthrough] 动图抽帧 ${frames.length} 帧直通主模型`);
            out.images.push(...frames);
          } else out.failures.push('动图抽不出帧（缺 ffmpeg 或解码不了），主模型只收静图');
        } else out.images.push(staticImageSource(bytes, checkModelImage));
      } catch (err) {
        signal.throwIfAborted();
        out.failures.push(err instanceof Error ? err.message : String(err));
      }
    }
    return out;
  }

  /**
   * 视频：抽帧（交给 vision；没有时不识别画面）+ 抽音轨转写（有 listener 时）→ 拼综合描述。
   * 视频传来源地址或下载到的字节，动图传判定时已读到的字节，两者各用自己的抽帧上限。帧识别与音轨转写按 sessionId 记账。
   * signal 交给下载、ffprobe、ffmpeg 与帧识别：中止时抛中止原因，不等到各自的时限。
   */
  private async processVideo(
    source: { video: string | Uint8Array } | { animated: Uint8Array },
    signal: AbortSignal,
    { vision, listener }: VideoPlan,
    { hint: contextText, sessionId }: DescribeVideoOptions,
  ): Promise<VideoResult> {
    // 显式占位，避免 LLM 看不到"视频曾到达但没有地址可取"这一事实
    if ('video' in source && source.video.length === 0) return { failure: VIDEO_FAILURE_TEXTS.noUrl };
    const animated = 'animated' in source;
    const local = animated
      ? await materializeBytes(source.animated)
      : await materializeAttachment(source.video, '视频', signal);
    if (!local) {
      this.logger.debug('动图写不进临时文件，不抽帧');
      return { failure: VIDEO_FAILURE_TEXTS.noFrames };
    }
    const t0 = Date.now();
    this.logger.info(`[video] 开始处理 sourceKind=${animated ? 'animated' : 'video'} mode=${this.cfg.video.mode}`);
    const maxFrames = animated ? this.cfg.animatedImage.maxFrames : this.cfg.video.maxFrames;
    let frames: string[];
    let audioDataUrl: string | null = null;
    /** 画面与音轨里有一段这一次没识别出来 */
    let partial = false;
    /** 抽出来了、没识别成的第一个原因 */
    let error: unknown;
    try {
      frames = vision ? await this.framesFromLocal(local.path, maxFrames, signal) : [];
      if (listener) {
        audioDataUrl = await extractAudioTrack(local.path, signal);
        if (!audioDataUrl) {
          partial = await hasAudioTrack(local.path, signal);
          this.logger.info(`[video] extractAudioTrack 返回空，${partial ? '音轨没抽出来' : '无可用音轨'}`);
        }
      }
    } finally {
      await local.cleanup();
    }
    signal.throwIfAborted();
    const frameTexts: string[] = [];
    if (vision) {
      this.logger.info(`[video] 抽帧采样 ${frames.length}/${maxFrames} 帧（实际抽出/期望上限）`);
      if (frames.length > 0) {
        const text = await vision.describer.describe({
          images: frames,
          basePrompt: animated ? this.animatedPrompt : undefined,
          hint: this.cfg.video.framesHint ?? '以下为同一视频的关键帧，按时间顺序排列。',
          context: contextText,
          sessionId,
          signal,
        });
        if (text) {
          frameTexts.push(`${this.cfg.video.framePrefix}${text}`);
        } else {
          error = new Error('识别模型没有返回内容');
          this.logger.warn(
            `[video] vision 综合描述返回空：${frames.length} 帧未产出文本（详见上方 vision.describe 日志）`,
          );
        }
      } else {
        this.logger.warn(`[video] 未抽出关键帧（ffprobe 失败/非视频容器/解码失败）`);
      }
      if (frameTexts.length === 0) partial = true;
    }

    if (listener && audioDataUrl) {
      try {
        const attachment = { kind: 'audio' as const, data: audioDataUrl, mimeType: 'audio/mpeg' };
        const text = await this.listen(listener, { attachment, context: contextText, sessionId, signal });
        frameTexts.push(`${this.cfg.video.audioTrackPrefix}${text}`);
      } catch (err) {
        signal.throwIfAborted();
        if (err instanceof NoSpeech) this.logger.info(`[video] 音轨抽取成功但没有转写: ${err.message}`);
        else {
          partial = true;
          error ??= err;
          this.logger.warn(`音频识别失败: ${err instanceof Error ? err.message : err}`);
        }
      }
    }

    this.logger.info(`[video] 完成 ${Date.now() - t0}ms：产出 ${frameTexts.length} 段（帧综合 + 音轨转写）`);
    if (frameTexts.length === 0) {
      return { failure: VIDEO_FAILURE_TEXTS[partial ? 'noFrames' : 'noSpeech'], error, framed: frames.length > 0 };
    }
    return { text: frameTexts.join('\n'), cacheable: !partial };
  }

  // ===== 单图、单视频识别与描述缓存 =====

  lookupDescription(imageUrl: string, sessionId?: string): string | null {
    return this.storedDescription(imageUrl, this.caps.visionSettings(sessionId), sessionId, [undefined]);
  }

  /**
   * 交不出原图的一张，以前识别过的写成历史里的样子（描述与引用）：先取按本会话的语境识别的，没有再取没带语境的。没识别过的没有。
   * 不为它现去识别
   */
  describedPointer(image: string, sessionId?: string, platform?: string): string | undefined {
    const settings = this.caps.visionSettings(sessionId, platform);
    const stored = this.storedDescription(image, settings, sessionId, [sessionId, undefined]);
    if (stored === null) return undefined;
    return imageDescription(escapeMarkup(stored), isWebUrl(image) || isStorageUri(image) ? image : null);
  }

  /** 存下的图片描述，不识别、不取来源：先后台识图模型写的、再识图模型写的，各按 contexts（描述里掺了哪个会话的语境）的先后找 */
  private storedDescription(
    image: string,
    settings: VisionSettings,
    sessionId: string | undefined,
    contexts: Array<string | undefined>,
  ): string | null {
    for (const ref of [settings.backgroundVisionModel, settings.visionModel]) {
      for (const context of contexts) {
        const hit = ref && lookupCachedDescription(entryIdOf(ref), image, context);
        if (!hit) continue;
        this.logger.debug(`${RECOGNITION.image}命中缓存${logWhere(sessionId)}`);
        return hit;
      }
    }
    return null;
  }

  rememberDescriptionAlias(source: string, landedRef: string): void {
    rememberDescriptionAlias(source, landedRef);
  }

  /**
   * 替调用方做的处理用的中止信号：调用方的与本插件这次激活的合起来，调用方没中止、本插件停用或重启时下载、抽帧与识别同样
   * 停下；调用方不给时只用本插件的
   */
  callSignal(signal: AbortSignal | undefined): AbortSignal {
    const own = this.caps.lifecycle.use.signal;
    return signal ? AbortSignal.any([signal, own]) : own;
  }

  /**
   * 单图描述（带缓存 + 自动判定动图）。供 analyze_image 工具与外部直接调用。用哪个模型、看图方式与开关怎么管见契约；中止信号
   * 见 callSignal
   */
  async describeImage(imageUrl: string, opts: DescribeImageOptions = {}): Promise<string> {
    const settings = this.caps.visionSettings(opts.sessionId);
    let model: VisionModel;
    if (opts.background) {
      const background = this.backgroundModel(settings);
      if (!background) return '';
      model = background;
    } else {
      if (settings.visionMode === 'off') throw new Error(toSource(t('visionOff')));
      const foreground = this.visionModel('foreground', settings);
      if ('reason' in foreground) throw new Error(toSource(foreground.reason));
      model = foreground;
    }

    // 描述缓存按详略档分键：auto（默认）与不带前文的到达识别共用一条，casual/detailed/professional 各自一条——
    // 否则「详细分析」会直接命中到达时写下的简述。带 hint 仍不进缓存（不同意图结果不同）。
    const detailLevel = opts.detailLevel ?? 'auto';
    const slot = opts.hint ? undefined : { by: model.id, variant: detailLevel === 'auto' ? undefined : detailLevel };
    const signal = this.callSignal(opts.signal);
    using generation = descriptionGeneration();
    const run = { signal, generation, where: logWhere(opts.sessionId) };
    const { text } = await this.described('image', imageUrl, slot, run, async source => ({
      text: await this.describeBytes(model, await readSourceBytes(source, '图片', signal), detailLevel, opts, signal),
      cacheable: true,
    }));
    return text;
  }

  /** 按详略档描述读到的一张图，动图抽帧 */
  private async describeBytes(
    model: VisionModel,
    bytes: Uint8Array,
    detailLevel: NonNullable<DescribeImageOptions['detailLevel']>,
    { hint, sessionId }: DescribeImageOptions,
    signal: AbortSignal,
  ): Promise<string> {
    const frames = needsFrames(bytes) ? await this.framesOf(bytes, this.cfg.animatedImage.maxFrames, signal) : [];
    const animated = frames.length > 0;
    let basePrompt: string;
    if (animated) {
      basePrompt = this.animatedPrompt;
    } else {
      if (detailLevel === 'casual') {
        basePrompt = this.cfg.vision.prompt || DEFAULT_VISION_PROMPT;
      } else if (detailLevel === 'detailed') {
        basePrompt = DEFAULT_VISION_DETAILED_PROMPT;
      } else if (detailLevel === 'professional') {
        basePrompt = DEFAULT_VISION_PROFESSIONAL_PROMPT;
      } else {
        basePrompt = this.cfg.vision.prompt || DEFAULT_VISION_AUTO_PROMPT;
      }
      this.logger.info(`[vision.describe] source=tool detailLevel=${detailLevel} promptChars=${basePrompt.length}`);
    }
    return model.describer.describe({
      images: animated ? frames : [staticImageSource(bytes)],
      basePrompt,
      hint,
      sessionId,
      signal,
    });
  }

  /**
   * 本地视频用 file:// 地址。帧交给这个会话的后台识图模型（用不了时只转写音轨），hint 为空时才读写描述缓存（file:// 的不读写），
   * /clear 里归 video 类型。
   */
  async describeVideo(videoUrl: string, opts: DescribeVideoOptions = {}): Promise<string> {
    if (!videoUrl) return '';
    const plan = this.videoPlan(this.caps.visionSettings(opts.sessionId));
    if (!plan) return '';
    const slot = opts.hint ? undefined : this.videoSlot(plan);
    const signal = this.callSignal(opts.signal);
    using generation = descriptionGeneration();
    try {
      const run = { signal, generation, where: logWhere(opts.sessionId) };
      const result = await this.described('video', videoUrl, slot, run, data =>
        this.processVideo({ video: data }, signal, plan, opts),
      );
      if ('failure' in result) {
        // 有 error 的已在识别时告警
        if (!result.error) this.logger.warn(result.failure);
        return '';
      }
      return result.text;
    } catch (err) {
      // 调用方中止、停用、停机时中止不是描述失败：不告警
      if (!signal.aborted) {
        this.logger.warn(`describeVideo 失败: ${err instanceof Error ? err.message : err}`);
      }
      return '';
    }
  }
}
