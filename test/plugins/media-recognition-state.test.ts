import { expect, it } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { llm } from '../../packages/api-llm/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { App, type LifecycleCap, provide } from '../../packages/core/src/index.js';
import { readBodyCapped } from '../../packages/plugin-adapter-onebot/src/attachment-cache.js';
import {
  closeDescriptionCache,
  loadDescriptionCache,
  lookupCachedDescription,
  rememberDescription,
} from '../../packages/plugin-media/src/cache.js';
import { materializeAttachment, selectFrameIndices } from '../../packages/plugin-media/src/ffmpeg.js';
import { imageToBase64DataUrl } from '../../packages/plugin-media/src/llm-adapter.js';
import { getMediaRuntime, setMediaRuntime } from '../../packages/plugin-media/src/runtime.js';
import { safeFetchBuffer } from '../../packages/plugin-media/src/safe-fetch.js';
import { type MediaConfigResolved, MediaServiceImpl } from '../../packages/plugin-media/src/service.js';
import { registerMediaTools } from '../../packages/plugin-media/src/tools.js';
import memoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { sizedPng } from '../fixtures/file-heads.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fixedRef, PNG_BYTES, pngMediaRuntime, ref, visionLLM, visionMediaCaps } from '../fixtures/service-ref.js';
import { toolContext } from '../fixtures/tool-call.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

const cfg: MediaConfigResolved = {
  recognitionTimeoutMs: 50,
  vision: { recognizeOnArrival: true, background: true },
  audio: { mode: 'disabled' },
  video: { mode: 'frames-only', maxFrames: 1, framePrefix: '', audioTrackPrefix: '' },
  animatedImage: { maxFrames: 1 },
  contextHistory: { enabled: false, maxMessages: 4 },
};
const pic = (data: string): IncomingMessage => ({
  sessionId: 'session-00112233',
  platform: 'onebot',
  content: '图',
  attachments: [{ kind: 'image', data }],
});
const tick = () => new Promise(resolve => setImmediate(resolve));

it('同名同能力的模型同步换过提供者之后，下一张图应使用新实例', async () => {
  const app = new App({ logger: silentLogger() });
  try {
    const host = app.bind({ provide, llm });
    const id = 'p/eye';
    const first = visionLLM(id, () => '旧实例');
    const off = host.provide.use(llm, first.instance, { entryId: id });
    const svc = new MediaServiceImpl({ ...visionMediaCaps(silentLogger(), [first]), llm: host.llm }, cfg);
    host.llm.watch(() => {
      svc.listProcessors('audio');
    });
    pngMediaRuntime();
    expect(await svc.describeImage('data:/before.png')).toBe('旧实例');
    off();
    host.provide.use(llm, visionLLM(id, () => '新实例').instance, { entryId: id });
    await tick();
    await expect(svc.describeImage('data:/after.png')).resolves.toBe('新实例');
  } finally {
    await app.stop();
  }
});

it.each(['历史', '图片'])('等%s读取也受整条识别上限约束，超时后不再开始模型调用', async source => {
  pngMediaRuntime();
  const gate = deferred();
  let calls = 0;
  const caps = visionMediaCaps(silentLogger(), [
    visionLLM('p/limit', () => {
      calls++;
      return '已识别';
    }),
  ]);
  if (source === '历史') {
    caps.memory = fixedRef({
      getFullHistory: async () => {
        await gate.promise;
        return [];
      },
    } as unknown as MemoryService);
  } else {
    getMediaRuntime().storage = {
      readFile: async () => {
        await gate.promise;
        return PNG_BYTES;
      },
    } as never;
  }
  const service = new MediaServiceImpl(caps, { ...cfg, contextHistory: { enabled: true, maxMessages: 1 } });
  let done = false;
  const work = service.processMessage(pic(`data:/slow-${source}.png`)).then(result => {
    done = true;
    return result;
  });
  await new Promise(resolve => setTimeout(resolve, 150));
  const within = done;
  gate.resolve();
  const report = await work;
  await tick();
  expect({ within, calls, error: report.items[0].error }).toEqual({
    within: true,
    calls: 0,
    error: '识别超时（0.05 秒）',
  });
});

