// ============================================================
// service.ts — MediaService 实现
// ============================================================

import type { ASRService } from '@aalis/api-asr';
import type { Events } from '@aalis/api-events';
import { entryIdOf, type LLMModel, type ModelRef } from '@aalis/api-llm';
import type {
  DescribeImageOptions,
  DescribeVideoOptions,
  MediaCapability,
  MediaProcessor,
  MediaProcessReport,
  MediaService,
  ProcessMessageOptions,
  SessionAttachmentsService,
  TranscribeInput,
  TranscribeOptions,
  TurnImages,
} from '@aalis/api-media';
import type { MemoryService } from '@aalis/api-memory';
import { isStorageUri, isWebUrl } from '@aalis/api-storage';
import type { LifecycleCap, Logger, ServiceSelection } from '@aalis/core';
import { asText, type TextRef, toSource } from '@aalis/schema-i18n';
import type { IncomingMessage, MessageAttachment, SessionStepMessage } from '@aalis/schema-message';
import {
  ATTACHMENT_REF_KINDS,
  AttachmentRefKind,
  arrivalTag,
  formatAttachmentRef,
  parseAttachmentRefs,
} from '@aalis/schema-message';
import {
  completeImageSize,
  detectMediaFormat,
  FILE_HEAD_BYTES,
  type MediaFormatName,
} from '@aalis/util-file-signature';

import {
  lookupCachedDescription,
  rememberDescription,
  rememberDescriptionAlias,
  VIDEO_FAILURE_TEXTS,
  VIDEO_VARIANT,
} from './cache.js';
import { buildIncomingImageContext, type ContextCaps } from './context.js';
import {
  extractAudioTrack,
  extractFrames,
  getFrameCount,
  materializeAttachment,
  materializeBytes,
  needsFrames,
  readSourceBytes,
  selectFrameIndices,
  staticImageSource,
} from './ffmpeg.js';
import {
  DEFAULT_VISION_AUTO_PROMPT,
  DEFAULT_VISION_BATCH_PROMPT,
  DEFAULT_VISION_DETAILED_PROMPT,
  DEFAULT_VISION_PROFESSIONAL_PROMPT,
  DEFAULT_VISION_PROMPT,
  imageToBase64DataUrl,
  scanLLMProcessors,
} from './llm-adapter.js';
import { normalizeAttachments } from './normalize.js';
import { DEFAULT_MAX_BYTES } from './safe-fetch.js';
import { t } from './texts.js';

/** 这条消息带图 */
const hasImage = (msg: IncomingMessage): boolean => msg.attachments?.some(a => a.kind === 'image') === true;

/** 附件取不到或识别失败（含识别返回空串）时写进描述位的实话 */
const UNRECOGNIZED = '获取或识别失败，内容未知';

/** 能描述图片的识图处理器 */
type ImageDescriber = MediaProcessor & Required<Pick<MediaProcessor, 'describe'>>;

/** processVideo 的结果：识别出的文字，或写进描述位的失败说明（失败不进描述缓存，下次照样重试） */
type VideoResult = { text: string } | { failure: string };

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

/** 这一轮的图怎么看：images 是原图交给主模型，describe 是交识图模型写的描述，reason 是看不了的原因 */
type VisionRoute = 'images' | 'describe' | { reason: TextRef };

/**
 * 一个附件写进描述位的结果：text 是写进去的话（没有的不写），description 是识图识别出的描述本身（写回附件的 description）；识图
 * 失败的记原因与引用，前台与后台写回时写法不同
 */
type Outcome = { text: string | undefined; description?: string } | { failure: string; ref: string | null };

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
  land: (i: number) => Promise<string | null>;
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
  /** 各部分共用的，在第一次等待之后取：附件不合法（如 data 不是字符串）时拒绝，各部分随之拒绝 */
  shared: Promise<Shared>;
  others: Unit;
  images: Unit;
  /** 后台的两部分处理完、发过 media:processed */
  background: Promise<Settled>;
  /** 前台识图与它连同语音视频的落定 */
  front?: { unit: Unit; settled: Promise<Settled> };
  /** 调过 processMessage 的各个对象各自拿到的：先把结果写回这个对象，再交出报告；后台、前台各一份 */
  copies: Record<Role, WeakMap<IncomingMessage, Promise<MediaProcessReport>>>;
}

/** 记着处理的消息对象：键是服务实例各自的符号（见 MediaServiceImpl 的 recognitionKey） */
type Recognizing = IncomingMessage & Record<symbol, Recognition | undefined>;

/** 直通给主模型的静图只交这几种格式：别的图片格式（BMP、AVIF、HEIC、SVG 等）服务商多半不收，一张就让整轮请求被拒 */
const MODEL_IMAGE_FORMATS: ReadonlySet<MediaFormatName> = new Set(['PNG', 'JPEG', 'WebP', 'GIF']);
/** 直通给主模型的静图每边至多这么多像素：更大的服务商多半拒收，一张就让整轮请求被拒 */
const MODEL_IMAGE_MAX_SIDE = 8000;

/**
 * 直通给主模型的一张静图（data URL）不能交的原因，能交为 undefined。格式按 base64 开头解出的文件头判，不看 data URL
 * 写着的类型：物化那条路的类型是按扩展名猜的。体积按 base64 的长度算出解码后的字节数，超过上限的不解码；上限与下载的同一个。
 * 没超的整段解码，按格式看是否完整、任一边是否超过 MODEL_IMAGE_MAX_SIDE（completeImageSize）：截断的图与边太长的图过得了格式与
 * 体积，服务商照样拒收
 */
