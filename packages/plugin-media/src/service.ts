// ============================================================
// service.ts — MediaService 实现
// ============================================================

import type { ASRService } from '@aalis/api-asr';
import type { Events } from '@aalis/api-events';
import type { LLMModel, ModelRef } from '@aalis/api-llm';
import {
  type DescribeImageOptions,
  type DescribeOptions,
  type DescribeVideoOptions,
  type MediaCapability,
  type MediaProcessor,
  type MediaProcessReport,
  type MediaService,
  type ProcessMessageOptions,
  type TranscribeInput,
  type TranscribeOptions,
  writeSessionMedia,
} from '@aalis/api-media';
import type { MemoryService } from '@aalis/api-memory';
import { isStorageUri, isWebUrl } from '@aalis/api-storage';
import type { LifecycleCap, Logger, ServiceSelection } from '@aalis/core';
import { asText, type TextRef } from '@aalis/schema-i18n';
import type { IncomingMessage, MessageAttachment, SessionStepMessage } from '@aalis/schema-message';
import {
  ATTACHMENT_REF_KINDS,
  AttachmentRefKind,
  arrivalTag,
  formatAttachmentRef,
  parseAttachmentRefs,
} from '@aalis/schema-message';
import { detectMediaFormat, FILE_HEAD_BYTES, type MediaFormatName } from '@aalis/util-file-signature';

/** 本插件在会话媒体目录里的子目录名（写入方）：上传的图片落在这里 */
export const MEDIA_WRITER = 'media';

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
import { getMediaRuntime } from './runtime.js';
import { DEFAULT_MAX_BYTES } from './safe-fetch.js';
import { t } from './texts.js';

/** 附件取不到或识别失败（含识别返回空串）时写进描述位的实话 */
const UNRECOGNIZED = '获取或识别失败，内容未知';

/** 能描述图片的识图处理器 */
type ImageDescriber = MediaProcessor & Required<Pick<MediaProcessor, 'describe'>>;

/** processVideo 的结果：识别出的文字，或写进描述位的失败说明（失败不进描述缓存，下次照样重试） */
type VideoResult = { text: string } | { failure: string };

/** 一条消息的那一次识别 */
interface Recognition {
  /** 识别落定：交出报告与把结果写回一个消息对象的那一步；处理出错时拒绝 */
  readonly done: Promise<{ report: MediaProcessReport; writeBack: (msg: IncomingMessage) => void }>;
  /** 调过 processMessage 的各个对象各自拿到的：先把结果写回这个对象，再交出报告 */
  readonly copies: WeakMap<IncomingMessage, Promise<MediaProcessReport>>;
  /** 第一次真的要等识别模型时落定，交出要等模型的附件里有没有图、有没有别的（语音、视频） */
  readonly modelWait: Promise<{ images: boolean; others: boolean }>;
  /** 在等它的各个回合里报过的一步：回合 id → 这一步的 id 与开始那次上报（派发完才报结束） */
  readonly steps: Map<string, { stepId: string; started: Promise<void> }>;
  /** 识别已落定：之后不再报开始 */
  over: boolean;
}

/** 记着识别的消息对象：键是服务实例各自的符号（见 MediaServiceImpl 的 recognitionKey） */
type Recognizing = IncomingMessage & Record<symbol, Recognition | undefined>;

/** 直通给主模型的静图只交这几种格式：别的图片格式（BMP、AVIF、HEIC、SVG 等）服务商多半不收，一张就让整轮请求被拒 */
const MODEL_IMAGE_FORMATS: ReadonlySet<MediaFormatName> = new Set(['PNG', 'JPEG', 'WebP', 'GIF']);

/**
 * 直通给主模型的一张静图（data URL）不能交的原因，能交为 undefined。格式按 base64 开头解出的文件头判，不看 data URL
 * 写着的类型：物化那条路的类型是按扩展名猜的。体积按 base64 的长度算出解码后的字节数，不整段解码；上限与下载的同一个
 */
function modelImageRejection(dataUrl: string): string | undefined {
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const format = detectMediaFormat(Buffer.from(base64.slice(0, Math.ceil(FILE_HEAD_BYTES / 3) * 4), 'base64'));
  if (!format || !MODEL_IMAGE_FORMATS.has(format.format)) {
    return `${format ? `格式是 ${format.format}` : '认不出格式'}，主模型只收 PNG、JPEG、WebP 与 GIF`;
  }
  const size = Buffer.byteLength(base64, 'base64');
  if (size > DEFAULT_MAX_BYTES) return `有 ${size} 字节，超过每张 ${DEFAULT_MAX_BYTES} 字节的上限`;
  return undefined;
}

/**
 * 图片附件写进描述位的形态：带落盘的引用，没有引用的（落盘失败、正文里已有这个引用）加「[图片描述]」。抽帧识别的动图与
 * 静图同一形态，缓存命中时照样包装，不必为判动图再读一次来源
 */
function imageDescription(desc: string, ref: string | null): string {
  return ref ? formatAttachmentRef({ kind: AttachmentRefKind.Image, desc, ref }) : `[图片描述] ${desc}`;
}

