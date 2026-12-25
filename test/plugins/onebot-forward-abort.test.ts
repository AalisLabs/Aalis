import { describe, expect, it, vi } from 'vitest';
import type { I18nService } from '../../packages/api-i18n/src/index.js';
import type { ChatModelRequest, LLMModel } from '../../packages/api-llm/src/index.js';
import type { MediaService } from '../../packages/api-media/src/index.js';
import type { MemoryService } from '../../packages/api-memory/src/index.js';
import type { ProcessService } from '../../packages/api-process/src/index.js';
import type { StorageService } from '../../packages/api-storage/src/index.js';
import type { Logger } from '../../packages/core/src/index.js';
import { createForwardExpander, type ForwardConfig } from '../../packages/plugin-adapter-onebot/src/forward-expand.js';
import { noForwardMedia } from '../fixtures/forward-store.js';
import { noNetwork } from '../fixtures/no-network.js';
import { fixedRef } from '../fixtures/service-ref.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// 合并转发展开途中适配器停用：转发里图片、语音、视频的识别与摘要的模型调用都收到展开器的中止信号（本插件这次激活的），
// 随之停下；这一段转发留占位交回（别的段不受影响），不按识别失败写进展开、不记告警，也不把半截的展开记进缓存。
// 到了媒体服务的识别上限：三种媒体的识别收到的信号同样断开，按识别失败写进展开、各记一条识别超时，这一段照常交出、进缓存。
// 识别与摘要的替身默认等到中止时拒绝，也可在中止后交回结果。媒体都取不到、不落盘，直接拿原始地址识别。
// ════════════════════════════════════════════════════════════

const node = (content: unknown[]) => ({ type: 'node', data: { nickname: '甲', user_id: '1', content } });

const IMAGE = { type: 'image', data: { url: 'https://example.invalid/a.png' } };
const MEDIA_NODES = [
  node([
    IMAGE,
    { type: 'record', data: { url: 'https://example.invalid/a.amr' } },
    { type: 'video', data: { url: 'https://example.invalid/a.mp4' } },
  ]),
];
const TEXT_NODES = [node([{ type: 'text', data: { text: 'hello' } }])];
/** 没展开完的那一段交回的占位 */
const PENDING = { id: 'F1', content: '<forward id="F1">[合并转发消息]</forward>' };

/** 一直不回的工作：记下收到的信号，信号断开时按中止原因落定，没收到信号的一直不落定 */
function stall(signals: Array<AbortSignal | undefined>, signal?: AbortSignal): Promise<never> {
  signals.push(signal);
  return new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }));
}

function harness(
  nodes: unknown[],
  cfg: Partial<ForwardConfig>,
  replies: {
    fetch?: (signal: AbortSignal) => Promise<unknown>;
    recognitionTimeoutMs?: number;
    image?: MediaService['describeImage'];
    chat?: () => Promise<{ content: string }>;
  } = {},
) {
  const controller = new AbortController();
  const signals = {
    image: [] as Array<AbortSignal | undefined>,
    audio: [] as Array<AbortSignal | undefined>,
    video: [] as Array<AbortSignal | undefined>,
    summary: [] as Array<AbortSignal | undefined>,
  };
  const warns: string[] = [];
  const logger: Logger = {
    info() {},
    debug() {},
    error() {},
    // 不出网，转发里的媒体都取不到、各记一条：这里只看识别、摘要与取原文的告警
    warn: (message: string) => {
      if (!message.includes('没有存下')) warns.push(message);
    },
    child: () => logger,
  } as Logger;
  const media: Partial<MediaService> = {
    recognitionTimeoutMs: replies.recognitionTimeoutMs ?? 60_000,
    describeImage: replies.image ?? ((_src, opts) => stall(signals.image, opts?.signal)),
    transcribe: (_att, opts) => stall(signals.audio, opts?.signal),
    describeVideo: (_src, opts) => stall(signals.video, opts?.signal),
  };
  const model = {
    capabilities: ['chat'],
    chat: replies.chat ?? ((request: ChatModelRequest) => stall(signals.summary, request.signal)),
  };
  const expander = createForwardExpander<null>({
    logger,
    memory: fixedRef<MemoryService>(undefined),
    media: fixedRef(media as MediaService),
    llm: fixedRef(model as unknown as LLMModel),
    i18n: fixedRef<I18nService>(undefined),
    storage: {} as StorageService,
    processService: fixedRef<ProcessService>(undefined),
    network: noNetwork,
    forwardCfg: {
      enabled: true,
      maxDepth: 3,
      maxNodesPerLevel: 30,
      imageRecognitionConcurrency: 3,
      recognitionMaxItems: 0,
      summarize: false,
      summaryMaxChars: 600,
      summaryInputLimit: 0,
      ...cfg,
    },
    attachmentMaxBytes: 1024,
    signal: controller.signal,
    fileUrl: async () => '',
    sendAction: async () => (replies.fetch ? replies.fetch(controller.signal) : { messages: nodes }),
  });
  const run = expander.expandForwards(null, [{ type: 'forward', data: { id: 'F1' } }], 's', noForwardMedia);
  return { controller, signals, warns, expander, run };
}

