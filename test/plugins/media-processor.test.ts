import { Buffer } from 'node:buffer';
import type { Logger } from '@aalis/core';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ASRService } from '../../packages/api-asr/src/index.js';
import { type ChatResponse, type LLMModel, llm, type ModelRef } from '../../packages/api-llm/src/index.js';
import type { MediaProcessor, TranscribeInput } from '../../packages/api-media/src/index.js';
import { App, definePlugin, provide, services } from '../../packages/core/src/index.js';
import mediaPlugin from '../../packages/plugin-media/src/index.js';
import { scanLLMProcessors } from '../../packages/plugin-media/src/llm-adapter.js';
import { setMediaRuntime } from '../../packages/plugin-media/src/runtime.js';
import type { MediaConfigResolved, MediaServiceCaps } from '../../packages/plugin-media/src/service.js';
import { MediaServiceImpl } from '../../packages/plugin-media/src/service.js';
import { type ConfigSchema, parseConfig } from '../../packages/schema-config/src/index.js';
import { defineTexts, type TextRef } from '../../packages/schema-i18n/src/index.js';
import type { IncomingMessage, MessageAttachment } from '../../packages/schema-message/src/index.js';
import { renderIn } from '../fixtures/host-language.js';
import { emptyMediaCaps, ref } from '../fixtures/service-ref.js';

// ════════════════════════════════════════════════════════════
// MediaService.pickProcessor — 模型选择
// 覆盖 issue 3：vision/audio 的 prefer 配置支持 ModelRef，能钉死「具体模型」而非只认提供者名；
// 匹配不到时确定性按 priority 回落（而非静默乱用）。无 LLM 提供者（llm.list() 为空）时只用外部注册的 processor。
// ════════════════════════════════════════════════════════════

const logger = { info: () => {}, debug: () => {}, warn: () => {} } as unknown as Logger;

function caps(over: Partial<MediaServiceCaps> = {}): MediaServiceCaps {
  return { ...emptyMediaCaps(logger), ...over };
}

const cfg = {
  recognitionTimeoutMs: 60_000,
  vision: { maxTokens: 300, think: false },
  audio: { maxTokens: 1024, think: true },
  video: { maxTokens: 300, think: false },
} as unknown as MediaConfigResolved;

function proc(name: string, priority: number): MediaProcessor {
  return { name, capabilities: ['vision'], priority };
}

function svc(): MediaServiceImpl {
  const s = new MediaServiceImpl(caps(), cfg);
  // processor.name 模拟 llm-adapter 生成的 `llm:<provider>/<model>#<cap>` 格式
  s.registerProcessor(proc('llm:@aalis/plugin-llm-openai:main/gpt-4o#vis', 10));
  s.registerProcessor(proc('llm:@aalis/plugin-llm-deepseek:main/deepseek-vl#vis', 20));
  return s;
}

describe('MediaService.pickProcessor（模型选择 / issue 3）', () => {
  it('ModelRef {provider,model} → 精确命中对应模型（钉死具体模型）', () => {
    const modelRef: ModelRef = { provider: '@aalis/plugin-llm-openai:main', model: 'gpt-4o' };
    expect(svc().pickProcessor('vision', modelRef)?.name).toBe('llm:@aalis/plugin-llm-openai:main/gpt-4o#vis');
  });

  it('ModelRef 仅 provider → 命中该 provider', () => {
    expect(svc().pickProcessor('vision', { provider: '@aalis/plugin-llm-deepseek:main' })?.name).toBe(
      'llm:@aalis/plugin-llm-deepseek:main/deepseek-vl#vis',
    );
  });

  it('ModelRef 仅 model → 按 model 命中', () => {
    expect(svc().pickProcessor('vision', { model: 'gpt-4o' })?.name).toBe(
      'llm:@aalis/plugin-llm-openai:main/gpt-4o#vis',
    );
  });

  it('提供者的实例 id 带 "#"（core 不禁这个字符）：ModelRef 照样精确命中', () => {
    const s = svc();
    s.registerProcessor(proc('llm:@aalis/plugin-llm-openai:a#b/gpt-4o#vis', 5));
    expect(s.pickProcessor('vision', { provider: '@aalis/plugin-llm-openai:a#b', model: 'gpt-4o' })?.name).toBe(
      'llm:@aalis/plugin-llm-openai:a#b/gpt-4o#vis',
    );
  });

  it('字符串 prefer → 按 processor name 精确命中（历史格式仍兼容）', () => {
    expect(svc().pickProcessor('vision', 'llm:@aalis/plugin-llm-openai:main/gpt-4o#vis')?.name).toBe(
      'llm:@aalis/plugin-llm-openai:main/gpt-4o#vis',
    );
  });

  it('无 prefer / 匹配不到 → 按 priority 确定性回落（不静默乱选）', () => {
    expect(svc().pickProcessor('vision', null)?.name).toBe('llm:@aalis/plugin-llm-deepseek:main/deepseek-vl#vis'); // 20>10
    expect(svc().pickProcessor('vision', { provider: 'nonexist' })?.name).toBe(
      'llm:@aalis/plugin-llm-deepseek:main/deepseek-vl#vis',
    );
  });

  it('无候选 processor → null', () => {
    const empty = new MediaServiceImpl(caps(), cfg);
    expect(empty.pickProcessor('vision', { model: 'gpt-4o' })).toBeNull();
  });
});

