import { Buffer } from 'node:buffer';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { ASRService } from '../../packages/api-asr/src/index.js';
import { type ChatModelRequest, type ChatResponse, type LLMModel, llm } from '../../packages/api-llm/src/index.js';
import type { MediaCapability } from '../../packages/api-media/src/index.js';
import { App, definePlugin, provide, services } from '../../packages/core/src/index.js';
import {
  type MediaProcessor,
  scanLLMProcessors,
  type TranscribeInput,
} from '../../packages/plugin-media/src/llm-adapter.js';
import { getMediaRuntime, setMediaRuntime } from '../../packages/plugin-media/src/runtime.js';
import type { MediaConfigResolved, MediaServiceCaps } from '../../packages/plugin-media/src/service.js';
import { MediaServiceImpl } from '../../packages/plugin-media/src/service.js';
import { defineTexts, type TextRef } from '../../packages/schema-i18n/src/index.js';
import type { IncomingMessage, MessageAttachment } from '../../packages/schema-message/src/index.js';
import { sizedPng } from '../fixtures/file-heads.js';
import { renderIn } from '../fixtures/host-language.js';
import { emptyMediaCaps, PNG_DATA_URL, ref, visionConfig, visionLLM } from '../fixtures/service-ref.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// MediaService 的处理器池：音频按 audio.prefer（processor.name）挑，没给或不在时按 priority 确定性回落；识图不经这里挑（只用
// 配置里选的识图模型，见 media-vision-mode）
// ════════════════════════════════════════════════════════════

const logger = silentLogger();
/** 直接调处理器的转写时交的中止信号（处理器的转写必收调用方的信号） */
const signal = new AbortController().signal;

function caps(over: Partial<MediaServiceCaps> = {}): MediaServiceCaps {
  return { ...emptyMediaCaps(logger), ...over };
}

const cfg = {
  recognitionTimeoutMs: 60_000,
  vision: { maxTokens: 300 },
  audio: { maxTokens: 1024 },
  video: {},
} as unknown as MediaConfigResolved;

// ════════════════════════════════════════════════════════════
// 音频统一池：转写结果能区分实际调用的是 ASR 桥接还是音频模型。
// ════════════════════════════════════════════════════════════

