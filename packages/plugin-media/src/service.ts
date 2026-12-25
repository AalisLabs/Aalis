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
  TranscribeOptions,
  TurnImages,
} from '@aalis/api-media';
import { inlineBase64, type SessionAttachmentsService, settleBy } from '@aalis/api-media';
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
  type DescriptionCache,
  type DescriptionSlot,
  VIDEO_ASR_VARIANT,
  VIDEO_VARIANT,
} from './cache.js';
import { buildIncomingImageContext } from './context.js';
import {
  dataUrl,
  extractAudioTrack,
  extractFrames,
  getFrameCount,
  isVideo,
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

type ReportItem = MediaProcessReport['items'][number];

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

/** 没有文字的具体原因：写进描述位，工具也照实交回；公开的转写接口用 undefined 表示没有文字 */
class NoText extends Error {}
/** 语音识别服务回了空文字：没有人声，不算出错。模型的空响应不是（见 docs/services/media.md 第 7 节） */
class NoSpeech extends NoText {}

/** 识别出的文字。cacheable 为假的不进描述缓存，下次照样识别；reused 是用了描述缓存里的，没有识别 */
type Recognized = { text: string; cacheable: boolean; reused?: true };

/** 日志里识别各种内容的叫法 */
const RECOGNITION = { image: '识图', video: '视频识别', audio: '语音转写' } as const;

/** 日志行写在动作后面的：到达序号与会话，没有的不写；不写正文与昵称 */
const logWhere = (sessionId: string | undefined, msg: Pick<IncomingMessage, 'arrival'> = {}): string =>
  `${arrivalTag(msg)}${sessionId ? ` | session=${sessionId}` : ''}`;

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

/** 一次识别：中止信号，日志里写明是哪一次的（见 {@link logWhere}）；用不上描述缓存、要识别时调 waits */
interface RecognitionRun {
  signal: AbortSignal;
  where: string;
  waits?: () => void;
}

/** 这一轮的图怎么看：images 是原图交给主模型，describe 是交识图模型写的描述，reason 是看不了的原因 */
type VisionRoute = 'images' | 'describe' | { reason: TextRef };

/**
 * 一个附件写进描述位的结果：text 是写进去的话（没有的不写），description 是识别文字、reused 是它用了描述缓存里的（写回附件的
 * description 与 descriptionReused）；识图失败的记原因与引用，前台与后台写回时写法不同。交去识别过的另带识别的起止 recognition
 */
type Outcome = (
  | { text: string | undefined; description?: string; reused?: true }
  | { failure: string; ref: string | null }
) & { recognition?: TimeSpan };

/** 一部分处理的结果：各附件的描述位结果与报告条目（按附件下标）。failed 是有要识别的附件没识别出来，没有人声的不算 */
interface UnitResult {
  outcomes: Map<number, Outcome>;
  items: Map<number, ReportItem>;
  failed: boolean;
}

/** 一条消息的一部分处理：语音与视频，或用一个识图模型看图。各部分同时跑，互不等 */
interface Unit {
  /** 处理完；处理出错时拒绝 */
  done: Promise<UnitResult>;
  /** 处理完之后的结果 */
  result?: UnitResult;
  /** 头一次有描述缓存里没有、要识别的附件时落定：等它的一轮从这时起报一步 */
  waits: Promise<void>;
  /** 报过这一步的各个回合 */
  turns: Set<string>;
  /** 这一步报开始、报完成用的话 */
  texts: { start: TextRef; done: TextRef };
  /** 识图用的模型条目 id（只有识图的部分有）：前台识图与后台这次是同一个模型时共用后台那一次 */
  model?: string;
}

/**
 * 识别的是哪条消息：attachments 是开始那一刻的附件清单，内联交来的图存成会话附件的，地址记在它的 ref 上；context 是交给识别模型的
 * 近期聊天，没开、没有时为 undefined；unstored 是存不下的图与原因
 */
interface Arrived {
  msg: IncomingMessage;
  attachments: MessageAttachment[];
  context: Promise<string | undefined>;
  unstored: Promise<Map<MessageAttachment, Error>>;
}

/**
 * 一条消息的那一次处理：语音与视频（others），图（images：后台识图，或只写引用），前台识图（front，只在这一轮要识图模型的描述时
 * 有）。记在消息对象上，展开拷贝带着同一份
 */
interface Recognition extends Arrived {
  others: Unit;
  images: Unit;
  front?: Unit;
  /** 后台处理的报告，发过 media:processed 之后交出 */
  report: Promise<MediaProcessReport>;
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
 * 调度器用到的能力。llm / asr 是 processor 池的两个来源；memory 供识别上下文取历史；attachments 存内联交来的图。四者都可缺席（各自
 * 路径降级）。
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
  descriptions: DescriptionCache;
  visionSettings: (sessionId?: string, platform?: string) => VisionSettings;
}

export interface MediaConfigResolved {
  /** 语音、视频与后台识图共用的时限（毫秒）。前台复用同模型的后台识图，另起识图时重新计时。 */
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
      if (!('reason' in model)) {
        const recognition = (msg as Recognizing)[this.recognitionKey];
        if (!recognition?.front?.result) return { wait: true };
        // 识别途中展开的拷贝还没写回过：说不用等之前先写上
        this.writeBack(recognition, msg);
        return { wait: false };
      }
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
      if (!(err instanceof NoText)) this.logger.warn(`音频识别失败: ${err instanceof Error ? err.message : err}`);
      return undefined;
    }
  }

  /**
   * 包内的转写入口，描述缓存里有的直接用。指定了语种的不读写缓存：同一段语音各语种的结果不同。调用方用 callSignal 把整次操作（含
   * 下载、抽音轨）接到同一个信号上
   */
  async hear(input: TranscribeInput): Promise<string> {
    return (await this.heard(input, { signal: input.signal, where: logWhere(input.sessionId) })).text;
  }

  private async heard(input: TranscribeInput, run: RecognitionRun): Promise<Recognized> {
    if (this.cfg.audio.mode === 'disabled') {
      throw new NoText('音频识别已关闭，请在媒体插件的「音频识别」里把「模式」设为「启用」');
    }
    const listener = this.pickListener();
    if (!listener) {
      this.logger.debug('无音频处理器可用（asr / audio LLM 均未注册）');
      throw new NoText('没有能转写音频的模型或语音识别服务');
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

  /** 交给 listener 转写，没有文字时抛 {@link NoText} */
  private async listen(listener: Listener, input: TranscribeInput): Promise<string> {
    const text = await listener.transcribe({ ...input, language: input.language ?? this.cfg.audio.language });
    input.signal.throwIfAborted();
    if (!text) throw new NoText('识别模型没有返回内容');
    return text;
  }

  /**
   * 识别一份内容，描述缓存里有的直接用：不识别，来源定得出内容的也不取，时限到了照样用。slot 是缓存里的哪一条，不读写缓存的不给。
   * 没有时按 recognize 识别取到的内容，成了的记下（cacheable 为假、内容定不出的不记）。中止时不再等，迟到的结果不用。用了存下的记
   * 一行日志
   */
  private async described(
    kind: keyof typeof RECOGNITION,
    source: string,
    slot: DescriptionSlot | undefined,
    run: RecognitionRun,
    recognize: (data: string | Uint8Array) => Promise<Recognized>,
  ): Promise<Recognized> {
    const { signal, where } = run;
    const stored = (hash: string | undefined): Recognized | undefined => {
      const text = slot && hash && this.caps.descriptions.lookup(slot, hash);
      if (!text) return undefined;
      this.logger.debug(`${RECOGNITION[kind]}命中缓存${where}`);
      return { text, cacheable: true, reused: true };
    };
    const fresh = async (): Promise<Recognized> => {
      signal.throwIfAborted();
      const { data, hash } = await this.caps.descriptions.read(source, ATTACHMENT_REF_KINDS[kind], signal);
      const same = stored(hash);
      if (same) return same;
      const result = await recognize(data);
      signal.throwIfAborted();
      if (slot && hash && result.cacheable) this.caps.descriptions.remember(slot, hash, result.text);
      return result;
    };
    const known = stored(this.caps.descriptions.hashOf(source));
    if (known) return known;
    run.waits?.();
    return settleBy(fresh(), signal);
  }

  /**
   * 同一条消息在一个实例里只处理一次：记号挂在第一次交来的消息对象上，展开拷贝带着它，一到就记下时开始的处理，判定、输入阶段的
   * 中间件与归档拿原对象或它的展开拷贝再调时拿到同一次处理，不重复识别，结果写回各自交来的那个对象。成败都不重来；换了实例的照常
   * 识别（见 recognitionKey）。带 options.turn 的是等它的一轮：给了 acceptsImages 时按看图方式开始前台识图（见 frontOf），这一轮要
   * 等的识别还没完时报一步（见 follow）
   */
  async processMessage(msg: IncomingMessage, options?: ProcessMessageOptions): Promise<MediaProcessReport> {
    const recognition = this.recognitionOf(msg);
    const turn = options?.turn;
    const front = turn?.acceptsImages === undefined ? undefined : this.frontOf(recognition, turn.acceptsImages);
    if (turn) {
      await Promise.all([recognition.others, front].map(unit => unit && this.follow(unit, msg.sessionId, turn.id)));
    }
    const report = await (front ? this.reportOf(recognition, front) : recognition.report);
    this.writeBack(recognition, msg);
    return report;
  }

  /**
   * 输入阶段的中间件等的：这条消息的语音与视频处理完，结果写回 msg（与 processMessage 同一次处理）。不等图：主模型能看图时原图
   * 直通，要识图模型描述的由 agent 在交给模型之前带 turn 等
   */
  async othersOf(msg: IncomingMessage): Promise<void> {
    const recognition = this.recognitionOf(msg);
    await recognition.others.done;
    this.writeBack(recognition, msg);
  }

  /** 这条消息的那一次处理：没开始的从这里开始，记号挂在它上面。处理出错时记一条告警，各调用方拿到同一次拒绝、不各记一条 */
  private recognitionOf(msg: IncomingMessage): Recognition {
    const marked = msg as Recognizing;
    const existing = marked[this.recognitionKey];
    if (existing) return existing;
    const attachments = (msg.attachments ?? []).map(att => ({ ...att }));
    const { enabled, maxMessages } = this.cfg.contextHistory;
    const context =
      attachments.length > 0 && enabled
        ? buildIncomingImageContext({ memory: this.caps.memory, logger: this.logger }, msg, maxMessages)
        : undefined;
    const arrived: Arrived = {
      msg,
      attachments,
      context: Promise.resolve(context).then(text => text || undefined),
      unstored: this.land(msg, attachments),
    };
    const settings = this.caps.visionSettings(msg.sessionId, msg.platform);
    const deadline = AbortSignal.timeout(this.cfg.recognitionTimeoutMs);
    const others = this.othersUnit(arrived, settings, deadline);
    const images = this.imagesUnit(arrived, hasImage(msg) ? this.backgroundModel(settings) : undefined, deadline);
    const report = this.reportOf({ attachments, others }, images).then(async report => {
      if (attachments.length > 0 && !this.caps.lifecycle.use.signal.aborted) {
        await this.caps.events.use.emit('media:processed', { sessionId: msg.sessionId, report });
      }
      return report;
    });
    report.catch(err => this.logger.warn(`附件识别出错${arrivalTag(msg)}（session=${msg.sessionId}）:`, err));
    const recognition: Recognition = { ...arrived, others, images, report };
    marked[this.recognitionKey] = recognition;
    return recognition;
  }

  /** 内联交来的图（入口没先存下的）存成这个会话的附件，地址记在 ref 上：别的地方不存它，不存原图就丢了。交回存不下的与原因 */
  private async land(msg: IncomingMessage, attachments: MessageAttachment[]): Promise<Map<MessageAttachment, Error>> {
    const unstored = new Map<MessageAttachment, Error>();
    for (const att of attachments) {
      const payload = att.kind === 'image' ? inlineBase64(att.data) : undefined;
      if (!payload) continue;
      const file = { kind: att.kind, bytes: Buffer.from(payload, 'base64'), name: att.name };
      try {
        att.ref = await this.caps.attachments.use.write(msg.sessionId, file, {
          from: msg.platform,
          sender: msg.userId,
        });
      } catch (err) {
        unstored.set(att, new Error(`图片落盘失败：${toSource(withoutLocations(textOf(err)))}`));
      }
    }
    return unstored;
  }

  /**
   * 后台识图用的模型：生成描述与后台识图开着、看图方式不是不识别、后台识图模型用得了时是它；否则 undefined，图只写引用。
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
  private frontOf(recognition: Recognition, acceptsImages: boolean): Unit | undefined {
    const { msg, images } = recognition;
    if (!this.cfg.vision.recognizeOnArrival || !hasImage(msg)) return undefined;
    const settings = this.caps.visionSettings(msg.sessionId, msg.platform);
    if (this.routeOf(settings, acceptsImages) !== 'describe') return undefined;
    if (recognition.front) return recognition.front;
    const model = this.visionModel('foreground', settings);
    if ('reason' in model) return undefined;
    const front =
      model.id === images.model
        ? images
        : this.imagesUnit(recognition, model, AbortSignal.timeout(this.cfg.recognitionTimeoutMs));
    recognition.front = front;
    front.done.then(
      ({ outcomes }) => {
        const failures = [...outcomes.values()].flatMap(o => ('failure' in o ? [o.failure] : []));
        if (failures.length === 0) return;
        this.logger.error(
          `这一轮要看的图有 ${failures.length} 张没识别出来${arrivalTag(msg)}（session=${msg.sessionId}）：${failures.join('；')}`,
        );
      },
      // 整个出错的，后台那一次同样出错、已记过
      () => {},
    );
    return front;
  }

  /** 语音视频与一部分识图都处理完：合成一份报告，条目按附件的先后 */
  private async reportOf(
    { attachments, others }: Pick<Recognition, 'attachments' | 'others'>,
    images: Unit,
  ): Promise<MediaProcessReport> {
    const results = await Promise.all([others.done, images.done]);
    const items = new Map(results.flatMap(result => [...result.items]));
    const outcomes = results.flatMap(result => [...result.outcomes.values()]);
    return {
      total: attachments.length,
      successCount: outcomes.filter(outcome => 'description' in outcome).length,
      items: attachments.map((_, i) => items.get(i)!),
    };
  }

  /**
   * 等这一部分的一轮（turn）报一步：有要识别的附件时在调用方的异步上下文里报开始（会话服务据此把它显示成这一轮里的一步），处理完报
   * 结束，有没识别出来的报成出错；用描述缓存里的、已处理完的不报。在每个回合里只报一次
   */
  private async follow(unit: Unit, sessionId: string, turnId: string): Promise<void> {
    if (unit.turns.has(turnId)) return;
    unit.turns.add(turnId);
    await Promise.race([unit.waits, unit.done]);
    if (unit.result) return;
    const stepId = crypto.randomUUID();
    const step = (status: SessionStepMessage['status'], text: TextRef) =>
      this.caps.events.use.emit('session:step', { sessionId, stepId, kind: 'media', status, text });
    await step('start', unit.texts.start);
    const { failed } = await unit.done;
    await step(failed ? 'error' : 'done', failed ? t('unrecognized') : unit.texts.done);
  }

  /**
   * 开始一部分处理：recognize 逐个识别它管的附件（不管的没有结果），交回写进描述位的。没识别出来的写进报告、记一行日志，failure 交回
   * 描述位写成什么；停用、停机时中止不是识别失败，不记日志、不写描述位
   */
  private unit(
    { msg, attachments, context }: Arrived,
    deadline: AbortSignal,
    {
      recognize,
      failure,
      ...unit
    }: Pick<Unit, 'texts' | 'model'> & {
      recognize: (
        att: MessageAttachment,
        item: ReportItem,
        run: RecognitionRun,
        context: string | undefined,
      ) => Promise<Extract<Outcome, { text: unknown }> | undefined>;
      failure: (att: MessageAttachment, reason: string, err: unknown) => Outcome;
    },
    mine: (att: MessageAttachment) => boolean,
  ): Unit {
    const { signal } = this.caps.lifecycle.use;
    let waiting!: () => void;
    const waits = new Promise<void>(resolve => (waiting = resolve));
    const within = AbortSignal.any([signal, deadline]);
    const where = logWhere(msg.sessionId, msg);
    const work = async (): Promise<UnitResult> => {
      const result: UnitResult = { outcomes: new Map(), items: new Map(), failed: false };
      const text = await context;
      for (const [i, att] of attachments.entries()) {
        if (!mine(att)) continue;
        const item: ReportItem = { kind: att.kind };
        result.items.set(i, item);
        const startedAt = Date.now();
        let waited = false;
        const begin = () => {
          waited = true;
          waiting();
        };
        try {
          signal.throwIfAborted();
          const outcome = await recognize(att, item, { signal: within, where, waits: begin }, text);
          if (!outcome) continue;
          item.description = outcome.text;
          result.outcomes.set(i, outcome);
        } catch (err) {
          const silent = err instanceof NoSpeech;
          let reason = err instanceof Error ? err.message : String(err);
          if (err === deadline.reason) reason = `识别超时（${this.cfg.recognitionTimeoutMs / 1000} 秒）`;
          if (!silent) {
            item.error = reason;
            result.failed ||= waited;
          }
          if (signal.aborted) continue;
          result.outcomes.set(i, failure(att, reason, err));
          if (!silent) {
            this.logger[err instanceof NoText ? 'info' : 'warn'](
              `附件处理失败${arrivalTag(msg)} [${att.kind}]: ${reason}（session=${msg.sessionId}）`,
            );
          }
        }
        // 有识别方式的（item.cap）才是识别过，只写引用的不记
        if (item.cap) result.outcomes.get(i)!.recognition = { startedAt, endedAt: Date.now() };
      }
      return result;
    };
    const started: Unit = { ...unit, waits, turns: new Set(), done: work() };
    started.done.then(
      result => (started.result = result),
      () => {},
    );
    return started;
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
  private videoSlot({ vision, listener }: VideoPlan, context?: string, sessionId?: string): DescriptionSlot {
    return {
      by: [vision?.id, listener && listenerId(listener)].filter(Boolean).join('\n'),
      contextSession: context && (vision?.describer.usesContext || listener?.usesContext) ? sessionId : undefined,
      variant: listener ? VIDEO_ASR_VARIANT : VIDEO_VARIANT,
    };
  }

  /**
   * 语音与视频这一部分（文件交给 file-reader 等插件，本插件不处理）。直通的语音不转写，仍可按需转写。视频的帧交给后台识图模型（不看
   * 后台识图开关），音轨（frames+asr）交给听语音的模型：两样都没有的不处理
   */
  private othersUnit(arrived: Arrived, settings: VisionSettings, deadline: AbortSignal): Unit {
    const { msg, attachments } = arrived;
    const { sessionId } = msg;
    const hears = this.cfg.audio.mode === 'enabled';
    const plan = attachments.some(a => a.kind === 'video') ? this.videoPlan(settings) : undefined;
    return this.unit(
      arrived,
      deadline,
      {
        texts: { start: t('recognizing'), done: t('recognized') },
        recognize: async (att, item, run, context) => {
          if (att.kind === 'audio' && hears) {
            item.cap = 'audio';
            const input = { attachment: att, context, sessionId, signal: run.signal };
            const { text, reused } = await this.heard(input, run);
            const description = escapeMarkup(text);
            return { text: `[音频] ${description}`, description, reused };
          }
          if (att.kind !== 'video' || !plan) return undefined;
          item.cap = 'vision';
          const slot = this.videoSlot(plan, context, sessionId);
          const { text, reused } = await this.described('video', att.data, slot, run, data =>
            this.processVideo(data, run.signal, plan, { hint: context, sessionId }),
          );
          const description = escapeMarkup(text);
          return { text: description, description, reused };
        },
        // 留空的话渲染出来只是个裸占位，模型分不出「有附件但没识别出来」与「本来就没有」。没有文字的写明是哪一种，没取到的写明原因，
        // 她能照实说；识别模型的报错只进日志
        failure: (att, reason, err) => {
          if (err instanceof NoText) {
            const why = err instanceof NoSpeech ? reason : `识别失败（${reason}）`;
            return { text: `[${ATTACHMENT_REF_KINDS[att.kind]}] ${why}` };
          }
          return { text: unrecognizedText(att.kind, null, err instanceof SourceUnread ? reason : undefined) };
        },
      },
      att => att.kind !== 'image',
    );
  }

  /**
   * 识图这一部分：model 给了时用它识别这条消息的每张图，没给时只写引用（关了生成描述或后台识图、看图方式不识别、后台识图模型
   * 用不了）。正文里已有这个引用的（适配器落盘后按消息段写下了引用）不再写。识别失败的记原因与引用，写回时按角色写（见
   * outcomeText）。存不下的图照常识别、描述不带引用，不识别的按失败写
   */
  private imagesUnit(arrived: Arrived, model: VisionModel | undefined, deadline: AbortSignal): Unit {
    const { msg, unstored } = arrived;
    const { sessionId } = msg;
    const refOf = ({ data, ref }: MessageAttachment) => {
      const address = isWebUrl(data) || isStorageUri(data) ? data : ref;
      const written = address && parseAttachmentRefs(msg.content).some(r => r.ref === refAddress(address));
      return address && !written ? address : null;
    };
    return this.unit(
      arrived,
      deadline,
      {
        texts: { start: t('recognizingImage'), done: t('recognizedImage') },
        model: model?.id,
        recognize: async (att, item, run, context) => {
          const lost = (await unstored).get(att);
          if (lost && !model) throw lost;
          const ref = refOf(att);
          if (!model) return { text: imagePointer(ref) };
          if (lost) {
            item.error = lost.message;
            this.logger.warn(`${lost.message}，描述不带引用（session=${sessionId}）`);
          }
          item.cap = 'vision';
          // 带了本会话对话上下文的描述属于「此群此刻的解读」，只在本会话内复用，否则会把 A 群语境搬进 B 群
          const slot = { by: model.id, contextSession: context && sessionId };
          const { text, reused } = await this.described('image', att.data, slot, run, async source => {
            item.processor = model.describer.name;
            const began = Date.now();
            this.logger.debug(`识图开始${run.where}`);
            let outcome = '失败';
            try {
              const image = await readSourceBytes(source, '图片', run.signal);
              // 当图片发来的视频：连声音一起认
              const recognized = isVideo(image)
                ? await this.processVideo(
                    image,
                    run.signal,
                    { vision: model, listener: this.trackListener },
                    { hint: context, sessionId },
                  )
                : {
                    text: await this.describeBytes(model, image, 'auto', { context, sessionId }, run.signal),
                    cacheable: true,
                  };
              if (!recognized.text) throw new Error('识别模型没有返回内容');
              outcome = '成功';
              return recognized;
            } finally {
              this.logger.debug(`识图结束${run.where} | 耗时=${Date.now() - began}ms | ${outcome}`);
            }
          });
          // 缓存只存裸描述，各消费点按自己的形态包装
          const description = escapeMarkup(text);
          return { text: imageDescription(description, ref), description, reused };
        },
        failure: (att, reason) => ({ failure: reason, ref: refOf(att) }),
      },
      att => att.kind === 'image',
    );
  }

  /**
   * 处理完的结果写回交来的消息对象：只补不换，都按写回这一刻的对象读。识别期间 file-reader 可能已把文件附件的 data 换成存成的附件
   * 地址、写好文件描述（输入阶段中间件的先后取决于登记方的位次，file-reader 在前；一到就开始的识别，输入阶段不一定等它），整表覆盖
   * 会把地址改回原始数据、把文件描述冲掉。期间附件也可能换了顺序、多了、少了：按种类与 data 对上这次处理的（相同的按先后一一对
   * 上），对不上的不写；data 是附件内容的来源，本插件只读不改。attachments 逐项只补存成的地址（ref）、识别的起止（recognition）与识别
   * 文字（description，连同它是不是用了存下的 descriptionReused），描述位只填本插件写了的位（文件、直通音频等保留已有值）。图有前台
   * 识图的结果时用它的，还没有时用后台的
   */
  private writeBack({ attachments, others, images, front }: Recognition, target: IncomingMessage): void {
    if (this.caps.lifecycle.use.signal.aborted) return;
    const current = target.attachments ?? [];
    const slots = current.map((_, at) => target._attachmentDescriptions?.[at]);
    const unclaimed = [...attachments.entries()];
    target.attachments = current.map((att, at) => {
      const match = unclaimed.findIndex(([, own]) => own.kind === att.kind && own.data === att.data);
      if (match < 0) return att;
      const [[i, { ref }]] = unclaimed.splice(match, 1);
      const outcome = (att.kind === 'image' ? (front?.result ?? images.result) : others.result)?.outcomes.get(i);
      if (outcome) slots[at] = outcomeText(outcome, front?.result ? 'foreground' : 'background') ?? slots[at];
      return {
        ...att,
        ...(ref && { ref }),
        ...(outcome?.recognition && { recognition: outcome.recognition }),
        ...(outcome &&
          'description' in outcome && { description: outcome.description, descriptionReused: outcome.reused }),
      };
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
   * 视频：抽帧交给 vision，抽音轨交给 listener，拼成综合描述。有一半出错（没抽出来、模型报错、没返回内容）时照旧交出另一半，不进
   * 描述缓存，下次照样识别；没有音轨、没有人声不算出错。两半都没有文字时抛出。signal 交给下载、ffprobe、ffmpeg 与识别：中止时抛中止原因
   */
  private async processVideo(
    source: string | Uint8Array,
    signal: AbortSignal,
    { vision, listener }: VideoPlan,
    { hint: context, sessionId }: DescribeVideoOptions,
  ): Promise<Recognized> {
    if (source.length === 0) throw new NoText('来源没有给出视频文件地址');
    const local = await materializeAttachment(source, '视频', signal);
    let frames: string[] = [];
    let track: string | null = null;
    try {
      if (vision) frames = await this.framesFromLocal(local.path, this.cfg.video.maxFrames, signal);
      if (listener) track = await extractAudioTrack(local.path, signal);
    } finally {
      await local.cleanup();
    }
    signal.throwIfAborted();
    const parts: string[] = [];
    let error: unknown;
    const half = async (prefix: string, recognize: () => Promise<string>) => {
      try {
        parts.push(prefix + (await recognize()));
      } catch (err) {
        signal.throwIfAborted();
        if (err instanceof NoSpeech) this.logger.info(`视频的声音没有文字：${err.message}`);
        else error ??= err;
      }
    };
    if (vision) {
      await half(this.cfg.video.framePrefix, async () => {
        if (frames.length === 0) throw new NoText('没抽出画面，可能缺少 ffmpeg/ffprobe，或视频解码失败');
        const text = await vision.describer.describe({
          images: frames,
          hint: this.cfg.video.framesHint ?? '以下为同一视频的关键帧，按时间顺序排列。',
          context,
          sessionId,
          signal,
        });
        if (!text) throw new Error('识别模型没有返回内容');
        return text;
      });
    }
    if (listener) {
      await half(this.cfg.video.audioTrackPrefix, async () => {
        if (!track) throw new NoSpeech('没抽出音轨，可能没有音轨');
        const attachment = { kind: 'audio' as const, data: track, mimeType: 'audio/mpeg' };
        return this.listen(listener, { attachment, context, sessionId, signal });
      });
    }
    if (parts.length === 0) {
      throw error ?? new NoSpeech('画面没有识别，声音里没有转写出文字，可能没有音轨、没有人声，或缺少 ffmpeg');
    }
    if (error) {
      this.logger[error instanceof NoText ? 'info' : 'warn'](
        `视频有一半没识别出来：${error instanceof Error ? error.message : error}`,
      );
    }
    return { text: parts.join('\n'), cacheable: !error };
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
    const hash = this.caps.descriptions.hashOf(image);
    if (!hash) return null;
    for (const ref of [settings.backgroundVisionModel, settings.visionModel]) {
      for (const contextSession of contexts) {
        const hit = ref && this.caps.descriptions.lookup({ by: entryIdOf(ref), contextSession }, hash);
        if (!hit) continue;
        this.logger.debug(`${RECOGNITION.image}命中缓存${logWhere(sessionId)}`);
        return hit;
      }
    }
    return null;
  }

  rememberDescriptionAlias(source: string, landedRef: string): void {
    this.caps.descriptions.landed(source, landedRef);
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
    const run = { signal, where: logWhere(opts.sessionId) };
    const { text } = await this.described('image', imageUrl, slot, run, async source => ({
      text: await this.describeBytes(model, await readSourceBytes(source, '图片', signal), detailLevel, opts, signal),
      cacheable: true,
    }));
    return text;
  }

  /**
   * 按详略档描述读到的一张图：动图（多帧的 GIF、APNG、动态 WebP 与视频容器，按读到的字节判）抽帧，抽不出帧的、动图看了帧没返回内容的
   * 按整图。配置的提示词视为强意图，直接用；它整份替换内置的，hint 是另加的要求，两样分开
   */
  private async describeBytes(
    model: VisionModel,
    bytes: Uint8Array,
    detailLevel: NonNullable<DescribeImageOptions['detailLevel']>,
    { hint, context, sessionId }: Pick<DescribeImageOptions, 'hint' | 'sessionId'> & { context?: string },
    signal: AbortSignal,
  ): Promise<string> {
    const describe = (images: string[], basePrompt: string) =>
      model.describer.describe({ images, basePrompt, hint, context, sessionId, signal });
    const frames = needsFrames(bytes) ? await this.framesOf(bytes, this.cfg.animatedImage.maxFrames, signal) : [];
    if (frames.length > 0) {
      const text = await describe(frames, this.cfg.video.animatedPrompt || DEFAULT_VISION_BATCH_PROMPT);
      if (text || isVideo(bytes)) return text;
    }
    const { prompt } = this.cfg.vision;
    const still = {
      auto: prompt || DEFAULT_VISION_AUTO_PROMPT,
      casual: prompt || DEFAULT_VISION_PROMPT,
      detailed: DEFAULT_VISION_DETAILED_PROMPT,
      professional: DEFAULT_VISION_PROFESSIONAL_PROMPT,
    };
    return describe([staticImageSource(bytes)], still[detailLevel]);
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
    try {
      const run = { signal, where: logWhere(opts.sessionId) };
      const { text } = await this.described('video', videoUrl, slot, run, data =>
        this.processVideo(data, signal, plan, opts),
      );
      return text;
    } catch (err) {
      // 调用方中止、停用、停机时中止不是描述失败：不告警
      if (!signal.aborted) {
        this.logger.warn(`describeVideo 失败: ${err instanceof Error ? err.message : err}`);
      }
      return '';
    }
  }
}