// ════════════════════════════════════════════════════════════
// 音频统一池：Whisper/ASR（核心 asr 服务桥接）与「音频 LLM」同池，
// pickProcessor('audio', prefer) 统一仲裁 → 保证「选到的后端真被调用」。
// ════════════════════════════════════════════════════════════

describe('MediaService 音频统一池（asr 桥 + 音频 LLM 一个池）', () => {
  const audioAtt = (data: string) => ({ kind: 'audio', data }) as unknown as MessageAttachment;

  function audioSvc(prefer?: string): MediaServiceImpl {
    // 一个 asr provider（whisper.cpp，pri 5）→ 被桥成 cap='audio' 的 processor
    const asrSvc: ASRService = {
      transcribe: async i => ({ text: `[whisper] ${i.attachment.data}` }),
    };
    const s = new MediaServiceImpl(
      caps({
        asr: ref([{ instance: asrSvc, contextId: '@aalis/plugin-asr-whisper-cpp', priority: 5, label: 'whisper.cpp' }]),
      }),
      { ...cfg, audio: { mode: 'enabled', prefer, maxTokens: 1024, think: true } } as unknown as MediaConfigResolved,
    );
    // 一个「音频 LLM」外部 processor（模拟 llm-adapter 对 audio cap 的包装，pri 1）
    s.registerProcessor({
      name: 'llm:@aalis/plugin-llm-ollama:main/gemma#aud',
      capabilities: ['audio'],
      priority: 1,
      transcribe: async i => ({
        text: `[llm] ${i.attachment.data}`,
        meta: { processor: 'llm:@aalis/plugin-llm-ollama:main/gemma#aud' },
      }),
    });
    return s;
  }

  it('listProcessors(audio) = 音频 LLM ∪ asr 桥（whisper 进同池）', () => {
    const names = audioSvc()
      .listProcessors('audio')
      .map(p => p.name);
    expect(names).toContain('asr:@aalis/plugin-asr-whisper-cpp');
    expect(names).toContain('llm:@aalis/plugin-llm-ollama:main/gemma#aud');
  });

  it('asr 桥 transcribe 转调 asr 服务，并盖上桥接器 processor 名（meta.processor）', async () => {
    const bridge = audioSvc()
      .listProcessors('audio')
      .find(p => p.name.startsWith('asr:'));
    const r = await bridge?.transcribe?.({ attachment: audioAtt('X') });
    expect(r?.text).toBe('[whisper] X');
    expect(r?.meta?.processor).toBe('asr:@aalis/plugin-asr-whisper-cpp');
  });

  it('prefer 钉死 whisper → transcribe() 真用 whisper（不是 LLM）', async () => {
    expect(await audioSvc('asr:@aalis/plugin-asr-whisper-cpp').transcribe(audioAtt('Y'))).toBe('[whisper] Y');
  });

  it('prefer 钉死 音频 LLM → transcribe() 真用 LLM（曾经的死代码现在通了）', async () => {
    expect(await audioSvc('llm:@aalis/plugin-llm-ollama:main/gemma#aud').transcribe(audioAtt('Z'))).toBe('[llm] Z');
  });

  it('无 prefer → 按 priority 确定性回落（whisper pri5 > llm pri1）', async () => {
    expect(await audioSvc().transcribe(audioAtt('W'))).toBe('[whisper] W');
  });

  it('真·scanLLMProcessors 路径：声明 audio 能力的 LLM 自动进池、带 transcribe、可被 prefer 钉中（非手搓）', () => {
    // 一个声明 audio 能力的真 LLM 服务（chat 被 transcribe 内部调用；本测只验「进池 + 选中」，不触发到 chat/ffmpeg）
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
      { ...cfg, audio: { mode: 'enabled', maxTokens: 1024, think: true } } as unknown as MediaConfigResolved,
    );
    const llmProc = s.listProcessors('audio').find(p => p.name.startsWith('llm:'));
    expect(llmProc).toBeDefined(); // scanLLMProcessors 确实把 audio LLM 包进了 audio 池
    expect(typeof llmProc?.transcribe).toBe('function'); // 真 proc 带 transcribe（曾经那段「死代码」的归宿）
    // 音频处理器不挂 describe（调用只会抛错），与 asr 桥接出的音频处理器同形
    expect(llmProc?.describe).toBeUndefined();
    // 下拉项 value = 此 name，pickProcessor 也按 name 命中 → 名字一致由同一 listProcessors 来源构造保证
    expect(s.pickProcessor('audio', llmProc?.name)?.name).toBe(llmProc?.name);
  });

  it('消息里的语音转写时带上消息所在的会话，供记账', async () => {
    const seen: TranscribeInput[] = [];
    const s = new MediaServiceImpl(caps(), {
      ...cfg,
      audio: { mode: 'enabled', maxTokens: 1024, think: true },
      contextHistory: { enabled: false, maxMessages: 0 },
    } as unknown as MediaConfigResolved);
    s.registerProcessor({
      name: 'fake-audio',
      capabilities: ['audio'],
      priority: 1,
      transcribe: async input => {
        seen.push(input);
        return { text: '你好' };
      },
    });
    await s.processMessage({
      content: '',
      sessionId: 's1',
      platform: 'test',
      attachments: [audioAtt('https://example.invalid/voice.amr')],
    } as IncomingMessage);
    expect(seen.map(input => input.sessionId)).toEqual(['s1']);
  });
});