describe('MediaService 音频统一池（asr 桥 + 音频 LLM 一个池）', () => {
  const audioAtt = (data: string) => ({ kind: 'audio', data }) as unknown as MessageAttachment;
  /** 音频 LLM 包成的处理器名 */
  const AUDIO_LLM = 'llm:@aalis/plugin-llm-ollama:main/gemma#audio';

  beforeAll(stubMediaRuntime);

  function audioSvc(prefer?: string): MediaServiceImpl {
    // 一个 asr provider（whisper.cpp，pri 5）→ 被桥成 cap='audio' 的 processor
    const asrSvc: ASRService = {
      model: 'm',
      transcribe: async i => ({ text: `[whisper] ${i.attachment.data}` }),
    };
    // 一个声明 audio 能力的模型（llm-adapter 包成的处理器不带 priority，按 0 排）：转写交回 [llm]
    const audioLLM = { id: 'gemma', capabilities: ['audio'], chat: async () => ({ content: '[llm] 转写' }) };
    return new MediaServiceImpl(
      caps({
        asr: ref([{ instance: asrSvc, contextId: '@aalis/plugin-asr-whisper-cpp', priority: 5, label: 'whisper.cpp' }]),
        llm: ref([{ instance: audioLLM as unknown as LLMModel, contextId: '@aalis/plugin-llm-ollama:main/gemma' }]),
      }),
      { ...cfg, audio: { mode: 'enabled', prefer, maxTokens: 1024 } } as unknown as MediaConfigResolved,
    );
  }

  it('listProcessors(audio) = 音频 LLM ∪ asr 桥（whisper 进同池）', () => {
    const names = audioSvc()
      .listProcessors('audio')
      .map(p => p.name);
    expect(names).toContain('asr:@aalis/plugin-asr-whisper-cpp');
    expect(names).toContain(AUDIO_LLM);
  });

  it('asr 桥 transcribe 转调 asr 服务：来源先读成内联数据，类型按文件头写，认不出的写 octet-stream；内联的带 MIME 参数、大小写不同的也一样', async () => {
    const wav = Buffer.from(WAV_DATA_URL.slice(WAV_DATA_URL.indexOf(',') + 1), 'base64');
    const { storage } = getMediaRuntime();
    await storage.writeFile('attachments:/s/a.bin', wav);
    await storage.writeFile('attachments:/s/b.wav', Buffer.from('zz'));
    const bridge = audioSvc()
      .listProcessors('audio')
      .find(p => p.name.startsWith('asr:'));
    const heard = (data: string) => bridge?.transcribe?.({ attachment: audioAtt(data), signal });
    expect(await heard('attachments:/s/a.bin')).toBe(`[whisper] ${WAV_DATA_URL}`);
    expect(await heard('attachments:/s/b.wav')).toBe('[whisper] data:application/octet-stream;base64,eno=');
    expect(await heard('data:audio/x-zz;base64,eno=')).toBe('[whisper] data:application/octet-stream;base64,eno=');
    const [, wavBase64] = WAV_DATA_URL.split(',');
    expect(await heard(`DATA:audio/ogg;codecs=opus;base64,${wavBase64}`)).toBe(`[whisper] ${WAV_DATA_URL}`);
  });

  it('asr 桥下载音频途中中止：抛中止原因，不当成没取到', async () => {
    getMediaRuntime().network = { fetchUntrusted: async () => new Response(null, { status: 404 }) } as never;
    const bridge = audioSvc()
      .listProcessors('audio')
      .find(p => p.name.startsWith('asr:'));
    const stopped = AbortSignal.abort(new Error('停下了'));
    const work = bridge?.transcribe?.({ attachment: audioAtt('https://example.invalid/a.wav'), signal: stopped });
    await expect(work).rejects.toBe(stopped.reason);
  });

  it('prefer 钉死 whisper → transcribe() 真用 whisper（不是 LLM）', async () => {
    expect(await audioSvc('asr:@aalis/plugin-asr-whisper-cpp').transcribe(audioAtt(WAV_DATA_URL))).toBe(
      `[whisper] ${WAV_DATA_URL}`,
    );
  });

  it('prefer 钉死 音频 LLM → transcribe() 真用 LLM', async () => {
    expect(await audioSvc(AUDIO_LLM).transcribe(audioAtt(WAV_DATA_URL))).toBe('[llm] 转写');
  });

  it('无 prefer → 按 priority 确定性回落（whisper pri5 > llm pri0）', async () => {
    expect(await audioSvc().transcribe(audioAtt(WAV_DATA_URL))).toBe(`[whisper] ${WAV_DATA_URL}`);
  });

  it('声明 audio 能力的模型自动进入音频池，只提供转写', () => {
    const audioLLM = {
      id: 'gemma:e4b',
      capabilities: ['audio'],
      chat: async () => ({ content: '' }),
    } as unknown as LLMModel;
    const s = new MediaServiceImpl(
      caps({
        llm: ref([
          { instance: audioLLM, contextId: '@aalis/plugin-llm-ollama:main/gemma', priority: 0, label: 'ollama' },
        ]),
      }),
      { ...cfg, audio: { mode: 'enabled', maxTokens: 1024 } } as unknown as MediaConfigResolved,
    );
    const llmProc = s.listProcessors('audio').find(p => p.name.startsWith('llm:'));
    expect(llmProc).toBeDefined();
    expect(typeof llmProc?.transcribe).toBe('function');
    // 音频处理器不挂 describe（调用只会抛错），与 asr 桥接出的音频处理器同形
    expect(llmProc?.describe).toBeUndefined();
  });

  it('消息里的语音转写时带上消息所在的会话，供记账', async () => {
    const seen: TranscribeInput[] = [];
    const ear: ASRService = {
      model: 'm',
      transcribe: async (input: TranscribeInput) => {
        seen.push(input);
        return { text: '你好' };
      },
    };
    const s = new MediaServiceImpl(caps({ asr: ref([{ instance: ear, contextId: 'fake-audio' }]) }), {
      ...cfg,
      audio: { mode: 'enabled', maxTokens: 1024 },
      contextHistory: { enabled: false, maxMessages: 0 },
    } as unknown as MediaConfigResolved);
    await s.processMessage({
      content: '',
      sessionId: 's1',
      platform: 'test',
      attachments: [{ ...audioAtt(wavDataUrl('记账')), name: 'a.wav' }],
    } as IncomingMessage);
    expect(seen.map(input => input.sessionId)).toEqual(['s1']);
    expect(seen[0].attachment).toEqual({ kind: 'audio', name: 'a.wav', data: wavDataUrl('记账') });
  });

  it('开着识别上下文：能听语音的模型转写时带上这条消息的语境，没有可写的语境时不带', async () => {
    const seen: string[] = [];
    const ear = visionLLM(
      'zz/ear',
      req => {
        seen.push(String(req.messages[0].content));
        return '你好';
      },
      ['audio'],
    );
    const s = new MediaServiceImpl(caps({ llm: ref([ear]) }), {
      ...cfg,
      audio: { mode: 'enabled', maxTokens: 1024 },
      contextHistory: { enabled: true, maxMessages: 0 },
    } as unknown as MediaConfigResolved);
    const voice = (content: string) =>
      ({
        content,
        sessionId: 's1',
        platform: 'test',
        attachments: [audioAtt(wavDataUrl('语境'))],
      }) as IncomingMessage;
    await s.processMessage(voice('听这个'));
    await s.processMessage(voice(''));
    expect(seen.map(prompt => prompt.split('上下文/最近对话：\n')[1])).toEqual(['当前消息：听这个', undefined]);
  });
});

