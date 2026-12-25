import { afterEach, describe, expect, it, vi } from 'vitest';
import { type LLMModel, llm } from '../../packages/api-llm/src/index.js';
import { media } from '../../packages/api-media/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, logger, provide, services } from '../../packages/core/src/index.js';
import ollama from '../../packages/plugin-llm-ollama/src/index.js';
import mediaPlugin from '../../packages/plugin-media/src/index.js';
import { scanLLMProcessors } from '../../packages/plugin-media/src/llm-adapter.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { provideEvents, registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 图片拿不到时的两种语义，由调用方经 requireImages 声明。
//
// true（视觉识别，图片就是全部内容）：一张都拿不到必须抛。省掉 images 降级成
// 纯文本，模型只看得到 prompt 里的「[图片]」占位，会照着编出一段描述，上游拿到
// 非空内容就记成识别成功——失败被伪装成幻觉。线上曾连续 7371 次如此。
//
// false（附带图片，如主对话把群消息附件一并递上）：必须保持宽松。抛错会让一张
// 过期图把本来完全能答的一轮打断，群里收到的是内部异常文案。
//
// 图片解析发生在发请求之前，故这些用例不需要 Ollama 在跑。
// ════════════════════════════════════════════════════════════

const PNG_1PX =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
// 回环 + 保留端口：被网络服务的出口策略（只放行公网地址）直接拒，不产生真实网络流量
const UNREACHABLE = 'http://127.0.0.1:1/nope.png';
const WAV_1B = 'data:audio/wav;base64,UklGRg==';

async function makeModel(logger = silentLogger()): Promise<LLMModel> {
  const app = new App({ logger });
  provideEvents(app);
  await registerNetwork(app);
  // 启动时的模型发现与能力探测答空，不连本机的 Ollama
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ models: [] })),
  );
  await app.plugins.register(ollama, { baseUrl: 'http://127.0.0.1:11434', customModels: 'testvision' });
  const entries = app.bind({ llm }).llm.list();
  const model = entries.find(e => e.use.id.includes('testvision'))?.use ?? entries[0]?.use;
  if (!model) throw new Error('未注册出 llm model entry');
  return model;
}

/** 截获发往 Ollama 的请求体，避免用例依赖真实服务 */
function captureBody(): { get: () => Record<string, unknown> | undefined } {
  let body: Record<string, unknown> | undefined;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: { body: string }) => {
      body = JSON.parse(init.body);
      const ndjson = `${JSON.stringify({ message: { content: 'ok' }, done: true })}\n`;
      const reply = { message: { content: 'ok' }, done: true, choices: [{ message: { content: 'ok' } }] };
      return {
        ok: true,
        status: 200,
        json: async () => reply,
        text: async () => JSON.stringify(reply),
        body: new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode(ndjson));
            c.close();
          },
        }),
      } as unknown as Response;
    }),
  );
  return { get: () => body };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Ollama 图片获取失败的两种语义', () => {
  it.each([
    'file:///example/photo.png',
    '/example/photo.png',
    'iVBORw0KGgo=',
  ])('不是 data URL 也不是网址的（%s）不交给模型，不能满足必需图片要求', async path => {
    const model = await makeModel();
    const cap = captureBody();
    await expect(
      model.chat({ messages: [{ role: 'user', content: '看图', images: [path] }], requireImages: true }),
    ).rejects.toThrow(/图片全部获取失败/);
    expect(cap.get()).toBeUndefined();
  });

  it('requireImages 时全部拿不到就抛，不省掉 images 字段照发', async () => {
    const model = await makeModel();
    await expect(
      model.chat({
        messages: [{ role: 'user', content: '描述这张图', images: [UNREACHABLE] }],
        requireImages: true,
      }),
    ).rejects.toThrow(/图片全部获取失败/);
  });

  it('不声明 requireImages 时保持宽松，按纯文本继续而不是打断这一轮；日志里只写主机名', async () => {
    const logger = silentLogger();
    logger.child = () => logger;
    const warn = vi.spyOn(logger, 'warn');
    const model = await makeModel(logger);
    const cap = captureBody();
    await model.chat({ messages: [{ role: 'user', content: '这图啥意思', images: [UNREACHABLE] }] });
    const messages = cap.get()?.messages as Array<{ images?: unknown }>;
    expect(messages[0].images).toBeUndefined();
    expect(warn.mock.calls.map(([line]) => line)).toContain('取不到图片，这张不交给模型: 127.0.0.1');
  });

  it('部分拿不到时按剩余的继续，且只把拿到的那张发出去', async () => {
    const model = await makeModel();
    const cap = captureBody();
    await model.chat({
      messages: [{ role: 'user', content: '描述', images: [PNG_1PX, UNREACHABLE] }],
      requireImages: true,
    });
    const messages = cap.get()?.messages as Array<{ images?: string[] }>;
    expect(messages[0].images?.length).toBe(1);
  });

  it('主对话走的 chatStream 同样保持宽松，一张死图不打断整轮', async () => {
    const model = await makeModel();
    const cap = captureBody();
    // plugin-agent 的主路径走 chatStream，且它无条件给任何模型挂 images——
    // 这里若变严格，一张过期图会让整轮对话变成群里一句内部异常文案。
    for await (const _ of model.chatStream!({
      messages: [{ role: 'user', content: '这图啥意思', images: [UNREACHABLE] }],
    })) {
      // 只关心不抛，不关心增量
    }
    const messages = cap.get()?.messages as Array<{ images?: unknown }>;
    expect(messages[0].images).toBeUndefined();
  });

  it('带音频改走的 OpenAI 兼容路径同样受 requireImages 管', async () => {
    const model = await makeModel();
    await expect(
      model.chat({
        messages: [{ role: 'user', content: '这是什么', images: [UNREACHABLE], audios: [WAV_1B] }],
        requireImages: true,
      }),
    ).rejects.toThrow(/图片全部获取失败/);
  });

  it('网址图经网络服务按出口策略取：本机回环地址不去取，这张丢掉', async () => {
    const model = await makeModel();
    const cap = captureBody();
    await model.chat({ messages: [{ role: 'user', content: '这图啥意思', images: [UNREACHABLE] }] });
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).not.toContain(UNREACHABLE);
    expect((cap.get()?.messages as Array<{ images?: unknown }>)[0].images).toBeUndefined();
  });
});