/**
 * 等 work 落定，signal 先中止时不再等、抛中止原因：处理器可以不理会交给它的中止信号（外部注册的），到了识别上限也不再等它，它之后
 * 交回的结果不用
 */
function settleBy<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/**
 * 调度器用到的能力。llm / asr 是 processor 池的两个来源；memory 供识别上下文取历史与发送者画像。三者都可缺席（各自路径降级）。
 * lifecycle 给本插件这次激活的中止信号：来消息即识别是本插件自己发起的处理，下载、ffprobe、ffmpeg 与模型调用接它；替调用方做的
 * （describe、transcribe、describeImage、describeVideo 等）把调用方的信号与它合起来（见 callSignal）。停用时这些都随之停下
 */
export interface MediaServiceCaps {
  logger: ServiceSelection<Logger>;
  llm: ServiceSelection<LLMModel>;
  asr: ServiceSelection<ASRService>;
  memory: ServiceSelection<MemoryService>;
  lifecycle: ServiceSelection<LifecycleCap>;
  events: ServiceSelection<Events>;
}

export interface MediaConfigResolved {
  /**
   * 一条消息的识别上限（毫秒）：processMessage 那一次从开始处理算，整条共用，图、语音、视频要等模型的都接它；到时还在识别的停下、
   * 还没轮到的不再开始，都按识别失败处理
   */
  recognitionTimeoutMs: number;
  vision: {
    /**
     * 接触到图片立即识别落描述：描述进档案与向量库（可召回），被吞掉的消息也有记忆。
     * 关 = 档案只留指针 `[图片 | ref:…]`，主模型需要时经 analyze_image 按需看。
     */
    recognizeOnArrival: boolean;
    /**
     * 主模型需要看图（当轮附件、analyze_image）时怎么给：直通原图（需主模型 vision 能力，
     * 动图抽帧）/ 由识别模型转文字；auto 按这次调用的对话模型的 vision 能力自动选。
     */
    delivery: 'auto' | 'passthrough' | 'describe';
    prefer?: string | ModelRef;
    maxTokens: number;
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
    /** 最大输出 tokens：只防失控，思考与正文共用这份预算 */
    maxTokens: number;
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
  /** vision 上下文中是否注入发送者画像（user-profile 摘要等先验信息） */
  senderContext: { enabled: boolean; profileMaxChars: number };
}

export class MediaServiceImpl implements MediaService {
  /** 由 backend 插件或测试代码显式注册的非 LLM processor。 */
  private external: MediaProcessor[] = [];
  /** 上一次扫描得到的 LLM-as-processor 列表（懒计算）。 */
  private llmCache: { processors: MediaProcessor[]; signature: string } | null = null;

  private readonly logger: Logger;
  /**
   * 一条消息的识别记在消息对象上，键是这个实例的符号：展开拷贝（`{ ...msg }`）带着它，结构化克隆与 JSON 拷贝不带。同一条消息的
   * 原对象与它的展开拷贝据此在同一个实例里共用一次识别（见 processMessage）。每个实例一个键：改配置、重载换了实例时，旧实例
   * 停用中止了的在途识别不算这条消息的结果，新实例照常识别
   */
  private readonly recognitionKey = Symbol('aalis.media.recognition');

  constructor(
    private readonly caps: MediaServiceCaps,
    private readonly cfg: MediaConfigResolved,
  ) {
    this.logger = caps.logger.use;
  }

  /** 识别上下文的能力切片（memory 可能缺席，失败一律降级为无上下文） */
  private get contextCaps(): ContextCaps {
    return { memory: this.caps.memory, logger: this.logger };
  }

  registerProcessor(p: MediaProcessor): () => void {
    this.external.push(p);
    this.logger.info(`已注册 MediaProcessor: ${p.name} caps=[${p.capabilities.join(',')}]`);
    return () => {
      this.external = this.external.filter(x => x !== p);
    };
  }

  listProcessors(cap?: MediaCapability): MediaProcessor[] {
    const all = [...this.external, ...this.refreshLLMProcessors(), ...this.asrProcessors()];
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

  pickProcessor(cap: MediaCapability, prefer?: string | ModelRef | null): MediaProcessor | null {
    const candidates = this.listProcessors(cap);
    if (candidates.length === 0) return null;
    if (prefer) {
      // 字符串（历史格式 / 代码传入的 processor name）
      if (typeof prefer === 'string' && prefer.length > 0) {
        const exact = candidates.find(p => p.name === prefer);
        if (exact) return exact;
      } else if (typeof prefer === 'object' && (prefer.provider || prefer.model)) {
        // ModelRef → 匹配 llm-adapter 生成的 processor name
        // processor.name 格式：`llm:${provider}/${model}#${cap}`；实例 id 与模型名里都可能有 '#'，按最后一个切掉能力后缀
        const exact = candidates.find(p => {
          if (!p.name.startsWith('llm:')) return false;
          const ctxPart = p.name.slice('llm:'.length, p.name.lastIndexOf('#'));
          if (prefer.provider && prefer.model) return ctxPart === `${prefer.provider}/${prefer.model}`;
          if (prefer.provider) return ctxPart.startsWith(`${prefer.provider}/`);
          return ctxPart.endsWith(`/${prefer.model}`);
        });
        if (exact) return exact;
      }
    }
    // 按 priority 降序，再按外部 backend 优先
    return [...candidates].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))[0];
  }