// ════════════════════════════════════════════════════════════
// 音频模型的优先级相同时，自动选择按 llm.list() 给出的偏好与位次排序。
// ════════════════════════════════════════════════════════════

describe('音频处理器的自动选择跟随模型偏好切换', () => {
  const llmProvider = (name: string) =>
    definePlugin({
      name,
      uses: { provide },
      apply(c) {
        c.provide.use(llm, {
          id: name,
          providerId: name,
          contextLength: 8192,
          capabilities: ['audio'],
          chat: async () => ({ content: name }),
        } as unknown as LLMModel);
      },
    });

  it('偏好切到 B 后，prefer 留空的自动选择跟着换到 B', async () => {
    stubMediaRuntime();
    const voice: MessageAttachment = { kind: 'audio', data: WAV_DATA_URL };
    const app = new App({ logger: silentLogger() });
    try {
      await app.plugins.register(llmProvider('zz-llm-a'));
      await app.plugins.register(llmProvider('zz-llm-b'));
      const host = app.bind({ llm, services });
      const s = new MediaServiceImpl(caps({ llm: host.llm }), { ...cfg, audio: { mode: 'enabled' } });
      // 同优先级按位次，A 在前
      expect(await s.transcribe(voice)).toBe('zz-llm-a');
      host.services.use.prefer(llm, 'zz-llm-b');
      expect(host.llm.list()[0]?.id, '前提：容器已按偏好把 B 排到最前').toBe('zz-llm-b');
      expect(await s.transcribe(voice)).toBe('zz-llm-b');
    } finally {
      await app.stop();
    }
  });
});

// ════════════════════════════════════════════════════════════
// 识图与转写在输出上限处停下（finishReason 'length'；上限不填时是模型自己的，见 media-output-cap）时，描述与转写
// 末尾标出「已在长度上限处截断」，被服务商的内容审查拦在半路（'content_filter'）的写明是审查截断；不重试、不按字数再截，
// 正常结束的不带。识别模型是替身，不连模型服务；转写的音频经内存里的
// 存储与临时目录物化
// ════════════════════════════════════════════════════════════