// ════════════════════════════════════════════════════════════
// media 的接线：视觉识别必须声明 requireImages。
//
// 这是整条修复的唯一接线点——漏了它，ollama 侧的严格性全部落空，
// 线上那 7371 次幻觉立刻复发。
// ════════════════════════════════════════════════════════════
describe('media 视觉识别的接线', () => {
  it('describe 调用向 model 声明了 requireImages', async () => {
    let seen: Record<string, unknown> | undefined;
    const app = new App({ logger: silentLogger() });
    const host = app.bind({ provide, llm, logger });
    host.provide.use(llm, {
      id: 'fake/vision',
      capabilities: ['vision'],
      chat: async (req: Record<string, unknown>) => {
        seen = req;
        return { content: '一只猫' };
      },
    } as never);
    const vision = scanLLMProcessors(
      { llm: host.llm, logger: host.logger.use },
      { vision: { maxTokens: 2048 }, audio: { maxTokens: 2048 } },
    ).find(p => p.capability === 'vision');
    if (!vision?.describe) throw new Error('未扫描出带 describe 的 vision processor');
    // data URL 直接内联，不触网
    await vision.describe({ images: [PNG_1PX] });
    expect(seen?.requireImages).toBe(true);
  });
});

// ════════════════════════════════════════════════════════════
// 识别失败要如实进描述位，且不能记成成功。
//
// 留空的话渲染出来只是个裸占位，LLM 无从区分「有图没识别出来」和「本来没图」。
// ════════════════════════════════════════════════════════════
describe('识别失败的如实上报', () => {
  it('失败写进描述位，且 successCount 不增', async () => {
    const app = new App({ logger: silentLogger() });
    await registerHubs(app);
    const host = app.bind({ provide, services });
    host.provide.use(llm, {
      id: 'fake/vision',
      capabilities: ['vision'],
      chat: async () => {
        throw new Error('图片全部获取失败（共 1 张），拒绝降级为纯文本请求');
      },
    } as never);
    // media 的 required 依赖：本用例只走 data URL 内联路径，这两个服务都不会被调到
    host.provide.use(processService, {} as never);
    host.provide.use(sessionManager, sessionTableManager([]));
    host.provide.use(storage, {} as never);
    await registerNetwork(app);
    await app.plugins.register(mediaPlugin, {});

    const svc = host.services.use.get(media);
    const msg = {
      sessionId: 's',
      platform: 'test',
      content: '',
      attachments: [{ kind: 'image', data: PNG_1PX, mimeType: 'image/png' }],
    };
    const report = await svc!.processMessage(msg as unknown as IncomingMessage);

    expect(report.total).toBe(1);
    expect(report.successCount).toBe(0);
    expect((msg as { _attachmentDescriptions?: string[] })._attachmentDescriptions?.[0]).toMatch(
      /图片：获取或识别失败/,
    );
  });
});