it('停用后晚到的模型结果不能覆盖新实例已经写好的描述', async () => {
  pngMediaRuntime();
  const stop = new AbortController();
  const gate = deferred<string>();
  const caps = visionMediaCaps(silentLogger(), [visionLLM('p/stop', () => gate.promise)]);
  const published: string[] = [];
  caps.events = fixedRef({
    emit: async (event: string) => {
      published.push(event);
    },
  } as never);
  caps.lifecycle = fixedRef({ signal: stop.signal } as LifecycleCap);
  const svc = new MediaServiceImpl(caps, { ...cfg, recognitionTimeoutMs: 2000 });
  const msg = pic('data:/stop.png');
  const result = svc.processMessage(msg);
  await tick();
  stop.abort();
  const next = new MediaServiceImpl(visionMediaCaps(silentLogger(), [visionLLM('p/stop', () => '新描述')]), cfg);
  await next.processMessage(msg);
  expect(msg.attachments?.[0].description).toBe('新描述');
  gate.resolve('旧描述');
  await result;
  expect(published).not.toContain('media:processed');
  expect([msg.attachments?.[0].description, await next.describeImage('data:/stop.png')]).toEqual(['新描述', '新描述']);
});

it('最大帧数为 1 时多帧视频只取一帧', () => {
  expect(selectFrameIndices(10, 1)).toHaveLength(1);
});

it('带意图的视频描述不能被另一会话的普通描述复用', async () => {
  let seq = 0;
  setMediaRuntime({
    proc: {
      makeTempDir: async () => ({ path: '/virtual', uri: 'tmp:/virtual', cleanup: async () => {} }),
      execFile: async () => ({ stdout: '1' }),
    } as never,
    storage: { readFile: async () => PNG_BYTES, writeFile: async () => {} } as never,
    network: {} as never,
  });
  const svc = new MediaServiceImpl(
    visionMediaCaps(silentLogger(), [visionLLM('p/video', () => (++seq === 1 ? '只列人名' : '完整描述'))]),
    cfg,
  );
  const data = 'data:video/mp4;base64,AAAAIGZ0eXBpc29t';
  expect(await svc.describeVideo(data, { hint: '只列出人名', sessionId: 'a' })).toBe('只列人名');
  expect(await svc.describeVideo(data, { sessionId: 'b' })).toBe('完整描述');
  expect(await svc.describeVideo(data, { sessionId: 'b' })).toBe('完整描述');
  expect(seq).toBe(2);
});

it('带片段标识的网址与另一网址的详细描述不能共用缓存', () => {
  const key = 'https://example.invalid/image';
  rememberDescription('p/fragment', `${key}#detailed`, '普通描述');
  expect(lookupCachedDescription('p/fragment', key, undefined, 'detailed')).toBeNull();
  expect(lookupCachedDescription('p/fragment', `${key}%23detailed`)).toBeNull();
});

it('超时未轮到的第二张内联图仍要保存引用', async () => {
  const written = pngMediaRuntime();
  const svc = new MediaServiceImpl(
    visionMediaCaps(silentLogger(), [
      visionLLM('p/land', req => new Promise(resolve => req.signal?.addEventListener('abort', () => resolve('')))),
    ]),
    cfg,
  );
  const msg = pic(`data:image/png;base64,${PNG_BYTES.toString('base64')}`);
  msg.attachments!.push({
    kind: 'image',
    data: `data:image/png;base64,${Buffer.concat([PNG_BYTES, Buffer.of(1)]).toString('base64')}`,
  });
  await svc.processMessage(msg);
  expect(written).toHaveLength(2);
  expect(msg.attachments?.[1].ref).toMatch(/^attachments:/);
});

it.each([
  ['适配器', 200],
  ['媒体', 200],
  ['适配器', 404],
  ['媒体', 404],
] as const)('%s 收到 %i，根据响应头拒收时应停止接收响应体', async (side, status) => {
  let stopped = false;
  const response = new Response(
    new ReadableStream({
      cancel() {
        stopped = true;
      },
    }),
    { status, headers: { 'content-length': '30000000' } },
  );
  if (side === '适配器') {
    expect(await readBodyCapped(response, 1024)).toBeNull();
  } else {
    setMediaRuntime({
      storage: {} as never,
      proc: {} as never,
      network: {
        fetchUntrusted: async (_url: string, opts: { signal: AbortSignal }) => {
          opts.signal.addEventListener('abort', () => {
            stopped = true;
          });
          return response;
        },
      } as never,
    });
    await expect(safeFetchBuffer('https://example.invalid/file')).rejects.toThrow(status === 200 ? '资源过大' : '404');
  }
  expect(stopped).toBe(true);
});