/** 识别处理器读写临时文件用的运行时：内存里的存储，临时目录是假的 */
function stubMediaRuntime(): void {
  const files = new Map<string, Uint8Array>();
  setMediaRuntime({
    proc: { makeTempDir: async () => ({ path: '/zz-tmp', uri: 'tmp:/zz', cleanup: async () => {} }) } as never,
    storage: {
      writeFile: async (uri: string, data: Uint8Array) => void files.set(uri, data),
      readFile: async (uri: string) => files.get(uri),
    } as never,
    network: {} as never,
  });
}

/** 一段最短的 WAV（文件头齐全），转写时原样交给模型；seed 不同的内容不同 */
const wavDataUrl = (seed: string) =>
  `data:audio/wav;base64,${Buffer.concat([
    Buffer.from('RIFF'),
    Buffer.alloc(4),
    Buffer.from('WAVE'),
    Buffer.alloc(8),
    Buffer.from(seed),
  ]).toString('base64')}`;
const WAV_DATA_URL = wavDataUrl('');

describe('LLM 识别没写完就停下', () => {
  const CUT_OFF = '半截描述（已在长度上限处截断）';
  const FILTERED_OFF = '半截描述（已被服务商的内容审查截断）';
  const OPTS = { vision: { maxTokens: 2048 }, audio: { maxTokens: 2048 } };

  function processor(
    cap: MediaCapability,
    finishReason: ChatResponse['finishReason'],
    content: string | null = ' 半截描述 ',
  ): MediaProcessor {
    const model = {
      id: 'zz-model',
      capabilities: [cap],
      chat: async () => ({ content, finishReason }),
    } as unknown as LLMModel;
    const found = scanLLMProcessors(
      {
        llm: ref([{ instance: model, contextId: 'zz-provider/zz-model', priority: 0 }]),
        logger,
      },
      OPTS,
    )[0];
    if (!found) throw new Error('没有包出识别处理器');
    return found;
  }

  beforeAll(stubMediaRuntime);

  it('识图和转写处理器接收带参数的内联媒体', async () => {
    const image = PNG_DATA_URL.replace(';base64', ';name=a.png;base64');
    const audio = WAV_DATA_URL.replace(';base64', ';name=a.wav;base64');
    expect(await processor('vision', 'stop').describe?.({ images: [image] })).toBe('半截描述');
    expect(await processor('audio', 'stop').transcribe?.({ attachment: { kind: 'audio', data: audio }, signal })).toBe(
      '半截描述',
    );
  });

  it.each([
    ['length', CUT_OFF],
    ['content_filter', FILTERED_OFF],
    ['stop', '半截描述'],
    [undefined, '半截描述'],
  ] as const)('识图：结束原因 %s → %s', async (finishReason, expected) => {
    expect(await processor('vision', finishReason).describe?.({ images: [PNG_DATA_URL] })).toBe(expected);
  });

  it.each([
    ['length', CUT_OFF],
    ['content_filter', FILTERED_OFF],
    ['stop', '半截描述'],
  ] as const)('转写：结束原因 %s → %s', async (finishReason, expected) => {
    const text = await processor('audio', finishReason).transcribe?.({
      attachment: { kind: 'audio', data: WAV_DATA_URL },
      signal,
    });
    expect(text).toBe(expected);
  });

  it('在上限处停下、正文为空：不加标记，仍是空的识别结果', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const info = vi.spyOn(logger, 'info');
    const described = await processor('vision', 'length', '  ').describe?.({ images: [PNG_DATA_URL] });
    const transcribed = await processor('audio', 'length', null).transcribe?.({
      attachment: { kind: 'audio', data: WAV_DATA_URL },
      signal,
    });
    expect(described).toBe('');
    expect(transcribed).toBe('');
    expect(info).toHaveBeenCalledWith(expect.stringContaining('raw=2字 trim=0字'));
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[audio.transcribe]'));
    warn.mockRestore();
    info.mockRestore();
  });
});

