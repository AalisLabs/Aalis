import { createHash } from 'node:crypto';
import type { ASRService } from '../../packages/api-asr/src/index.js';

import type { Events } from '../../packages/api-events/src/index.js';
import type { ChatModelRequest, LLMModel, ModelRef } from '../../packages/api-llm/src/index.js';
import { type SessionAttachmentsService, sessionAttachmentsUri } from '../../packages/api-media/src/index.js';
import type { BoundStorage } from '../../packages/api-storage/src/index.js';
import type { LifecycleCap, Logger, ServiceSelection, ServiceView } from '../../packages/core/src/index.js';
import { DescriptionCache } from '../../packages/plugin-media/src/cache.js';
import type { TranscribeInput } from '../../packages/plugin-media/src/llm-adapter.js';
import { getMediaRuntime, setMediaRuntime } from '../../packages/plugin-media/src/runtime.js';
import type { MediaConfigResolved, MediaServiceCaps, VisionSettings } from '../../packages/plugin-media/src/service.js';
import { detectMediaFormat } from '../../packages/util-file-signature/src/index.js';
import { memoryStorage } from './memory-files.js';
import { webStream } from './web-stream.js';

/** 缺席的业务句柄：访问成员即抛错，与真实句柄选不到提供者时一样（then 不转发，可以 await） */
function absent<P>(): P {
  return new Proxy(
    {},
    {
      get: (_, key) => {
        if (key === 'then' || typeof key === 'symbol') return undefined;
        throw Object.assign(new Error('无提供者'), { name: 'ServiceUnavailableError' });
      },
    },
  ) as P;
}

/** 选择层桩：entries 里第一家是选中的那一家，业务句柄就是实例本身；不传即无提供者 */
export function ref<P>(
  entries: (Omit<ServiceView<P>, 'priority'> & { priority?: number })[] = [],
): ServiceSelection<P> {
  return {
    list: () =>
      entries.map((e, i) => ({
        id: e.contextId,
        label: e.label,
        priority: e.priority ?? 0,
        selected: i === 0,
        use: e.instance,
      })),
    use: entries[0]?.instance ?? absent<P>(),
    present: entries.length > 0,
    follow: () => () => {},
    watch: () => () => {},
  };
}

/**
 * 会话附件服务的替身：只有 write，地址是 `attachments:/<会话目录>/<种类>.<内容哈希>.<扩展名>`（扩展名按文件头认，认不出是
 * bin），内容写进媒体运行时的存储（用例经 setMediaRuntime 换的那一份），写失败原样抛出
 */
function mediaRuntimeAttachments(): SessionAttachmentsService {
  return {
    async write(sessionId, file) {
      const hash = createHash('sha256').update(file.bytes).digest('hex').slice(0, 16);
      const uri = `${sessionAttachmentsUri(sessionId)}/${file.kind}.${hash}.${detectMediaFormat(file.bytes)?.ext ?? 'bin'}`;
      await getMediaRuntime().storage.writeFile(uri, Buffer.from(file.bytes));
      return uri;
    },
  } as Partial<SessionAttachmentsService> as SessionAttachmentsService;
}

/**
 * MediaServiceImpl 的能力桩：模型、语音识别与记忆没有提供者；事件只收下发出的、不转给谁；激活一直不中止；会话附件是
 * {@link mediaRuntimeAttachments}；看图方式是自动、两个识图模型都没选
 */
export function emptyMediaCaps(logger: Logger): MediaServiceCaps {
  return {
    logger: fixedRef(logger),
    llm: ref(),
    asr: ref(),
    memory: ref(),
    lifecycle: fixedRef({ signal: new AbortController().signal } as LifecycleCap),
    events: fixedRef({ emit: async () => {} } as unknown as Events),
    attachments: fixedRef(mediaRuntimeAttachments()),
    descriptions: new DescriptionCache(logger),
    visionSettings: () => ({ visionMode: 'auto' }),
  };
}

/** 按来源写、查一份描述缓存；定得出内容哈希的来源之外也收哈希本身 */
export function describedBy(cache: DescriptionCache) {
  const at = (source: string) => cache.hashOf(source) ?? source;
  return {
    remember: (by: string, source: string, text: string, contextSession?: string, variant?: string) =>
      cache.remember({ by, contextSession, variant }, at(source), text),
    lookup: (by: string, source: string, contextSession?: string, variant?: string) =>
      cache.lookup({ by, contextSession, variant }, at(source)) ?? null,
  };
}

/** 媒体服务用的那一份描述缓存 */
export const descriptionsOf = (svc: unknown): DescriptionCache => (svc as { caps: MediaServiceCaps }).caps.descriptions;