// ════════════════════════════════════════════════════════════
// LLM processor 缓存跟随偏好切换：LLM processor 的 priority 恒为 0，vision.prefer 留空时
// pickProcessor 靠稳定排序取 llm.list() 的先后（偏好 > 优先级 > 位次）。缓存签名曾把条目
// 排序后拼接，偏好一换签名不变、缓存不重建，自动选择停在旧模型上。
// llm.list() 取自真 App 容器 + services.prefer，不手搓顺序。
// ════════════════════════════════════════════════════════════

describe('MediaService LLM processor 缓存跟随 llm 偏好切换', () => {
  const llmProvider = (name: string) =>
    definePlugin({
      name,
      uses: { provide },
      apply(c) {
        c.provide.use(llm, {
          id: name,
          providerId: name,
          contextLength: 8192,
          capabilities: ['vision'],
          chat: async () => ({ content: '' }),
        } as unknown as LLMModel);
      },
    });

  it('偏好切到 B 后，prefer 留空的自动选择跟着换到 B', async () => {
    const app = new App({ logLevel: 'error' });
    try {
      await app.plugin(llmProvider('zz-llm-a'));
      await app.plugin(llmProvider('zz-llm-b'));
      const host = app.bind({ llm, services });
      const s = new MediaServiceImpl(caps({ llm: host.llm }), cfg);
      // 同优先级按位次，A 在前；这一次调用同时建起缓存
      expect(s.pickProcessor('vision')?.name).toBe('llm:zz-llm-a#vision');
      host.services.use.prefer(llm, 'zz-llm-b');
      expect(host.llm.list()[0]?.id, '前提：容器已按偏好把 B 排到最前').toBe('zz-llm-b');
      expect(s.pickProcessor('vision')?.name).toBe('llm:zz-llm-b#vision');
    } finally {
      await app.stop();
    }
  });
});

// ════════════════════════════════════════════════════════════
// 识图与转写的输出上限只防失控：默认 2048，明显高于提示词要的长度。模型因上限停下（finishReason 'length'）时，描述与转写
// 末尾标出「已在长度上限处截断」，不重试、不按字数再截；正常结束的不带。识别模型是替身，不连模型服务；转写的音频经内存里的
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

/** 一段最短的 WAV（文件头齐全），转写时原样交给模型 */
const WAV_DATA_URL = `data:audio/wav;base64,${Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.alloc(4),
  Buffer.from('WAVE'),
  Buffer.alloc(8),
]).toString('base64')}`;