it('视频抽不出帧时 describeVideo 按服务契约返回空串', async () => {
  setMediaRuntime({
    storage: { resolveLocalPath: async () => '/virtual/v.mp4' } as never,
    proc: { execFile: async () => ({ stdout: '0' }) } as never,
    network: {} as never,
  });
  const warnings: string[] = [];
  const logger = silentLogger();
  logger.warn = message => void warnings.push(String(message));
  const svc = new MediaServiceImpl(visionMediaCaps(logger, [visionLLM('p/no-frame', () => '图')]), cfg);
  expect(await svc.describeVideo('attachments:/test/video.123456789abcdef0.mp4')).toBe('');
  expect(warnings.join('')).toContain('未能抽取');
});

it('更新图片描述时原样保存美元符号和与号', async () => {
  const app = new App({ logger: silentLogger() });
  try {
    await registerHubs(app);
    await app.plugins.register(memoryPlugin);
    const host = app.bind({ provide, tools, events, memory });
    const handlers = new Map<string, RegisteredTool['handler']>();
    host.provide.use(
      tools,
      stubBoundTools({ onRegister: tool => handlers.set(tool.definition.function.name, tool.handler) }),
    );
    const svc = new MediaServiceImpl(visionMediaCaps(silentLogger(), []), cfg);
    registerMediaTools({ ...host, sessionManager: ref(), storage: ref(), reach: ref() }, svc);
    const uri = 'attachments:/s/a.png';
    const rewritten: (string | null)[] = [];
    host.events.use.on('memory:messages-rewritten', ({ messages }) => {
      rewritten.push(...messages.map(m => m.content));
    });
    await host.memory.use.saveMessage('s', { timestamp: 1, role: 'user', content: `[图片 | ref:${uri}]` });
    await handlers.get('update_image_description')!(
      { image_ref: uri, description: '屏幕上写着 $&' },
      toolContext({ sessionId: 's', platform: 'onebot' }),
    );
    const text = `[图片: 屏幕上写着 $& | ref:${uri}]`;
    expect({ history: (await host.memory.use.getFullHistory('s'))[0].content, rewritten }).toEqual({
      history: text,
      rewritten: [text],
    });
  } finally {
    await app.stop();
  }
});

it('启动读旧快照期间写入的新描述不能被快照倒盖', async () => {
  const gate = deferred<string>();
  const key = 'attachments:/s/image.abcdef0123456789.png';
  setMediaRuntime({
    proc: {} as never,
    network: {} as never,
    storage: { readFile: () => gate.promise, writeFile: async () => {} } as never,
  });
  const loading = loadDescriptionCache(silentLogger());
  await tick();
  rememberDescription('p/cache', key, '新描述');
  expect(lookupCachedDescription('p/cache', key)).toBe('新描述');
  gate.resolve(
    JSON.stringify([
      ['p/cache\nabcdef0123456789', '快照描述'],
      ['p/cache\n1234567890abcdef', '另一张图'],
    ]),
  );
  await loading;
  await closeDescriptionCache();
  expect(lookupCachedDescription('p/cache', 'attachments:/s/b.1234567890abcdef.png')).toBe('另一张图');
  expect(lookupCachedDescription('p/cache', key)).toBe('新描述');
});

it('图片转内联数据按存储地址或文件路径选择读取方', async () => {
  const stored = sizedPng(1, 2);
  const external = sizedPng(2, 1);
  setMediaRuntime({
    storage: { resolveLocalPath: async () => '/virtual/p.png', readFile: async () => stored } as never,
    proc: { readExternalFile: async () => external } as never,
    network: {} as never,
  });
  expect(await imageToBase64DataUrl('data:/p.png')).toBe(
    `data:image/png;base64,${Buffer.from(stored).toString('base64')}`,
  );
  expect(await imageToBase64DataUrl('file:///virtual/q.png')).toBe(
    `data:image/png;base64,${Buffer.from(external).toString('base64')}`,
  );
});

it('写入内联视频失败时释放临时目录', async () => {
  let cleaned = 0;
  setMediaRuntime({
    proc: {
      makeTempDir: async () => ({
        path: '/virtual',
        uri: 'tmp:/virtual',
        cleanup: async () => {
          cleaned++;
        },
      }),
    } as never,
    storage: {
      writeFile: async () => {
        throw new Error('空间不足');
      },
    } as never,
    network: {} as never,
  });
  expect(await materializeAttachment('data:video/mp4;base64,AAAA')).toBeNull();
  expect(cleaned).toBe(1);
});