describe('合并转发展开途中停用', () => {
  it('查询缓存期间停用，只交占位，不再向实现端拉取原文', async () => {
    const fetch = vi.fn();
    const h = harness([], {}, { fetch });
    h.controller.abort();
    expect(await h.run).toEqual([PENDING]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('新会话展开时识图中止，只让含图转发留占位，同批已展开的文字照常交出', async () => {
    const entered = deferred();
    const reply = deferred<string>();
    const chat = vi.fn(async () => ({ content: '' }));
    const h = harness(
      [node([IMAGE])],
      { summarize: true },
      {
        chat,
        image: async (_, opts) => {
          if (opts?.sessionId === 's') return '首个会话';
          entered.resolve();
          return reply.promise;
        },
      },
    );
    await h.run;
    const text = { type: 'forward', data: { id: 'text', content: TEXT_NODES } };
    const ready = await h.expander.expandForwards(null, [text], 's', noForwardMedia);
    const batch = h.expander.expandForwards(
      null,
      [text, { type: 'forward', data: { id: 'F1' } }],
      'other',
      noForwardMedia,
    );
    await entered.promise;
    chat.mockClear();
    h.controller.abort();
    reply.resolve('迟到的描述');
    expect(ready[0].content).toContain('hello');
    expect(await batch).toEqual([{ ...ready[0], expansion: expect.objectContaining({ reused: true }) }, PENDING]);
    expect(chat).not.toHaveBeenCalled();
    expect((await h.expander.getOrLoadForward('F1'))?.views?.other).toBeUndefined();
    expect(h.warns).toEqual([]);
  });

  it.each([
    false,
    true,
  ])('摘要在停用后成功返回，当前转发只留占位，缓存不收迟到结果（已有其他会话的展开 %s）', async cached => {
    const entered = deferred();
    const reply = deferred<{ content: string }>();
    const chat = vi.fn(() => {
      entered.resolve();
      return reply.promise;
    });
    if (cached) chat.mockResolvedValueOnce({ content: '首个会话的摘要' });
    const h = harness(cached ? [node([IMAGE])] : TEXT_NODES, { summarize: true }, { image: async () => '图片', chat });
    const result = cached
      ? h.run.then(() =>
          h.expander.expandForwards(null, [{ type: 'forward', data: { id: 'F1' } }], 'other', noForwardMedia),
        )
      : h.run;
    await entered.promise;
    h.controller.abort();
    reply.resolve({ content: '迟到摘要' });
    expect(await result).toEqual([PENDING]);
    const entry = await h.expander.getOrLoadForward('F1');
    if (cached) {
      expect(entry?.views?.s.summary).toBe('首个会话的摘要');
      expect(entry?.views?.other).toBeUndefined();
    } else expect(entry?.fullText).toBeUndefined();
    expect(h.warns).toEqual([]);
  });

  it('图片、语音、视频的识别收到的中止信号随之断开；这一段留占位交回，不记告警，缓存里没有半截的展开', async () => {
    const h = harness(MEDIA_NODES, {});
    await vi.waitFor(() =>
      expect([h.signals.image, h.signals.audio, h.signals.video].map(s => s.length)).toEqual([1, 1, 1]),
    );
    h.controller.abort();
    expect([...h.signals.image, ...h.signals.audio, ...h.signals.video].map(s => s?.aborted)).toEqual([
      true,
      true,
      true,
    ]);
    expect(await h.run).toEqual([PENDING]);
    expect(h.warns).toEqual([]);
    expect((await h.expander.getOrLoadForward('F1'))?.views?.s).toBeUndefined();
  });

  it('向实现端取转发内容的请求随停用落定：这一段留占位交回，不记「获取失败」的告警', async () => {
    const fetching: Array<AbortSignal | undefined> = [];
    const h = harness([], {}, { fetch: signal => stall(fetching, signal) });
    await vi.waitFor(() => expect(fetching).toHaveLength(1));
    h.controller.abort();
    expect(await h.run).toEqual([PENDING]);
    expect(h.warns).toEqual([]);
  });

  it('摘要的模型调用收到的中止信号随之断开；这一段留占位交回，不记「摘要生成失败」，缓存里没有半截的展开', async () => {
    const h = harness(TEXT_NODES, { summarize: true });
    await vi.waitFor(() => expect(h.signals.summary).toHaveLength(1));
    h.controller.abort();
    expect(h.signals.summary[0]?.aborted).toBe(true);
    expect(await h.run).toEqual([PENDING]);
    expect(h.warns).toEqual([]);
    expect((await h.expander.getOrLoadForward('F1'))?.fullText).toBeUndefined();
  });
});

describe('合并转发展开途中到了识别上限', () => {
  it('图片、语音、视频的识别收到的信号到时断开；没识别出来的写占位、各记一条识别超时，这一段照常展开、进缓存', async () => {
    const h = harness(MEDIA_NODES, {}, { recognitionTimeoutMs: 100 });
    const [chat] = await h.run;
    expect([...h.signals.image, ...h.signals.audio, ...h.signals.video].map(s => s?.aborted)).toEqual([
      true,
      true,
      true,
    ]);
    expect(chat?.content).toContain('1. 甲(1): [图片][语音][视频]');
    expect(h.warns.filter(w => w.includes('识别超时（0.1 秒）'))).toHaveLength(3);
    expect((await h.expander.getOrLoadForward('F1'))?.views?.s.fullText).toBe('1. 甲(1): [图片][语音][视频]');
  });
});