/** `<提供者>/<模型>` 拆成模型引用 */
export function modelRef(id: string): ModelRef {
  const cut = id.indexOf('/');
  return { provider: id.slice(0, cut), model: id.slice(cut + 1) };
}

/**
 * 识图模型替身：条目 id 是 `<提供者>/<模型>`，默认登记了看图能力；chat 交回 reply 按请求给的话（识图时请求的第一条消息带着图）
 */
export function visionLLM(
  id: string,
  reply: (req: ChatModelRequest) => string | Promise<string>,
  capabilities: string[] = ['vision'],
): Omit<ServiceView<LLMModel>, 'priority'> {
  const model = { id, capabilities, chat: async (req: ChatModelRequest) => ({ content: await reply(req) }) };
  return { contextId: id, instance: model as unknown as LLMModel };
}

export function visionConfig(vision: Partial<MediaConfigResolved['vision']> = {}): MediaConfigResolved {
  return {
    recognitionTimeoutMs: 60_000,
    vision: { recognizeOnArrival: true, background: true, maxTokens: 300, ...vision },
    audio: { mode: 'disabled' },
    video: { mode: 'disabled', maxFrames: 1, framePrefix: '', audioTrackPrefix: '' },
    animatedImage: { maxFrames: 4 },
    contextHistory: { enabled: false, maxMessages: 0 },
  };
}

/**
 * 有识图模型的能力桩：models 是模型服务里的各个条目，settings 是看图设置（不给时看图方式自动、识图模型选第一个条目）
 */
export function visionMediaCaps(
  logger: Logger,
  models: Omit<ServiceView<LLMModel>, 'priority'>[],
  settings: Partial<VisionSettings> | ((sessionId?: string) => Partial<VisionSettings>) = {},
): MediaServiceCaps {
  const fallback = models[0] && modelRef(models[0].contextId);
  return {
    ...emptyMediaCaps(logger),
    llm: ref(models),
    visionSettings: sessionId => ({
      visionMode: 'auto',
      visionModel: fallback,
      ...(typeof settings === 'function' ? settings(sessionId) : settings),
    }),
  };
}

/** 只有一家（或缺席）的选择层 */
export function fixedRef<P>(current: P | undefined): ServiceSelection<P> {
  return ref(current === undefined ? [] : [{ instance: current, contextId: 'fixed' }]);
}

/** 一张最小的 PNG（签名与 IHDR 块头）：按文件头认得出是 PNG */
export const PNG_BYTES = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
export const PNG_DATA_URL = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;

/**
 * 媒体运行时：存储里的每个地址各是一张图，读出来是 {@link PNG_BYTES} 接地址本身（识图模型替身取图要读得出字节，描述缓存按内容认
 * 图），写入的地址记进 written；不跑子进程、不取网址
 */
export function pngMediaRuntime(written: string[] = []): string[] {
  const readFile = async (uri: string) => Buffer.concat([PNG_BYTES, Buffer.from(uri)]);
  setMediaRuntime({
    proc: {} as never,
    storage: {
      readFile,
      createReadStream: async (uri: string) => ({ stream: webStream([await readFile(uri)]) }),
      writeFile: async (uri: string) => void written.push(uri),
    } as never,
    network: {} as never,
  });
  return written;
}

/**
 * 识别替身的能力桩：see 给了时有识图模型 `p/eye`（看图方式自动、识图模型选它），按 see 回描述；hear 给了时有语音识别，按
 * hear 回转写。取图要读得出字节：存储地址的图配 {@link pngMediaRuntime}
 */
export function recognitionCaps(
  logger: Logger,
  { see, hear }: { see?: () => string | Promise<string>; hear?: (input: TranscribeInput) => string | Promise<string> },
): MediaServiceCaps {
  const ear: ASRService | undefined = hear && {
    model: 'm',
    transcribe: async (input: TranscribeInput) => ({ text: await hear(input) }),
  };
  return {
    ...visionMediaCaps(logger, see ? [visionLLM('p/eye', see)] : []),
    ...(ear ? { asr: ref([{ instance: ear, contextId: 'fake-audio' }]) } : {}),
  };
}

export function frameProcess(inputs?: string[]) {
  return {
    makeTempDir: async () => ({ path: '/virtual', uri: 'tmp:/virtual', cleanup: async () => {} }),
    execFile: async (cmd: string, args: string[]) => {
      if (cmd === 'ffprobe') inputs?.push(args.at(-1)!);
      return { stdout: '1' };
    },
  } as never;
}

export function videoFiles() {
  const files = new Map<string, Uint8Array>([['tmp:/virtual/audio.mp3', Buffer.alloc(256)]]);
  files.set('tmp:/virtual/frame_0001.png', PNG_BYTES);
  setMediaRuntime({ storage: memoryStorage(files) as BoundStorage, proc: frameProcess(), network: {} as never });
  return files;
}