/** 识图的输入：data URL 原样交给模型，不用取 */
const IMAGE_DATA_URL = 'data:image/png;base64,AAAA';

describe('LLM 识别在长度上限处停下', () => {
  const CUT_OFF = '半截描述（已在长度上限处截断）';
  const OPTS = { vision: { maxTokens: 2048 }, audio: { maxTokens: 2048 } };

  function processor(
    cap: 'vision' | 'audio',
    finishReason: ChatResponse['finishReason'],
    content = ' 半截描述 ',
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
        signal: new AbortController().signal,
      },
      OPTS,
    )[0];
    if (!found) throw new Error('没有包出识别处理器');
    return found;
  }

  beforeAll(stubMediaRuntime);

  it.each([
    ['length', CUT_OFF],
    ['stop', '半截描述'],
    [undefined, '半截描述'],
  ] as const)('识图：结束原因 %s → %s', async (finishReason, expected) => {
    const r = await processor('vision', finishReason).describe?.({
      attachments: [{ kind: 'image', data: IMAGE_DATA_URL }],
      mode: 'single',
    });
    expect(r?.descriptions[0]).toBe(expected);
  });

  it.each([
    ['length', CUT_OFF],
    ['stop', '半截描述'],
  ] as const)('转写：结束原因 %s → %s', async (finishReason, expected) => {
    const r = await processor('audio', finishReason).transcribe?.({
      attachment: { kind: 'audio', data: WAV_DATA_URL },
    });
    expect(r?.text).toBe(expected);
  });

  it('在上限处停下、正文为空：不加标记，仍是空的识别结果', async () => {
    const described = await processor('vision', 'length', '  ').describe?.({
      attachments: [{ kind: 'image', data: IMAGE_DATA_URL }],
      mode: 'single',
    });
    const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(8)]);
    const transcribed = await processor('audio', 'length', '').transcribe?.({
      attachment: { kind: 'audio', data: `data:audio/wav;base64,${wav.toString('base64')}` },
    });
    expect(described?.descriptions[0]).toBe('');
    expect(transcribed?.text).toBe('');
  });

  it('配置默认：vision.maxTokens 与 audio.maxTokens 都是 2048', () => {
    const parsed = parseConfig(mediaPlugin.configSchema as ConfigSchema, {}) as {
      vision: { maxTokens: number };
      audio: { maxTokens: number };
    };
    expect([parsed.vision.maxTokens, parsed.audio.maxTokens]).toEqual([2048, 2048]);
  });
});

describe('LLM 识别的思考档位', () => {
  beforeAll(stubMediaRuntime);

  /** 包一个会思考的识别模型（后台调用档位故意不是最浅的一档），按 think 开关识图或转写一次，交回请求带的档位 */
  async function thinkOf(cap: 'vision' | 'audio', think: boolean): Promise<Array<string | undefined>> {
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
        signal: new AbortController().signal,
      },
      { vision: { maxTokens: 2048, think }, audio: { maxTokens: 2048, think } },
    );
    if (cap === 'vision') {
      await found?.describe?.({ attachments: [{ kind: 'image', data: IMAGE_DATA_URL }], mode: 'single' });
    } else {
      await found?.transcribe?.({ attachment: { kind: 'audio', data: WAV_DATA_URL } });
    }
    return thinks;
  }

  it('看图与转写：思考关着带模型的后台调用档位，开着不带档位（按模型的默认档）', async () => {
    for (const cap of ['vision', 'audio'] as const) {
      expect(await thinkOf(cap, false), cap).toEqual(['low']);
      expect(await thinkOf(cap, true), cap).toEqual([undefined]);
    }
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
        signal: new AbortController().signal,
      },
      { vision: { maxTokens: 2048 }, audio: { maxTokens: 2048 } },
    );
    expect(shown(vision?.displayName)).toEqual(['第三方模型 (vision)', 'Third-party model (vision)']);
  });

  it('转写处理器（asr 桥）：同上', () => {
    const asrSvc: ASRService = { transcribe: async () => ({ text: '' }) };
    const s = new MediaServiceImpl(
      caps({ asr: ref([{ instance: asrSvc, contextId: 'zz-third/ears', label: third('label') }]) }),
      cfg,
    );
    const [asr] = s.listProcessors('audio');
    expect(shown(asr?.displayName)).toEqual(['Whisper/ASR · 第三方模型', 'Whisper/ASR · Third-party model']);
  });
});