describe('LLM 识别的思考档位', () => {
  beforeAll(stubMediaRuntime);

  /** 包一个会思考的识别模型（后台调用档位故意不是最浅的一档），识图或转写一次，交回请求带的档位 */
  async function thinkOf(cap: MediaCapability): Promise<Array<string | undefined>> {
    const thinks: Array<string | undefined> = [];
    const model = {
      id: 'zz-model',
      capabilities: [cap],
      thinking: {
        levels: [
          { id: 'off', label: '关' },
          { id: 'low', label: '低' },
          { id: 'high', label: '高' },
        ],
        default: 'high',
        background: 'low',
      },
      chat: async (request: { think?: string }) => {
        thinks.push(request.think);
        return { content: '<识别结果>', finishReason: 'stop' };
      },
    } as unknown as LLMModel;
    const [found] = scanLLMProcessors(
      {
        llm: ref([{ instance: model, contextId: 'zz-provider/zz-model', priority: 0 }]),
        logger,
      },
      { vision: { maxTokens: 2048 }, audio: { maxTokens: 2048 } },
    );
    if (cap === 'vision') {
      await found?.describe?.({ images: [PNG_DATA_URL] });
    } else {
      await found?.transcribe?.({ attachment: { kind: 'audio', data: WAV_DATA_URL }, signal });
    }
    return thinks;
  }

  it('看图与转写都是后台调用：带模型的后台调用档位', async () => {
    for (const cap of ['vision', 'audio'] as const) expect(await thinkOf(cap), cap).toEqual(['low']);
  });
});

describe('处理器的显示名', () => {
  /** 第三方提供者交来的称呼是文字对象 */
  const third = defineTexts({
    ns: '@zz/third-provider',
    language: 'zh-CN',
    source: { label: '第三方模型' },
    locales: { en: { label: 'Third-party model' } },
  });
  const shown = (name: string | TextRef | undefined) => [renderIn(name, 'zh-CN'), renderIn(name, 'en')];

  it('识图处理器：提供者的称呼是文字对象时按读者的语言写出它，不成 [object Object]', () => {
    const model = { capabilities: ['vision'], chat: async () => ({ content: '', finishReason: 'stop' }) };
    const [vision] = scanLLMProcessors(
      {
        llm: ref([{ instance: model as unknown as LLMModel, contextId: 'zz-third/eyes', label: third('label') }]),
        logger,
      },
      { vision: { maxTokens: 2048 }, audio: { maxTokens: 2048 } },
    );
    expect(shown(vision?.displayName)).toEqual(['第三方模型 (vision)', 'Third-party model (vision)']);
  });

  it('转写处理器（asr 桥）：同上', () => {
    const asrSvc: ASRService = { model: 'm', transcribe: async () => ({ text: '' }) };
    const s = new MediaServiceImpl(
      caps({ asr: ref([{ instance: asrSvc, contextId: 'zz-third/ears', label: third('label') }]) }),
      cfg,
    );
    const [asr] = s.listProcessors('audio');
    expect(shown(asr?.displayName)).toEqual(['Whisper/ASR：第三方模型', 'Whisper/ASR: Third-party model']);
  });
});

it('识图一次请求交回一段描述：一张用单图提示词，多张合并、用多图提示词', async () => {
  const images = [1, 2].map(width => `data:image/png;base64,${Buffer.from(sizedPng(width, 1)).toString('base64')}`);
  const chat = vi.fn(async ({ messages }: ChatModelRequest) => ({
    content: messages[0].images!.map(data => (data === images[0] ? '窄图' : '宽图')).join('和'),
  }));
  const model = { id: 'eye', capabilities: ['vision'], chat } as unknown as LLMModel;
  const svc = new MediaServiceImpl(
    caps({ llm: ref([{ instance: model, contextId: 'p/eye' }]) }),
    visionConfig({ prompt: '单张', batchPrompt: '多张' }),
  );
  const processor = svc.listProcessors('vision')[0];
  expect(await processor.describe!({ images: [images[0]] })).toBe('窄图');
  expect(await processor.describe!({ images })).toBe('窄图和宽图');
  expect(chat.mock.calls.map(([req]) => req.messages[0])).toEqual(
    [[images[0]], images].map(images => ({
      role: 'user',
      images,
      content: images.length > 1 ? '多张' : '单张',
    })),
  );
});