  /**
   * 到达识别用哪个识图处理器：按 vision.prefer 选。没有、或选中的不会描述图片时为 null——这时没有模型看得到图
   * （主模型若能看图，它自己就在处理器池里）。到达识别与 doctor 的「识图」检查共用
   */
  imageDescriber(): ImageDescriber | null {
    const proc = this.pickProcessor('vision', this.cfg.vision.prefer);
    return proc?.describe ? (proc as ImageDescriber) : null;
  }

  async describe(attachments: MessageAttachment[], opts: DescribeOptions = {}): Promise<Array<string | undefined>> {
    if (attachments.length === 0) return [];
    const signal = this.callSignal(opts.signal);
    const out: Array<string | undefined> = new Array(attachments.length).fill(undefined);
    // 按 kind 分组批处理
    const byKind: Record<string, number[]> = { image: [], audio: [], video: [], file: [] };
    attachments.forEach((a, i) => {
      byKind[a.kind].push(i);
    });

    // image
    if (byKind.image.length > 0) {
      const proc = this.pickProcessor('vision', opts.prefer);
      if (proc?.describe) {
        try {
          const subset = byKind.image.map(i => attachments[i]);
          const r = await proc.describe({
            attachments: subset,
            mode: 'single',
            hint: opts.hint,
            maxTokens: opts.maxTokens,
            signal,
          });
          for (let j = 0; j < byKind.image.length; j++) {
            out[byKind.image[j]] = r.descriptions[j] ?? r.descriptions[0];
          }
        } catch (err) {
          // 调用方中止、停用、停机时中止不是描述失败：不告警
          if (!signal.aborted) {
            this.logger.warn(`图像描述失败: ${err instanceof Error ? err.message : err}`);
          }
        }
      }
    }

    // audio：统一池（whisper/ASR 与 audio LLM）按 audio.prefer > 优先级选一个 processor，走其 transcribe
    if (byKind.audio.length > 0 && this.cfg.audio.mode === 'enabled') {
      const proc = this.pickProcessor('audio', this.cfg.audio.prefer);
      if (proc?.transcribe) {
        for (const i of byKind.audio) {
          try {
            const r = await proc.transcribe({
              attachment: attachments[i],
              language: this.cfg.audio.language,
              context: opts.hint,
              signal,
            });
            out[i] = r.text || undefined;
          } catch (err) {
            // 调用方中止、停用、停机时中止不是识别失败：不告警
            if (!signal.aborted) {
              this.logger.warn(`音频识别失败: ${err instanceof Error ? err.message : err}`);
            }
          }
        }
      }
    }

    return out;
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
   * - `data:` URI（内联交来的 base64，入口没先存下的）→ 解码后写进本插件的子目录 `data:/images/{会话目录}/media/{hash}.{ext}`，
   *   并登记「来源 → 落盘地址」描述缓存别名（见 cache.rememberDescriptionAlias）。
   * - `http(s)://` URL → 直接返回原 URL（analyze_image 可直接处理）。
   * - 已是存储地址（如适配器已落盘）→ 原样返回。
   * - 其它无法处理的格式 → 返回 null（描述仍写入，不含 ref）。
   * - 落盘失败（磁盘满、没有写权限）→ 抛出，消息以「图片落盘失败」开头：无法识别时调用方整条按失败写，
   *   还能识别时照常识别、描述不带引用。
   */
  private async cacheImageRef(att: MessageAttachment, sessionId: string): Promise<string | null> {
    const data = att.data;
    if (typeof data !== 'string' || !data) return null;
    if (isWebUrl(data) || isStorageUri(data)) return data;
    // base64 data URI（入口没先存下、内联交来的图片）
    const m = data.match(/^data:([^;]+);base64,(.*)$/);
    if (!m) return null;
    const mimeType = m[1];
    const rawExt = mimeType.split('/')[1] ?? 'bin';
    const ext = rawExt === 'jpeg' ? 'jpg' : rawExt === 'svg+xml' ? 'svg' : rawExt;
    const buf = Buffer.from(m[2], 'base64');
    const { storage } = getMediaRuntime();
    let ref: string;
    try {
      ref = await writeSessionMedia(storage, { kind: 'image', sessionId, writer: MEDIA_WRITER }, buf, ext);
    } catch (err) {
      throw new Error(`图片落盘失败：${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    // 落盘时登记一次别名：原始来源串（这条整段 base64 data URI）此后经别名落到
    // ref 的内容哈希键上——同一张图从别的来源再进来只识别一次，描述也进得了快照。
    rememberDescriptionAlias(data, ref);
    return ref;
  }

  /**
   * 同一条消息在一个实例里只处理一次：记号挂在第一次交来的消息对象上，展开拷贝带着它，一到就记下时开始的识别，判定、输入阶段的
   * 中间件与归档拿原对象或它的展开拷贝再调时拿到同一次处理（进行中则等它），不重复识别，结果写回各自交来的那个对象。成败都不重来；
   * 换了实例的照常识别（见 recognitionKey）。处理完发一次
   * media:processed；处理出错（被拒）时在这里记一条告警，各调用方拿到同一次拒绝、接住即可，不各记一条。带 options.turn 的是等它的
   * 一轮：这一轮要等的识别还在等模型时，在调用方的异步上下文里报一步（见 reportIn）
   */
  processMessage(msg: IncomingMessage, options?: ProcessMessageOptions): Promise<MediaProcessReport> {
    const marked = msg as Recognizing;
    const recognition = marked[this.recognitionKey] ?? this.recognize(marked);
    if (options?.turn) this.reportIn(recognition, msg.sessionId, options.turn);
    let settled = recognition.copies.get(msg);
    if (!settled) {
      settled = recognition.done.then(({ report, writeBack }) => {
        writeBack(msg);
        return report;
      });
      recognition.copies.set(msg, settled);
    }
    return settled;
  }

  /** 开始识别这条消息，记号挂在它上面 */
  private recognize(msg: Recognizing): Recognition {
    let waited!: (kinds: { images: boolean; others: boolean }) => void;
    const state: Omit<Recognition, 'done'> = {
      copies: new WeakMap(),
      modelWait: new Promise(resolve => (waited = resolve)),
      steps: new Map(),
      over: false,
    };
    const done = this.recognizeMessage(msg, state, waited);
    done.catch(err => this.logger.warn(`附件识别出错${arrivalTag(msg)}（session=${msg.sessionId}）:`, err));
    const recognition = Object.assign(state, { done });
    msg[this.recognitionKey] = recognition;
    return recognition;
  }

  /**
   * 等这条消息的一轮（turn）：这一轮要等的识别（语音、视频，与 turnWaits 认的图）第一次等模型时（已在等的当下）还没落定，就在调用
   * 方的异步上下文里报一步的开始（会话服务据此把它显示成这一轮里的一步）；一次识别在每个回合里只报一次，结束由识别落定时报
   */
  private reportIn(
    recognition: Recognition,
    sessionId: string,
    turn: NonNullable<ProcessMessageOptions['turn']>,
  ): void {
    void recognition.modelWait.then(({ images, others }) => {
      if (recognition.over || recognition.steps.has(turn.id)) return;
      if (!others && !(images && this.turnWaits('image', turn.acceptsImages))) return;
      const stepId = crypto.randomUUID();
      const started = this.step(sessionId, stepId, 'start', t(others ? 'recognizing' : 'recognizingImage'));
      recognition.steps.set(turn.id, { stepId, started });
    });
  }

  /**
   * 一轮要不要等这种附件的识别：语音、视频要等（转写与画面的描述要写进正文）；图在交给这一轮的主模型的是描述时要等（主模型不能
   * 看图，或看图方式设成转文字），acceptsImages 不给时（还不知道这一轮的主模型）只看看图方式。输入阶段的中间件按它定等不等
   */
  turnWaits(kind: MessageAttachment['kind'], acceptsImages?: boolean): boolean {
    if (kind === 'audio' || kind === 'video') return true;
    return kind === 'image' && (acceptsImages === false || this.resolveDelivery(true) === 'describe');
  }

  /** 报一步的进度（session:step） */
  private step(sessionId: string, stepId: string, status: SessionStepMessage['status'], text: TextRef): Promise<void> {
    return this.caps.events.use.emit('session:step', { sessionId, stepId, kind: 'media', status, text });
  }

  /**
   * 识别这条消息的附件，交出报告与写回一个消息对象的那一步。第一次真的要等识别模型时落定 waited（描述现成的、只留指针的、直通的、
   * 没有能用的模型的不算），处理完给等过它的各回合报结束：要等的附件有没识别出来的（中途停用时还没处理的也算）报成出错
   */
  private async recognizeMessage(
    msg: IncomingMessage,
    recognition: Omit<Recognition, 'done'>,
    waited: (kinds: { images: boolean; others: boolean }) => void,
  ): Promise<{ report: MediaProcessReport; writeBack: (msg: IncomingMessage) => void }> {
    const signal = this.caps.lifecycle.use.signal;
    const attachments = normalizeAttachments(msg);
    const report: MediaProcessReport = { total: attachments.length, successCount: 0, items: [] };
    if (attachments.length === 0) return { report, writeBack: () => {} };
    // 这条消息的识别上限，从开始处理算、整条共用：要等模型的附件（读取、抽帧、识别与转写）都接它，到时还在识别的停下、还没轮到的
    // 不再开始，都按识别失败处理（见下面的 catch）
    const deadline = AbortSignal.timeout(this.cfg.recognitionTimeoutMs);
    const within = AbortSignal.any([signal, deadline]);

    // 多模态上下文：在进入任何 processor 调用前构造一次，后续复用。
    const ctxText = this.cfg.contextHistory.enabled
      ? await safeBuildContext(this.contextCaps, msg, this.cfg.contextHistory.maxMessages, this.cfg.senderContext)
      : undefined;

    // 描述是否可跨会话复用：带了本会话对话上下文的描述属于「此群此刻的解读」，
    // 只在本会话内复用（键退回含会话目录的落盘路径），否则会把 A 群语境搬进 B 群。
    const shareable = !ctxText;

    // 落盘后的引用写进描述位；正文里已有这个引用的（适配器落盘后按消息段写下了引用）不再重复写。内联数据落了盘的另记下地址，
    // 写回时补到附件的 ref 上，存档的附件清单按它记（不读描述）
    const contentRefs = new Set(parseAttachmentRefs(msg.content).map(r => r.ref));
    const landed: Array<string | undefined> = new Array(attachments.length).fill(undefined);
    const landImage = async (i: number): Promise<string | null> => {
      const att = attachments[i];
      const ref = await this.cacheImageRef(att, msg.sessionId);
      if (ref && ref !== att.data) landed[i] = ref;
      return ref && !contentRefs.has(ref) ? ref : null;
    };

    const descriptions: Array<string | undefined> = new Array(attachments.length).fill(undefined);
    const vision = this.imageDescriber();
    const hears = this.cfg.audio.mode === 'enabled' && !!this.pickProcessor('audio', this.cfg.audio.prefer)?.transcribe;
    // 视频的帧交给看图的模型，音轨（frames+asr）交给听语音的模型：两样都没有就不用等
    const watches = this.cfg.video.mode !== 'disabled' && (!!vision || (this.cfg.video.mode === 'frames+asr' && hears));
    /** 要等识别模型的附件：到达即识别、描述还不现成的图，有能听的模型时的语音，有能看帧或听音轨的模型时的视频 */
    const needsModel = (att: MessageAttachment) =>
      att.kind === 'image'
        ? this.cfg.vision.recognizeOnArrival && !!vision && !lookupCachedDescription(att.data, shareable)
        : att.kind === 'audio'
          ? hears
          : att.kind === 'video' && watches;
    /** 要等识别模型的附件里有没有图、有没有别的：要等的只有图时这一步写识图，另有语音或视频时写识别附件 */
    const kinds = {
      images: attachments.some(a => a.kind === 'image' && needsModel(a)),
      others: attachments.some(a => a.kind !== 'image' && needsModel(a)),
    };
    let unrecognized = false;
    /** 一张图识别结束的一行：到达序号、会话、耗时与成败，不记正文与昵称 */
    const recognitionEnded = (began: number, outcome: '成功' | '失败') =>
      this.logger.debug(
        `识图结束${arrivalTag(msg)} | session=${msg.sessionId} | 耗时=${Date.now() - began}ms | ${outcome}`,
      );
    const working = () => waited(kinds);

    for (let i = 0; i < attachments.length; i++) {
      const att = attachments[i];
      const item: MediaProcessReport['items'][number] = { kind: att.kind };
      /** 这张静态图落盘后的引用；识别失败时照留 */
      let imageRef: string | null = null;
      /** 这张图开始识别的时刻（到达即识别、要等识别模型时才有）：结束时记一行耗时与成败 */
      let began: number | undefined;
      /** 这个附件要等识别模型：它没识别出来（模型出错、没返回内容、停用时还没处理）才算这一步出错 */
      const waits = needsModel(att);
      /** 这个附件的处理接的信号：要等模型的受这条消息的识别上限管，不要模型的照旧只随停用停下 */
      const limit = waits ? within : signal;
      /** 要等模型的到了识别上限就不再等（处理器不理会中止信号时也不等） */
      const bounded = <T>(work: Promise<T>): Promise<T> => (waits ? settleBy(work, deadline) : work);
      /** 落盘失败但还能识别：记进条目并告警，描述照写、只是不带引用 */
      const unstored = (err: unknown): null => {
        item.error = err instanceof Error ? err.message : String(err);
        this.logger.warn(`${item.error}，描述不带引用（session=${msg.sessionId}）`);
        return null;
      };
      try {
        // 已停用：后面的附件不再发起新的处理
        signal.throwIfAborted();
        // 到了这条消息的识别上限：要等模型的不再开始
        if (waits) deadline.throwIfAborted();
        if (att.kind === 'image') {
          if (!this.cfg.vision.recognizeOnArrival || !vision) {
            // 只留指针：不识别（关了到达即识别，或没有模型看得到图）。OneBot 适配器已把 ref 写进正文；内联交来的
            // base64 没有落盘 ref，这里落一份并写指针，否则档案里图片零痕迹、按需看无从下手。
            const ref = await landImage(i);
            item.description = ref ? formatAttachmentRef({ kind: AttachmentRefKind.Image, ref }) : undefined;
            descriptions[i] = item.description;
          } else {
            item.cap = 'vision';
            // 缓存里是裸描述（hint/上下文为空时），按新鲜识别的形态重新包装
            const cached = lookupCachedDescription(att.data, shareable);
            if (cached) {
              item.description = imageDescription(cached, await landImage(i).catch(unstored));
            } else {
              working();
              // 先落盘：识别失败或返回空串时引用照留，原图不丢
              imageRef = await landImage(i).catch(unstored);
              began = Date.now();
              // 开始一行与结束那一行配对（动图抽帧与静图同一行）：到达序号与会话，不记正文与昵称
              this.logger.debug(`识图开始${arrivalTag(msg)} | session=${msg.sessionId}`);
              // 动图（多帧的 GIF、APNG、动态 WebP 与视频容器）走视频帧流程获得综合描述，按读到的字节判；抽不出帧的退回
              // 整图识别，与直通同一条规则
              const bytes = await readSourceBytes(att.data, within);
              const frames =
                bytes && needsFrames(bytes)
                  ? await bounded(this.processVideo(att, within, ctxText, 'animated', msg.sessionId, bytes))
                  : undefined;
              let raw = frames && 'text' in frames ? frames.text : undefined;
              if (raw === undefined) {
                item.processor = vision.name;
                // 自动归档路径：单次自路由推理（模型看图自判类型、按类型给相应详略），
                // 不再前置一次分类推理。显式覆盖的 cfg.vision.prompt 视为用户强意图，直接尊重。
                // basePrompt（完整 prompt 覆盖）vs hint（额外追加约束）语义分离，
                // 避免两段 prompt 同时存在产生指令冲突。
                const basePrompt = this.cfg.vision.prompt || DEFAULT_VISION_AUTO_PROMPT;
                this.logger.info(
                  `[vision.describe] source=auto promptChars=${basePrompt.length} (session=${msg.sessionId})`,
                );
                const r = await bounded(
                  vision.describe({
                    attachments: [{ ...att, data: staticImageSource(att.data, bytes) }],
                    mode: 'single',
                    maxTokens: this.cfg.vision.maxTokens,
                    basePrompt,
                    context: ctxText,
                    sessionId: msg.sessionId,
                    signal: within,
                  }),
                );
                raw = r.descriptions[0];
                if (!raw) throw new Error('识别模型没有返回内容');
              }
              item.description = imageDescription(raw, imageRef);
              recognitionEnded(began, '成功');
              // 缓存只存裸描述：无上下文时键空间与 describeImage（转发/工具路径）
              // 共用同一内容哈希；带上下文时退回会话内私有键（见 rememberDescription）。
              // 存格式化文本会让另一侧拿到嵌套包装，存裸描述则各消费点按自己的形态包装。
              rememberDescription(att.data, raw, shareable);
            }
            descriptions[i] = item.description;
            report.successCount++;
          }
        } else if (att.kind === 'audio') {
          // 统一音频识别：LLM-as-audio 返回转写或描述，Whisper 仅返回转写。
          // 空串补上占位让主 LLM 知情有附件但未能识别，避免幻觉。
          if (this.cfg.audio.mode === 'passthrough') {
            // passthrough：不转写，attachment 原样保留，由主模型直接理解（需主模型有 audio 能力）
            item.description = undefined;
          } else if (this.cfg.audio.mode === 'enabled') {
            if (waits) working();
            const text = await bounded(
              this.transcribe(att, { context: ctxText, sessionId: msg.sessionId, signal: limit }),
            );
            item.cap = 'audio';
            if (text) report.successCount++;
            else if (waits) unrecognized = true;
            // 空响应不等于“非语音”：为什么空看 llm-adapter 的 warn 日志里的结束原因与输出用量。
            item.description = text ? `[音频] ${text}` : '[音频] 识别失败（模型未返回内容，详见日志）';
            descriptions[i] = item.description;
          }
        } else if (att.kind === 'video') {
          if (this.cfg.video.mode !== 'disabled') {
            if (waits) working();
            const result = await bounded(this.processVideo(att, limit, ctxText, 'video', msg.sessionId));
            item.description = 'text' in result ? result.text : result.failure;
            if ('text' in result) report.successCount++;
            else if (waits) unrecognized = true;
            descriptions[i] = item.description;
            item.cap = 'vision';
          }
        } else if (att.kind === 'file') {
          // 文件交给 file-reader / 其他插件，本插件不处理（除非声明 document.image，将来扩展）
          item.description = undefined;
        }
      } catch (err) {
        if (began !== undefined) recognitionEnded(began, '失败');
        if (waits) unrecognized = true;
        item.error =
          waits && deadline.aborted
            ? `识别超时（${this.cfg.recognitionTimeoutMs / 1000} 秒）`
            : err instanceof Error
              ? err.message
              : String(err);
        if (signal.aborted) {
          // 停用、停机时中止不是识别失败：不告警，描述位不写「未能识别」；已落盘的图只留指针，按需看还找得到它
          if (imageRef) descriptions[i] = formatAttachmentRef({ kind: AttachmentRefKind.Image, ref: imageRef });
        } else {
          this.logger.warn(`附件处理失败${arrivalTag(msg)} [${att.kind}]: ${item.error}（session=${msg.sessionId}）`);
          // 把失败如实写进描述位：留空的话渲染出来只是个裸占位，LLM 无从区分
          // 「这里有张图但没识别出来」和「这条消息本来就没图」。写一句实话，
          // 它才能据此追问或跳过，而不是被一段幻觉描述当成事实放入上下文。已落盘的图带上引用，按需看还找得到它
          descriptions[i] = imageRef
            ? formatAttachmentRef({ kind: AttachmentRefKind.Image, desc: UNRECOGNIZED, ref: imageRef })
            : `[${ATTACHMENT_REF_KINDS[att.kind]}：${UNRECOGNIZED}]`;
        }
      }
      report.items.push(item);
    }

    // 没有模型看得到图：一条消息一行告诉主模型，接在最后一张图的描述位后面另起一行，不进任何引用的描述
    if (!vision) {
      const images = attachments.flatMap((a, i) => (a.kind === 'image' ? [i] : []));
      const last = images.at(-1);
      if (last !== undefined) {
        const note = `[附了 ${images.length} 张图，当前无法查看]`;
        descriptions[last] = descriptions[last] ? `${descriptions[last]}\n${note}` : note;
      }
    }

    recognition.over = true;
    const ended = unrecognized ? t('unrecognized') : t(kinds.others ? 'recognized' : 'recognizedImage');
    await Promise.all(
      [...recognition.steps.values()].map(async ({ stepId, started }) => {
        await started;
        await this.step(msg.sessionId, stepId, unrecognized ? 'error' : 'done', ended);
      }),
    );
    await this.caps.events.use.emit('media:processed', { sessionId: msg.sessionId, report });
    // 写回交来的消息对象：只补不换，都按写回这一刻的对象读。识别期间 file-reader 可能已把文件附件
    // 换成 aalis-file:// 引用、写好文件描述（输入阶段中间件的先后取决于登记方的位次，file-reader 在前；一到就开始的识别，输入阶段
    // 不一定等它），整表覆盖会把引用改回原始数据、把文件描述冲掉。attachments 逐项只补 mimeType 与
    // 落盘的地址（ref），描述只填本插件写了的位（文件、直通音频等保留已有值）
    const writeBack = (target: IncomingMessage) => {
      target.attachments = (target.attachments ?? []).map((a, i) => ({
        ...a,
        ...(!a.mimeType && attachments[i]?.mimeType ? { mimeType: attachments[i].mimeType } : {}),
        ...(landed[i] ? { ref: landed[i] } : {}),
      }));
      const prev = target._attachmentDescriptions;
      target._attachmentDescriptions = prev ? descriptions.map((d, i) => d ?? prev[i]) : descriptions;
    };
    return { report, writeBack };
  }

  /**
   * 抽帧内核：本地动图/视频文件 → 均匀采样的关键帧 data URI（describe/describeImage/直通三处共用）。抽不出返回 []。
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
   * 主模型需要看图时的交付形态。auto：按调用方交来的 acceptsImages（agent:llm:before 与工具上下文的，agent 按这一轮
   * 的模型登记的视觉能力填）——能看则直通原图，不能看则由识别模型转文字。
   */
  resolveDelivery(acceptsImages: boolean): 'passthrough' | 'describe' {
    if (this.cfg.vision.delivery !== 'auto') return this.cfg.vision.delivery;
    return acceptsImages ? 'passthrough' : 'describe';
  }

  /**
   * 出口形态变换（agent:llm:before 中间件内核 / analyze_image 直通分支）。按交付形态决定
   * 主模型收到什么：
   *
   * - describe：识别由识别模型负责，结果已作为文字拼进消息正文（或由 analyze_image 返回），
   *   主模型不看图。实测一张 57KB 的图挂上去要多花 1,090 token、4.7 秒预填充——同一张图识别两遍。
   * - passthrough：主模型亲自看图 → 动图抽帧为多张静图，静图规范化后交出。要不要抽帧按来源的字节判（见 needsFrames），
   *   网址先下载下来判，静图按读到的字节转成 data URL 交出。
   *
   * 直通必须过**形态规范化**：适配器给 attachment.data 的是落盘的存储地址
   * （`data:/images/…`），而 provider 只认 data URI / http / file:// / 绝对路径，原样交出
   * 会被当成 base64 送出去，触发 `illegal base64 data at input byte N`（实测 400、整轮
   * 回复失败）。已经是 data URI 的逐字节原样返回；网址没取到图片的字节、交不出合法形态的那一张丢弃并
   * warn——网址不交给 provider 去取，交不出的留着等于让整轮请求被 provider 拒收。规范化出的静图同样只交 PNG、JPEG、WebP
   * 与 GIF、每张至多 20 MiB（见 modelImageRejection），抽帧产物是本插件按 PNG 产出的，不过这道关。
   *
   * signal（analyze_image 直通分支交这次调用的）与本插件这次激活的合起来（见 callSignal），交给读来源字节与抽帧：中止时
   * 抛中止原因，不等满 ffprobe、ffmpeg 的超时。
   */
  async transformModelImages(
    images: string[],
    delivery: 'passthrough' | 'describe',
    callerSignal?: AbortSignal,
  ): Promise<string[]> {
    if (delivery === 'describe') return [];
    const signal = this.callSignal(callerSignal);
    const out: string[] = [];
    /**
     * 交给 provider 前的最后一道：非 data URI 的一律物化成 data URL，网址没取到图片的与物化失败的丢这一张；物化出的 data URL
     * 再过 modelImageRejection，不能交的同样丢掉并写明原因与来源
     */
    const normalized = async (data: string, bytes: Uint8Array | null): Promise<void> => {
      let url: string;
      try {
        url = await imageToBase64DataUrl(staticImageSource(data, bytes));
      } catch (err) {
        this.logger.warn(`[passthrough] 图片无法规范化，本轮丢弃该图: ${(err as Error).message}`);
        return;
      }
      const rejection = modelImageRejection(url);
      if (rejection) {
        this.logger.warn(`[passthrough] 图片${rejection}，本轮丢弃该图: ${data.slice(0, 80)}`);
        return;
      }
      out.push(url);
    };

    for (const data of images) {
      const bytes = await readSourceBytes(data, signal);
      // 抽不出帧的动图退回整图规范化，不丢图：已是 data URI 的原样交出，只有裸 ref 才会在规范化里失败被丢弃
      const frames =
        bytes && needsFrames(bytes) ? await this.framesOf(bytes, this.cfg.animatedImage.maxFrames, signal) : [];
      if (frames.length > 0) {
        this.logger.info(`[passthrough] 动图抽帧 ${frames.length} 帧直通主模型`);
        out.push(...frames); // 抽帧产物已是 data URI
      } else {
        await normalized(data, bytes);
      }
    }
    return out;
  }

  /**
   * 视频：抽帧 + 抽音轨转写 → 拼综合描述。
   * sourceKind: 'video'（默认）用 cfg.video.maxFrames；'animated' 用 cfg.animatedImage.maxFrames
   * （两者独立配置，动图信息量低通常给更小预算）。sessionId 是消息所在的会话，帧识别与音轨转写按它记账。
   * signal 交给下载、ffprobe、ffmpeg 与帧识别：中止时抛中止原因，不等到各自的时限。
   */
  private async processVideo(
    att: MessageAttachment,
    signal: AbortSignal,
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
        const proc = this.pickProcessor('vision', this.cfg.vision.prefer);
        if (proc?.describe) {
          const frameAtts: MessageAttachment[] = frames.map(d => ({ kind: 'image', data: d, mimeType: 'image/png' }));
          const r = await proc.describe({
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
          this.logger.warn('[video] 无可用 vision processor，跳过帧描述');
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
   * prefer 留空时 pickProcessor 就取这个先后，偏好切换也得让缓存重建。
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

  lookupDescription(imageUrl: string): string | null {
    return lookupCachedDescription(imageUrl);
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
   * 单图描述（带缓存 + 自动判定动图）。供 analyze_image 工具与外部直接调用。中止信号见 callSignal
   */
  async describeImage(imageUrl: string, opts: DescribeImageOptions = {}): Promise<string> {
    // 描述缓存按详略档分键：auto（默认）与到达识别共用一条，casual/detailed/professional 各自一条——
    // 否则「详细分析」会直接命中到达时写下的简述。带 hint 仍不进缓存（不同意图结果不同）。
    const detailLevel = opts.detailLevel ?? 'auto';
    const cacheVariant = detailLevel === 'auto' ? undefined : detailLevel;
    const useCache = opts.noCache !== true && !opts.hint;
    if (useCache) {
      const cached = lookupCachedDescription(imageUrl, true, cacheVariant);
      if (cached) return cached;
    }

    const proc = this.pickProcessor('vision', this.cfg.vision.prefer);
    if (!proc?.describe) {
      this.logger.debug('describeImage: 无 vision processor');
      return '';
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
      const r = await proc.describe({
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
      const r = await proc.describe({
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

    if (useCache && result) rememberDescription(imageUrl, result, true, cacheVariant);
    return result;
  }

  /**
   * 按 URL（或本地路径）描述单个视频。复用 processVideo 私有路径，
   * 走帧抽样 + 可选音轨转写，结果进描述缓存（键带视频后缀，/clear 里归 video 类型）。
   */
  async describeVideo(videoUrl: string, opts: DescribeVideoOptions = {}): Promise<string> {
    if (!videoUrl) return '';
    const cached = lookupCachedDescription(videoUrl, true, VIDEO_VARIANT);
    if (cached) return cached;
    const att: MessageAttachment = { kind: 'video', data: opts.localPath ?? videoUrl };
    const signal = this.callSignal(opts.signal);
    try {
      const result = await this.processVideo(att, signal, opts.hint);
      if (!('text' in result)) return result.failure;
      rememberDescription(videoUrl, result.text, true, VIDEO_VARIANT);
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
  senderCfg: { enabled: boolean; profileMaxChars: number } | undefined,
): Promise<string | undefined> {
  try {
    const text = await buildIncomingImageContext(caps, msg, beforeLimit, senderCfg);
    return text && text.trim().length > 0 ? text : undefined;
  } catch (err) {
    caps.logger.debug(`识别上下文构造失败，跳过: ${err instanceof Error ? err.message : err}`);
    return undefined;
  }
}