function modelImageRejection(dataUrl: string): string | undefined {
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const format = detectMediaFormat(Buffer.from(base64.slice(0, Math.ceil(FILE_HEAD_BYTES / 3) * 4), 'base64'));
  if (!format || !MODEL_IMAGE_FORMATS.has(format.format)) {
    return `${format ? `格式是 ${format.format}` : '认不出格式'}，主模型只收 PNG、JPEG、WebP 与 GIF`;
  }
  const size = Buffer.byteLength(base64, 'base64');
  if (size > DEFAULT_MAX_BYTES) return `有 ${size} 字节，超过每张 ${DEFAULT_MAX_BYTES} 字节的上限`;
  const image = completeImageSize(Buffer.from(base64, 'base64'));
  if (!image) return `${format.format} 文件不完整（可能下载或保存时被截断）或读不出宽高`;
  if (Math.max(image.width, image.height) > MODEL_IMAGE_MAX_SIDE) {
    return `宽高 ${image.width}×${image.height}，超过每边 ${MODEL_IMAGE_MAX_SIDE} 像素的上限`;
  }
  return undefined;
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

/** 识别失败写进描述位的实话：已落盘的带上引用，按需看还找得到它；reason 给了时写明原因（前台识图的） */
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
   * 一条消息的识别上限（毫秒）：processMessage 那一次从开始处理算，语音、视频与后台识图共用，前台识图从它开始时另算；图、语音、
   * 视频要等模型的都接它，到时还在识别的停下、还没轮到的不再开始，都按识别失败处理
   */
  recognitionTimeoutMs: number;
  vision: {
    /**
     * 生成描述（接触到图片立即识别）：关掉时不做任何自动识图，图只存引用 `[图片 | ref:…]`；主模型能看图时照样交原图，看图方式
     * 要识图模型的那一轮看到的是引用，要看用看图工具。
     */
    recognizeOnArrival: boolean;
    /** 后台识图：关掉时只识别要她回的那一轮要识图模型描述的图，别的图只存引用 */
    background: boolean;
    /** 输出上限，不填用模型自己的（会思考的模型把思考也算在里面） */
    maxTokens?: number;
    think: boolean;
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
    /** 开启时按模型的默认思考档（识别质量 ↑，但 token 成本 ×5-8），关闭时用模型的后台调用档位。默认 true */
    think: boolean;
    /** 自定义 prompt。留空使用 LLM adapter 内置的全能描述 prompt */
    prompt?: string;
  };
  video: {
    mode: 'frames+asr' | 'frames-only' | 'disabled';
    maxFrames: number;
    /** 抽帧后给 vision 模型的 hint，留空为内置默认 */
    framesHint?: string;
    /** describeImage 遇到动图时的整段描述 prompt（替换内置多图批量模板），留空使用内置多图批量模板 */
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
  /** 上一次扫描得到的 LLM-as-processor 列表（懒计算）。 */
  private llmCache: { processors: MediaProcessor[]; signature: string } | null = null;

  private readonly logger: Logger;
  /**
   * 一条消息的处理记在消息对象上，键是这个实例的符号：展开拷贝（`{ ...msg }`）带着它，结构化克隆与 JSON 拷贝不带。同一条消息的
   * 原对象与它的展开拷贝据此在同一个实例里共用一次处理（见 processMessage）。每个实例一个键：改配置、重载换了实例时，旧实例
   * 停用中止了的在途识别不算这条消息的结果，新实例照常识别
   */
  private readonly recognitionKey = Symbol('aalis.media.recognition');
  /**
   * 前台识图落定过（写回了或出错）的消息对象：这一轮要识图模型描述的图据此判还要不要等（turnImages 的 wait），后台的写回不再
   * 盖它的图位
   */
  private readonly frontSettled = new WeakSet<IncomingMessage>();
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

  /** 识别上下文的能力切片（memory 可能缺席，失败一律降级为无上下文） */
  private get contextCaps(): ContextCaps {
    return { memory: this.caps.memory, logger: this.logger };
  }

  listProcessors(cap?: MediaCapability): MediaProcessor[] {
    const all = [...this.refreshLLMProcessors(), ...this.asrProcessors()];
    return cap ? all.filter(p => p.capabilities.includes(cap)) : all;
  }

  /**
   * 把核心 `asr` 服务的每个 provider（whisper-cpp / 云 ASR…）包成 cap='audio' 的 MediaProcessor，
   * 与「audio 能力的 LLM」同池，供 pickProcessor('audio', prefer) 统一仲裁。transcribe 直接转调 asr 服务，交它收到的中止信号；
   * 没给的交本插件这次激活的，停用、停机时随之停下。
   */
  private asrProcessors(): MediaProcessor[] {
    return this.caps.asr.list().map(e => {
      const asr = e.use;
      const name = `asr:${e.id}`;
      return {
        name,
        capabilities: ['audio'],
        displayName: t('asrLabel', { label: asText(e.label) ?? e.id }),
        priority: e.priority,
        // asr-api 的 meta.processor 可选、media-api 必填 → 显式映射并盖上桥接器名。
        transcribe: async input => {
          const r = await asr.transcribe({ ...input, signal: input.signal ?? this.caps.lifecycle.use.signal });
          return {
            text: r.text,
            segments: r.segments,
            language: r.language,
            meta: { processor: name, model: r.meta?.model },
          };
        },
      };
    });
  }

  /** 按 prefer（processor.name）选一个处理器，没给或不在时按 priority 取最高的；音频用（识图只用配置里选的模型，见 visionModel） */
  pickProcessor(cap: MediaCapability, prefer?: string): MediaProcessor | null {
    const candidates = this.listProcessors(cap);
    const named = prefer ? candidates.find(p => p.name === prefer) : undefined;
    return named ?? [...candidates].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))[0] ?? null;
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
    const describer = this.refreshLLMProcessors().find(p => p.name === `llm:${id}#vision`);
    if (describer?.describe) return { id, describer: describer as ImageDescriber };
    const present = this.caps.llm.list().some(e => e.id === id);
    return { reason: t(present ? 'visionModelBlind' : 'visionModelAbsent', { field, model: id }) };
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
    if (route === 'images') return {};
    let reason: TextRef;
    if (route === 'describe') {
      // 关了生成描述：不识别，她看到的是引用
      if (!this.cfg.vision.recognizeOnArrival) return {};
      const model = this.visionModel('foreground', settings);
      if (!('reason' in model)) return { wait: !this.frontSettled.has(msg) };
      reason = model.reason;
    } else reason = route.reason;
    return { note: toSource(t('unviewableNote', { count, reason })) };
  }

  /**
   * 转写一条音频，转不出时为 undefined 并告警。处理器（内置 LLM 处理器、asr 桥接）的转写接调用方的信号与本插件这次激活的
   * （见 callSignal）：调用方中止、停用、停机时抛中止原因，不当成转不出，调用方据此按中止收尾
   */
  async transcribe(
    attachment: MessageAttachment,
    opts: TranscribeOptions & Pick<TranscribeInput, 'context' | 'sessionId'> = {},
  ): Promise<string | undefined> {
    if (this.cfg.audio.mode === 'disabled') return undefined;
    // 音频后端=统一池（whisper/ASR 与 audio LLM），由 audio.prefer > 优先级选一个 processor
    const proc = this.pickProcessor('audio', this.cfg.audio.prefer);
    if (!proc?.transcribe) {
      this.logger.debug('无音频处理器可用（asr / audio LLM 均未注册）');
      return undefined;
    }
    const signal = this.callSignal(opts.signal);
    try {
      const r = await proc.transcribe({
        attachment,
        language: opts.language ?? this.cfg.audio.language,
        context: opts.context,
        sessionId: opts.sessionId,
        signal,
      });
      return r.text;
    } catch (err) {
      signal.throwIfAborted();
      this.logger.warn(`音频识别失败: ${err instanceof Error ? err.message : err}`);
      return undefined;
    }
  }

  /**
   * 对入站附件图片进行落盘，返回写进附件引用的存储地址。
   *
   * - `data:` URI（内联交来的 base64，入口没先存下的）→ 解码后存成这个会话的附件（来历记这条消息的平台与发来的人），
   *   并登记「来源 → 落盘地址」描述缓存别名（见 cache.rememberDescriptionAlias）。
   * - `http(s)://` URL → 直接返回原 URL（analyze_image 可直接处理）。
   * - 已是存储地址（如适配器已落盘）→ 原样返回。
   * - 其它无法处理的格式 → 返回 null（描述仍写入，不含 ref）。
   * - 落盘失败（磁盘满、没有写权限、会话附件服务不在）→ 抛出，消息以「图片落盘失败」开头：无法识别时调用方整条按失败写，
   *   还能识别时照常识别、描述不带引用。
   */
  private async cacheImageRef(att: MessageAttachment, msg: IncomingMessage): Promise<string | null> {
    const data = att.data;
    if (typeof data !== 'string' || !data) return null;
    if (isWebUrl(data) || isStorageUri(data)) return data;
    // base64 data URI（入口没先存下、内联交来的图片）
    const m = data.match(/^data:[^;]+;base64,(.*)$/);
    if (!m) return null;
    const file = { kind: 'image' as const, bytes: Buffer.from(m[1], 'base64'), name: att.name };
    let ref: string;
    try {
      ref = await this.caps.attachments.use.write(msg.sessionId, file, { from: msg.platform, sender: msg.userId });
    } catch (err) {
      throw new Error(`图片落盘失败：${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    // 落盘时登记一次别名：原始来源串（这条整段 base64 data URI）此后经别名落到
    // ref 的内容哈希键上——同一张图从别的来源再进来只识别一次，描述也进得了快照。
    rememberDescriptionAlias(data, ref);
    return ref;
  }

  /**
   * 同一条消息在一个实例里只处理一次：记号挂在第一次交来的消息对象上，展开拷贝带着它，一到就记下时开始的处理，判定、输入阶段的
   * 中间件与归档拿原对象或它的展开拷贝再调时拿到同一次处理（进行中则等它），不重复识别，结果写回各自交来的那个对象。成败都不重来；
   * 换了实例的照常识别（见 recognitionKey）。后台的两部分处理完发一次 media:processed；处理出错（被拒）时在这里记一条告警，各调用方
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
      settled = (front?.settled ?? recognition.background).then(({ shared, others, images, report }) => {
        this.writeBack(shared, msg, others, { result: images, role });
        return report;
      });
      if (front) settled = settled.finally(() => this.frontSettled.add(msg));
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

  /** 这条消息的那一次处理：没开始的从这里开始，记号挂在它上面 */
  private recognitionOf(msg: IncomingMessage): Recognition {
    const marked = msg as Recognizing;
    const existing = marked[this.recognitionKey];
    if (existing) return existing;
    const shared = Promise.resolve().then(() => this.shared(msg));
    const settings = this.caps.visionSettings(msg.sessionId, msg.platform);
    // 这条消息的识别上限，从开始处理算，语音、视频与后台识图共用：要等模型的附件（读取、抽帧、识别与转写）都接它，到时还在识别的
    // 停下、还没轮到的不再开始，都按识别失败处理
    const deadline = AbortSignal.timeout(this.cfg.recognitionTimeoutMs);
    const others = this.othersUnit(shared, msg.sessionId, settings, deadline);
    const model = hasImage(msg) ? this.backgroundModel(settings) : undefined;
    const images = this.imagesUnit(shared, msg.sessionId, model, deadline);
    const background = this.settle(shared, others, images).then(async settled => {
      if (settled.shared.attachments.length > 0) {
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

  /** 同一条消息的各部分共用的：附件（补齐 mimeType）、识别上下文（在任何模型调用之前构造一次）与落盘 */
  private shared(msg: IncomingMessage): Shared {
    const attachments = normalizeAttachments(msg);
    const context =
      attachments.length > 0 && this.cfg.contextHistory.enabled
        ? safeBuildContext(this.contextCaps, msg, this.cfg.contextHistory.maxMessages)
        : Promise.resolve(undefined);
    // 落盘后的引用写进描述位；正文里已有这个引用的（适配器落盘后按消息段写下了引用）不再重复写
    const contentRefs = new Set(parseAttachmentRefs(msg.content).map(r => r.ref));
    const landed: Array<string | undefined> = new Array(attachments.length).fill(undefined);
    const landing = new Map<number, Promise<string | null>>();
    const land = (i: number): Promise<string | null> => {
      let pending = landing.get(i);
      if (!pending) {
        pending = this.cacheImageRef(attachments[i], msg).then(ref => {
          if (ref && ref !== attachments[i].data) landed[i] = ref;
          return ref && !contentRefs.has(ref) ? ref : null;
        });
        landing.set(i, pending);
      }
      return pending;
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
      items: shared.attachments.map((a, i) => others.items.get(i) ?? images.items.get(i) ?? { kind: a.kind }),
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
      const { msg, attachments, context } = await sharing;
      const signal = this.caps.lifecycle.use.signal;
      const within = AbortSignal.any([signal, deadline]);
      const result: UnitResult = { outcomes: new Map(), items: new Map(), success: 0 };
      const ctxText = await context;
      const frames = attachments.some(a => a.kind === 'video') ? this.visionModel('background', settings) : undefined;
      const vision = frames && !('reason' in frames) ? frames.describer : undefined;
      const hears =
        this.cfg.audio.mode === 'enabled' && !!this.pickProcessor('audio', this.cfg.audio.prefer)?.transcribe;
      const watches =
        this.cfg.video.mode !== 'disabled' && (!!vision || (this.cfg.video.mode === 'frames+asr' && hears));
      let unrecognized = false;
      for (let i = 0; i < attachments.length; i++) {
        const att = attachments[i];
        if (att.kind === 'image') continue;
        const item: MediaProcessReport['items'][number] = { kind: att.kind };
        result.items.set(i, item);
        /** 这个附件要等识别模型：它没识别出来（模型出错、没返回内容、停用时还没处理）才算这一步出错 */
        const waits = att.kind === 'audio' ? hears : att.kind === 'video' && watches;
        /** 这个附件的处理接的信号：要等模型的受这条消息的识别上限管，不要模型的照旧只随停用停下 */
        const limit = waits ? within : signal;
        /** 要等模型的到了识别上限就不再等（处理器不理会中止信号时也不等） */
        const bounded = <T>(work: Promise<T>): Promise<T> => (waits ? settleBy(work, deadline) : work);
        try {
          // 已停用：后面的附件不再发起新的处理
          signal.throwIfAborted();
          // 到了这条消息的识别上限：要等模型的不再开始
          if (waits) deadline.throwIfAborted();
          if (att.kind === 'audio') {
            // 统一音频识别：LLM-as-audio 返回转写或描述，Whisper 仅返回转写。空串补上占位让主 LLM 知情有附件但未能识别，避免幻觉。
            // passthrough：不转写，attachment 原样保留，由主模型直接理解（需主模型有 audio 能力）
            if (this.cfg.audio.mode === 'enabled') {
              if (waits) working();
              const text = await bounded(
                this.transcribe(att, { context: ctxText, sessionId: msg.sessionId, signal: limit }),
              );
              item.cap = 'audio';
              if (text) result.success++;
              else if (waits) unrecognized = true;
              // 空响应不等于“非语音”：为什么空看 llm-adapter 的 warn 日志里的结束原因与输出用量。
              item.description = text ? `[音频] ${text}` : '[音频] 识别失败（模型未返回内容，详见日志）';
              result.outcomes.set(i, { text: item.description });
            }
          } else if (att.kind === 'video' && this.cfg.video.mode !== 'disabled') {
            if (waits) working();
            const video = await bounded(this.processVideo(att, limit, vision, ctxText, 'video', msg.sessionId));
            item.description = 'text' in video ? video.text : video.failure;
            if ('text' in video) result.success++;
            else if (waits) unrecognized = true;
            result.outcomes.set(i, { text: item.description });
            item.cap = 'vision';
          }
        } catch (err) {
          if (waits) unrecognized = true;
          item.error =
            waits && deadline.aborted
              ? `识别超时（${this.cfg.recognitionTimeoutMs / 1000} 秒）`
              : err instanceof Error
                ? err.message
                : String(err);
          // 停用、停机时中止不是识别失败：不告警，描述位不写「未能识别」
          if (!signal.aborted) {
            this.logger.warn(`附件处理失败${arrivalTag(msg)} [${att.kind}]: ${item.error}（session=${msg.sessionId}）`);
            // 把失败如实写进描述位：留空的话渲染出来只是个裸占位，LLM 无从区分「这里有个附件但没识别出来」和「这条消息本来就没有」
            result.outcomes.set(i, { text: unrecognizedText(att.kind, null) });
          }
        }
      }
      return { result, unrecognized };
    });
  }

  /**
   * 识图这一部分：model 给了时用它识别这条消息的每张图（描述现成的直接用），没给时只落盘写引用（不识别：关了生成描述或后台识图、
   * 看图方式不识别、后台识图模型用不了；适配器已把引用写进正文的不再写，内联交来的落一份并写引用，否则档案里图片零痕迹、按需看
   * 无从下手）。识别失败的记原因与引用（写回时按角色写，见 outcomeText），告警一条；停用时中止的只留引用
   */
  private imagesUnit(
    sharing: Promise<Shared>,
    sessionId: string,
    model: VisionModel | undefined,
    deadline: AbortSignal,
  ): Unit {
    const texts = { start: t('recognizingImage'), done: t('recognizedImage') };
    return this.unit(sessionId, texts, model?.id, async working => {
      const { msg, attachments, context, land } = await sharing;
      const signal = this.caps.lifecycle.use.signal;
      const within = AbortSignal.any([signal, deadline]);
      const result: UnitResult = { outcomes: new Map(), items: new Map(), success: 0 };
      const ctxText = await context;
      // 带了本会话对话上下文的描述属于「此群此刻的解读」，只在本会话内复用（键只取本会话附件目录下的落盘地址，见 cache 的
      // cacheKey），否则会把 A 群语境搬进 B 群
      const contextSession = ctxText ? msg.sessionId : undefined;
      let unrecognized = false;
      /** 一张图识别结束的一行：到达序号、会话、耗时与成败，不记正文与昵称 */
      const recognitionEnded = (began: number, outcome: '成功' | '失败') =>
        this.logger.debug(
          `识图结束${arrivalTag(msg)} | session=${msg.sessionId} | 耗时=${Date.now() - began}ms | ${outcome}`,
        );
      for (let i = 0; i < attachments.length; i++) {
        const att = attachments[i];
        if (att.kind !== 'image') continue;
        const item: MediaProcessReport['items'][number] = { kind: 'image' };
        result.items.set(i, item);
        /** 这张图落盘后的引用；识别失败时照留 */
        let imageRef: string | null = null;
        /** 这张图开始识别的时刻：结束时记一行耗时与成败 */
        let began: number | undefined;
        /** 这张图要等识别模型：它没识别出来（模型出错、没返回内容、停用时还没处理）才算这一步出错 */
        const waits = !!model && !lookupCachedDescription(model.id, att.data, contextSession);
        /** 落盘失败但还能识别：记进条目并告警，描述照写、只是不带引用 */
        const unstored = (err: unknown): null => {
          item.error = err instanceof Error ? err.message : String(err);
          this.logger.warn(`${item.error}，描述不带引用（session=${msg.sessionId}）`);
          return null;
        };
        try {
          signal.throwIfAborted();
          if (waits) deadline.throwIfAborted();
          if (!model) {
            item.description = imagePointer(await land(i));
            result.outcomes.set(i, { text: item.description });
            continue;
          }
          item.cap = 'vision';
          // 缓存里是裸描述（hint/上下文为空时），按新鲜识别的形态重新包装
          let raw = lookupCachedDescription(model.id, att.data, contextSession);
          if (raw) {
            item.description = imageDescription(raw, await land(i).catch(unstored));
          } else {
            working();
            // 先落盘：识别失败或返回空串时引用照留，原图不丢
            imageRef = await land(i).catch(unstored);
            began = Date.now();
            item.processor = model.describer.name;
            // 开始一行与结束那一行配对（动图抽帧与静图同一行）：到达序号与会话，不记正文与昵称
            this.logger.debug(`识图开始${arrivalTag(msg)} | session=${msg.sessionId}`);
            raw = await this.recognizeImage(model.describer, att, ctxText, msg.sessionId, within, deadline);
            item.description = imageDescription(raw, imageRef);
            recognitionEnded(began, '成功');
            // 缓存只存裸描述：无上下文时键空间与 describeImage（转发/工具路径）共用同一内容哈希；带上下文时只记在本会话的落盘地址上
            // （见 rememberDescription）。存格式化文本会让另一侧拿到嵌套包装，存裸描述则各消费点按自己的形态包装
            rememberDescription(model.id, att.data, raw, contextSession);
          }
          result.outcomes.set(i, { text: item.description, description: raw });
          result.success++;
        } catch (err) {
          if (began !== undefined) recognitionEnded(began, '失败');
          if (waits) unrecognized = true;
          const reason =
            waits && deadline.aborted
              ? `识别超时（${this.cfg.recognitionTimeoutMs / 1000} 秒）`
              : err instanceof Error
                ? err.message
                : String(err);
          item.error = reason;
          if (signal.aborted) {
            // 停用、停机时中止不是识别失败：不告警，描述位不写「未能识别」；已落盘的图只留引用，按需看还找得到它
            result.outcomes.set(i, { text: imagePointer(imageRef) });
          } else {
            this.logger.warn(`附件处理失败${arrivalTag(msg)} [image]: ${reason}（session=${msg.sessionId}）`);
            result.outcomes.set(i, { failure: reason, ref: imageRef });
          }
        }
      }
      return { result, unrecognized };
    });
  }

  /**
   * 用 describer 识别一张图，交回裸描述。动图（多帧的 GIF、APNG、动态 WebP 与视频容器）走视频帧流程获得综合描述，按读到的字节
   * 判；抽不出帧的退回整图识别，与直通同一条规则。没返回内容时抛出；到了识别上限不再等
   */
  private async recognizeImage(
    describer: ImageDescriber,
    att: MessageAttachment,
    ctxText: string | undefined,
    sessionId: string,
    within: AbortSignal,
    deadline: AbortSignal,
  ): Promise<string> {
    const bytes = await readSourceBytes(att.data, within);
    const frames =
      bytes && needsFrames(bytes)
        ? await settleBy(this.processVideo(att, within, describer, ctxText, 'animated', sessionId, bytes), deadline)
        : undefined;
    if (frames && 'text' in frames) return frames.text;
    // 自动归档路径：单次自路由推理（模型看图自判类型、按类型给相应详略），不再前置一次分类推理。显式覆盖的 cfg.vision.prompt
    // 视为用户强意图，直接尊重。basePrompt（完整 prompt 覆盖）vs hint（额外追加约束）语义分离，避免两段 prompt 同时存在产生指令冲突
    const basePrompt = this.cfg.vision.prompt || DEFAULT_VISION_AUTO_PROMPT;
    this.logger.info(`[vision.describe] source=auto promptChars=${basePrompt.length} (session=${sessionId})`);
    const r = await settleBy(
      describer.describe({
        attachments: [{ ...att, data: staticImageSource(att.data, bytes) }],
        mode: 'single',
        maxTokens: this.cfg.vision.maxTokens,
        basePrompt,
        context: ctxText,
        sessionId,
        signal: within,
      }),
      deadline,
    );
    const raw = r.descriptions[0];
    if (!raw) throw new Error('识别模型没有返回内容');
    return raw;
  }

  /**
   * 写回交来的消息对象：只补不换，都按写回这一刻的对象读。识别期间 file-reader 可能已把文件附件的 data 换成存成的附件地址、写好
   * 文件描述（输入阶段中间件的先后取决于登记方的位次，file-reader 在前；一到就开始的识别，输入阶段不一定等它），整表覆盖会把地址
   * 改回原始数据、把文件描述冲掉。识别期间输入阶段的中间件还可能增、删或换了附件的顺序：写回这一刻的附件按 data 对上这次处理的
   * 附件（同一个 data 出现几次的按先后一一对上），对不上的（删掉的、新加的、换了 data 的）不写。data 是附件内容的来源，本插件只读
   * 不改（落盘的地址另写在 ref 上），描述缓存也按它认图。attachments 逐项只补 mimeType、落盘的地址（ref）与识图识别出的描述
   * （description），描述位只填本插件写了的位（文件、直通音频等保留已有值）。图位与图的描述：前台的写回照写，后台的写回不盖前台
   * 落定过的对象
   */
  private writeBack(
    { attachments, landed }: Shared,
    target: IncomingMessage,
    others: UnitResult,
    images?: { result: UnitResult; role: Role },
  ): void {
    const current = target.attachments ?? [];
    const unclaimed = new Map<string, number[]>();
    for (const [i, a] of attachments.entries()) unclaimed.set(a.data, [...(unclaimed.get(a.data) ?? []), i]);
    /** 写回这一刻的各个附件是这次处理的第几个；对不上的没有 */
    const origin = current.map(a => unclaimed.get(a.data)?.shift());
    const slots = current.map((_, j) => target._attachmentDescriptions?.[j]);
    const described = new Map<number, string>();
    const fill = (result: UnitResult, role: Role) => {
      origin.forEach((i, j) => {
        const outcome = i === undefined ? undefined : result.outcomes.get(i);
        if (!outcome) return;
        const text = outcomeText(outcome, role);
        if (text !== undefined) slots[j] = text;
        if ('description' in outcome && outcome.description) described.set(j, outcome.description);
      });
    };
    fill(others, 'background');
    if (images && (images.role === 'foreground' || !this.frontSettled.has(target))) fill(images.result, images.role);
    target.attachments = current.map((a, j) => {
      const i = origin[j];
      if (i === undefined) return a;
      return {
        ...a,
        ...(!a.mimeType && attachments[i].mimeType ? { mimeType: attachments[i].mimeType } : {}),
        ...(landed[i] ? { ref: landed[i] } : {}),
        ...(described.has(j) ? { description: described.get(j) } : {}),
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
      this.logger.debug(`[frames] ffprobe 未数出帧（探测失败或非视频容器）: ${path}`);
      return [];
    }
    const frames = await extractFrames(path, selectFrameIndices(totalFrames, maxFrames), signal);
    this.logger.debug(`[frames] total=${totalFrames} → 采样 ${frames.length}/${maxFrames}`);
    return frames;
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
    } catch (err) {
      // 中止不按抽帧失败处理：返回 [] 会让调用方退回整图识别，中止之后还发起一次识图
      signal.throwIfAborted();
      this.logger.warn(`[frames] 抽帧失败: ${(err as Error).message}`);
      return [];
    } finally {
      await local.cleanup();
    }
  }

  /**
   * 原图交给主模型之前的形态变换（agent:llm:before 中间件内核 / analyze_image 直通分支）：动图抽帧为多张静图，静图规范化后交出；
   * 交不出的那一张不交，交回原因与来源（failures），由调用方写给主模型并记日志。要不要抽帧按来源的字节判（见 needsFrames），
   * 网址先下载下来判，静图按读到的字节转成 data URL 交出。
   *
   * 必须过**形态规范化**：适配器给 attachment.data 的是落盘的存储地址（`attachments:/…`），而 provider 只认 data URI / http /
   * file:// / 绝对路径，原样交出会被当成 base64 送出去，触发 `illegal base64 data at input byte N`（实测 400、整轮回复失败）。已经是
   * data URI 的逐字节原样返回；网址没取到图片的字节、交不出合法形态的不交——网址不交给 provider 去取，交不出的留着等于让整轮
   * 请求被 provider 拒收。规范化出的静图只交完整的 PNG、JPEG、WebP 与 GIF，每张至多 20 MiB、每边至多 8000 像素（见
   * modelImageRejection）；动图只交抽出的帧（本插件按 PNG 产出，不过这道关），抽不出帧的整张不交。
   *
   * signal（analyze_image 直通分支交这次调用的）与本插件这次激活的合起来（见 callSignal），交给读来源字节与抽帧：中止时
   * 抛中止原因，不等满 ffprobe、ffmpeg 的超时。
   */
  async transformModelImages(
    images: string[],
    callerSignal?: AbortSignal,
  ): Promise<{ images: string[]; failures: Array<{ reason: string; source: string }> }> {
    const signal = this.callSignal(callerSignal);
    const out: Awaited<ReturnType<MediaServiceImpl['transformModelImages']>> = { images: [], failures: [] };
    for (const source of images) {
      const bytes = await readSourceBytes(source, signal);
      if (bytes && needsFrames(bytes)) {
        const frames = await this.framesOf(bytes, this.cfg.animatedImage.maxFrames, signal);
        if (frames.length > 0) {
          this.logger.info(`[passthrough] 动图抽帧 ${frames.length} 帧直通主模型`);
          out.images.push(...frames);
        } else out.failures.push({ reason: '动图抽不出帧（缺 ffmpeg 或解码不了），主模型只收静图', source });
        continue;
      }
      let url: string;
      try {
        url = await imageToBase64DataUrl(staticImageSource(source, bytes));
      } catch (err) {
        out.failures.push({ reason: err instanceof Error ? err.message : String(err), source });
        continue;
      }
      const rejection = modelImageRejection(url);
      if (rejection) out.failures.push({ reason: rejection, source });
      else out.images.push(url);
    }
    return out;
  }

  /**
   * 视频：抽帧（交给 vision；没有时不识别画面）+ 抽音轨转写 → 拼综合描述。
   * sourceKind: 'video'（默认）用 cfg.video.maxFrames；'animated' 用 cfg.animatedImage.maxFrames
   * （两者独立配置，动图信息量低通常给更小预算）。sessionId 是消息所在的会话，帧识别与音轨转写按它记账。
   * signal 交给下载、ffprobe、ffmpeg 与帧识别：中止时抛中止原因，不等到各自的时限。
   */
  private async processVideo(
    att: MessageAttachment,
    signal: AbortSignal,
    vision: ImageDescriber | undefined,
    contextText?: string,
    sourceKind: 'video' | 'animated' = 'video',
    sessionId?: string,
    /** 调用方已读到的字节（判动图时读的），有就不再按 att.data 取一次 */
    bytes?: Uint8Array,
  ): Promise<VideoResult> {
    const local = bytes ? await materializeBytes(bytes) : await materializeAttachment(att.data, signal);
    if (!local) {
      this.logger.debug('视频无法物化为本地文件，跳过');
      // 显式占位，避免 LLM 看不到"视频曾到达但无法读取内容"这一事实
      const hasRef = typeof att.data === 'string' && att.data.length > 0;
      return { failure: hasRef ? VIDEO_FAILURE_TEXTS.unreadable : VIDEO_FAILURE_TEXTS.noUrl };
    }
    const t0 = Date.now();
    this.logger.info(`[video] 开始处理 sourceKind=${sourceKind} mode=${this.cfg.video.mode} path=${local.path}`);
    try {
      const frameTexts: string[] = [];
      const maxFrames = sourceKind === 'animated' ? this.cfg.animatedImage.maxFrames : this.cfg.video.maxFrames;
      const frames = await this.framesFromLocal(local.path, maxFrames, signal);
      this.logger.info(`[video] 抽帧采样 ${frames.length}/${maxFrames} 帧（实际抽出/期望上限）`);
      if (frames.length > 0) {
        if (vision) {
          const frameAtts: MessageAttachment[] = frames.map(d => ({ kind: 'image', data: d, mimeType: 'image/png' }));
          const r = await vision.describe({
            attachments: frameAtts,
            mode: 'combined',
            maxTokens: this.cfg.vision.maxTokens,
            hint: this.cfg.video.framesHint ?? '以下为同一视频的关键帧，按时间顺序排列。',
            context: contextText,
            sessionId,
            signal,
          });
          const text = r.descriptions[0];
          if (text) {
            frameTexts.push(`${this.cfg.video.framePrefix}${text}`);
          } else {
            this.logger.warn(
              `[video] vision 综合描述返回空：${frames.length} 帧未产出文本（详见上方 vision.describe 日志）`,
            );
          }
        } else {
          this.logger.warn('[video] 后台识图模型用不了，跳过帧描述');
        }
      } else {
        this.logger.warn(`[video] 未抽出关键帧（ffprobe 失败/非视频容器/解码失败）；path=${local.path}`);
      }

      if (this.cfg.video.mode === 'frames+asr' && this.cfg.audio.mode === 'enabled') {
        const audioDataUrl = await extractAudioTrack(local.path, signal);
        if (audioDataUrl) {
          const text = await this.transcribe(
            { kind: 'audio', data: audioDataUrl, mimeType: 'audio/mpeg' },
            { context: contextText, sessionId, signal },
          );
          if (text) {
            frameTexts.push(`${this.cfg.video.audioTrackPrefix}${text}`);
          } else {
            this.logger.info('[video] 音轨抽取成功但转写为空（无人声或转写失败，详见 audio.transcribe 日志）');
          }
        } else {
          this.logger.info('[video] extractAudioTrack 返回空，无可用音轨');
        }
      }

      this.logger.info(`[video] 完成 ${Date.now() - t0}ms：产出 ${frameTexts.length} 段（帧综合 + 音轨转写）`);
      if (frameTexts.length === 0) return { failure: VIDEO_FAILURE_TEXTS.noFrames };
      return { text: frameTexts.join('\n') };
    } finally {
      await local.cleanup();
    }
  }

  /**
   * 重新扫描 LLM entries（按 entry 列表的签名变化决定是否重建）。
   * 签名保留 all() 的先后（偏好 > 优先级 > 位次），不排序：LLM processor 的 priority 恒为 0，
   * audio.prefer 留空时 pickProcessor 就取这个先后，偏好切换也得让缓存重建。
   */
  private refreshLLMProcessors(): MediaProcessor[] {
    const all = this.caps.llm.list();
    const sig = all.map(e => `${e.id}:${e.use.capabilities.join(',')}`).join('|');
    if (this.llmCache?.signature === sig) return this.llmCache.processors;
    const processors = scanLLMProcessors(
      { llm: this.caps.llm, logger: this.logger, signal: this.caps.lifecycle.use.signal },
      {
        vision: {
          prompt: this.cfg.vision.prompt,
          batchPrompt: this.cfg.vision.batchPrompt,
          maxTokens: this.cfg.vision.maxTokens,
          think: this.cfg.vision.think,
        },
        audio: {
          prompt: this.cfg.audio.prompt,
          maxTokens: this.cfg.audio.maxTokens,
          think: this.cfg.audio.think,
        },
      },
    );
    this.llmCache = { processors, signature: sig };
    return processors;
  }

  // ===== 单图、单视频识别与描述缓存 =====

  lookupDescription(imageUrl: string, sessionId?: string): string | null {
    const settings = this.caps.visionSettings(sessionId);
    for (const ref of [settings.backgroundVisionModel ?? settings.visionModel, settings.visionModel]) {
      const hit = ref && lookupCachedDescription(entryIdOf(ref), imageUrl);
      if (hit) return hit;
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
  private callSignal(signal: AbortSignal | undefined): AbortSignal {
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

    // 描述缓存按详略档分键：auto（默认）与到达识别共用一条，casual/detailed/professional 各自一条——
    // 否则「详细分析」会直接命中到达时写下的简述。带 hint 仍不进缓存（不同意图结果不同）。
    const detailLevel = opts.detailLevel ?? 'auto';
    const cacheVariant = detailLevel === 'auto' ? undefined : detailLevel;
    const useCache = opts.noCache !== true && !opts.hint;
    if (useCache) {
      const cached = lookupCachedDescription(model.id, imageUrl, undefined, cacheVariant);
      if (cached) return cached;
    }

    const signal = this.callSignal(opts.signal);
    // 有本地缓存路径时从它读，不再下载；按读到的字节判动图，抽不出帧的退回整图识别，与直通同一条规则
    const bytes = await readSourceBytes(opts.localPath ? `file://${opts.localPath}` : imageUrl, signal);
    const frames =
      bytes && needsFrames(bytes) ? await this.framesOf(bytes, this.cfg.animatedImage.maxFrames, signal) : [];
    let result = '';

    if (frames.length > 0) {
      // 动图/视频：抽帧后 combined 描述
      const frameAtts: MessageAttachment[] = frames.map(d => ({
        kind: 'image' as const,
        data: d,
        mimeType: 'image/png',
      }));
      const r = await model.describer.describe({
        attachments: frameAtts,
        mode: 'combined',
        maxTokens: opts.maxTokens ?? this.cfg.vision.maxTokens,
        basePrompt: this.cfg.video.animatedPrompt || DEFAULT_VISION_BATCH_PROMPT,
        hint: opts.hint,
        sessionId: opts.sessionId,
        signal,
      });
      result = r.descriptions[0] ?? '';
    } else {
      // detailLevel 决策：casual/detailed/professional 直接选定模板；
      // auto 用自路由 prompt 单次推理（模型看图自判类型、按类型给相应详略）。
      let basePrompt: string;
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
      const r = await model.describer.describe({
        attachments: [{ kind: 'image', data: staticImageSource(imageUrl, bytes) }],
        mode: 'single',
        maxTokens: opts.maxTokens ?? this.cfg.vision.maxTokens,
        basePrompt,
        hint: opts.hint,
        sessionId: opts.sessionId,
        signal,
      });
      result = r.descriptions[0] ?? '';
    }

    if (useCache && result) rememberDescription(model.id, imageUrl, result, undefined, cacheVariant);
    return result;
  }

  /**
   * 按 URL（或本地路径）描述单个视频。复用 processVideo 私有路径，帧交给这个会话的后台识图模型（用不了时只转写音轨），
   * 结果进描述缓存（按后台识图模型分键，键带视频后缀，/clear 里归 video 类型；画面没交给模型识别的不进）。
   */
  async describeVideo(videoUrl: string, opts: DescribeVideoOptions = {}): Promise<string> {
    if (!videoUrl) return '';
    const model = this.visionModel('background', this.caps.visionSettings(opts.sessionId));
    const vision = 'reason' in model ? undefined : model;
    const cached = vision && lookupCachedDescription(vision.id, videoUrl, undefined, VIDEO_VARIANT);
    if (cached) return cached;
    const att: MessageAttachment = { kind: 'video', data: opts.localPath ?? videoUrl };
    const signal = this.callSignal(opts.signal);
    try {
      const result = await this.processVideo(att, signal, vision?.describer, opts.hint, 'video', opts.sessionId);
      if (!('text' in result)) return result.failure;
      if (vision) rememberDescription(vision.id, videoUrl, result.text, undefined, VIDEO_VARIANT);
      return result.text;
    } catch (err) {
      // 调用方中止、停用、停机时中止不是描述失败：不告警
      if (!signal.aborted) {
        this.logger.warn(`describeVideo 失败 url=${videoUrl}: ${err instanceof Error ? err.message : err}`);
      }
      return '';
    }
  }
}

/** 安全构造对话上下文：失败/异常返回 undefined，不让 processor 调用受阻。 */
async function safeBuildContext(
  caps: ContextCaps,
  msg: IncomingMessage,
  beforeLimit: number,
): Promise<string | undefined> {
  try {
    const text = await buildIncomingImageContext(caps, msg, beforeLimit);
    return text && text.trim().length > 0 ? text : undefined;
  } catch (err) {
    caps.logger.debug(`识别上下文构造失败，跳过: ${err instanceof Error ? err.message : err}`);
    return undefined;
  }
}
