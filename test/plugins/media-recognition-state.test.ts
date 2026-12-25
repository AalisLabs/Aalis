import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { llm } from '../../packages/api-llm/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import type { BoundStorage } from '../../packages/api-storage/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { App, type LifecycleCap, provide } from '../../packages/core/src/index.js';
import { cacheOneAttachment } from '../../packages/plugin-adapter-onebot/src/attachment-cache.js';
import {
  clearDescriptionCache,
  closeDescriptionCache,
  loadDescriptionCache,
  lookupCachedDescription,
  rememberDescription,
} from '../../packages/plugin-media/src/cache.js';
import { materializeAttachment, selectFrameIndices } from '../../packages/plugin-media/src/ffmpeg.js';
import { DEFAULT_VISION_BATCH_PROMPT } from '../../packages/plugin-media/src/llm-adapter.js';
import { getMediaRuntime, setMediaRuntime } from '../../packages/plugin-media/src/runtime.js';
import { safeFetchBuffer } from '../../packages/plugin-media/src/safe-fetch.js';
import { type MediaConfigResolved, MediaServiceImpl } from '../../packages/plugin-media/src/service.js';
import { registerMediaTools } from '../../packages/plugin-media/src/tools.js';
import memoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import {
  AttachmentRefKind,
  formatAttachmentRef,
  type IncomingMessage,
} from '../../packages/schema-message/src/index.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { gif, sizedPng } from '../fixtures/file-heads.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import {
  fixedRef,
  frameProcess,
  PNG_BYTES,
  PNG_DATA_URL,
  pngMediaRuntime,
  recognitionCaps,
  ref,
  videoFiles,
  visionLLM,
  visionMediaCaps,
} from '../fixtures/service-ref.js';
import { toolContext } from '../fixtures/tool-call.js';
import { deferred } from '../helpers/deferred.js';
import { within } from '../helpers/settling.js';
import { silentLogger } from '../helpers/silent-logger.js';

const cfg: MediaConfigResolved = {
  recognitionTimeoutMs: 50,
  vision: { recognizeOnArrival: true, background: true },
  audio: { mode: 'disabled' },
  video: { mode: 'frames-only', maxFrames: 1, framePrefix: '', audioTrackPrefix: '' },
  animatedImage: { maxFrames: 1 },
  contextHistory: { enabled: false, maxMessages: 4 },
};
const session = 'session-00112233';
const base = { sessionId: session, platform: 'onebot', content: '图' };
const pic = (data: string): IncomingMessage => ({
  ...base,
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

it.each([
  '历史',
  '图片',
  '内联图落盘',
  '内联图落盘失败',
])('等待%s也受整条识别上限约束，超时后不再开始模型调用', async source => {
  pngMediaRuntime();
  const gate = deferred();
  let calls = 0;
  const logger = silentLogger();
  const warn = vi.spyOn(logger, 'warn');
  const caps = visionMediaCaps(logger, [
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
  } else if (source.startsWith('内联图')) {
    getMediaRuntime().storage.writeFile = () => gate.promise;
  } else {
    getMediaRuntime().storage.createReadStream = async () => {
      await gate.promise;
      return { stream: Readable.from([PNG_BYTES]) } as never;
    };
  }
  const service = new MediaServiceImpl(caps, { ...cfg, contextHistory: { enabled: true, maxMessages: 1 } });
  let done = false;
  const data = source.startsWith('内联图') ? PNG_DATA_URL : `data:/slow-${source}.png`;
  const work = service.processMessage(pic(data)).then(result => {
    done = true;
    return result;
  });
  await new Promise(resolve => setTimeout(resolve, 150));
  const within = done;
  if (source === '内联图落盘失败') gate.reject(new Error('写入失败'));
  else gate.resolve();
  const report = await work;
  await tick();
  expect(warn).toHaveBeenCalledOnce();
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
  const stopped = await Promise.race([result, tick()]);
  gate.resolve('迟到的描述');
  expect(stopped).toMatchObject({ successCount: 0 });
  expect((await result).items[0].description).toBeUndefined();
  expect(published).not.toContain('media:processed');
  expect([msg.attachments?.[0].description, await next.describeImage('data:/stop.png')]).toEqual(['新描述', '新描述']);
});

it('最大帧数为 1 时多帧视频只取一帧', () => {
  expect(selectFrameIndices(10, 1)).toHaveLength(1);
});

it('单图普通描述可复用，指定意图的识别不覆盖它', async () => {
  pngMediaRuntime();
  let calls = 0;
  const svc = new MediaServiceImpl(recognitionCaps(silentLogger(), { see: () => String(++calls) }), cfg);
  const key = 'attachments:/single/image.png';
  expect(await svc.describeImage(key)).toBe('1');
  expect(await svc.describeImage(key, { hint: '描述背景' })).toBe('2');
  expect(await svc.describeImage(key)).toBe('1');
});

it('带意图的视频描述不能被另一会话的普通描述复用', async () => {
  let seq = 0;
  setMediaRuntime({
    proc: frameProcess(),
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

it('首图耗尽时限，后续内联图不落盘也不识别，已有地址的图保留引用', async () => {
  const written = pngMediaRuntime();
  const gate = deferred<string>();
  const see = vi.fn(() => gate.promise);
  const svc = new MediaServiceImpl(visionMediaCaps(silentLogger(), [visionLLM('p/land', see)]), cfg);
  const msg = pic(PNG_DATA_URL);
  msg.attachments!.push({
    kind: 'image',
    data: `data:image/png;base64,${Buffer.concat([PNG_BYTES, Buffer.of(1)]).toString('base64')}`,
  });
  const stored = 'attachments:/s/image.0123456789abcdef.png';
  const url = 'https://example.invalid/picture.png';
  msg.attachments!.push({ kind: 'image', data: stored }, { kind: 'image', data: url });
  const report = await svc.processMessage(msg);
  gate.resolve('晚到');
  expect(report.items.map(item => item.error)).toEqual(Array(4).fill(expect.stringContaining('识别超时')));
  expect(see).toHaveBeenCalledOnce();
  expect(msg._attachmentDescriptions?.[2]).toContain(`ref:${stored}`);
  expect(msg._attachmentDescriptions?.[3]).toContain(`ref:${url}`);
  expect(written).toHaveLength(1);
  expect(msg.attachments?.[0].ref).toBe(written[0]);
  expect(msg.attachments?.[1].ref).toBeUndefined();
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
    const network = { fetchUntrusted: async () => response };
    const landed = await cacheOneAttachment(
      {} as never,
      {} as never,
      network,
      'file',
      'https://example.invalid/a',
      undefined,
      async () => 'zz-stored',
      1024,
      new AbortController().signal,
      () => {},
    );
    expect(landed).toBeNull();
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

it('网址 15 秒没下载完时停下，原因写明是超时', async () => {
  vi.useFakeTimers();
  try {
    const fetchUntrusted = (_url: string, { signal }: { signal: AbortSignal }) =>
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    setMediaRuntime({ storage: {} as never, proc: {} as never, network: { fetchUntrusted } as never });
    const failure = expect(safeFetchBuffer('https://example.invalid/slow')).rejects.toThrow('15 秒内没有下载完');
    await vi.advanceTimersByTimeAsync(15_000);
    await failure;
  } finally {
    vi.useRealTimers();
  }
});

/** 本机存储里没有的文件：系统报错里带着本机路径 */
const missing = async () => {
  throw new Error("ENOENT: no such file or directory, realpath '/virtual/zz-home/it's here.bin'");
};

it.each([
  '能听的模型',
  '语音识别服务',
])('入站视频与语音的描述位区分缺少来源和来源没取到（语音交给%s）：没取到的写明原因，日志与报告同样，都不带本机路径', async ear => {
  videoFiles();
  const media = getMediaRuntime();
  media.storage.createReadStream = missing;
  media.proc.readExternalFile = missing;
  media.network = { fetchUntrusted: async () => new Response(null, { status: 404 }) } as never;
  const logger = silentLogger();
  const warn = vi.spyOn(logger, 'warn');
  const caps =
    ear === '语音识别服务'
      ? recognitionCaps(logger, { see: () => '画面', hear: () => '没有读到也照样回话' })
      : visionMediaCaps(logger, [visionLLM('p/both', () => '画面', ['vision', 'audio'])]);
  const svc = new MediaServiceImpl(caps, { ...cfg, audio: { mode: 'enabled' } });
  const msg: IncomingMessage = {
    ...base,
    attachments: [
      { kind: 'video', data: '' },
      { kind: 'video', data: 'attachments:/s/missing.mp4' },
      { kind: 'video', data: 'https://example.invalid/v?sig=zz-secret' },
      { kind: 'audio', data: 'https://example.invalid/a?sig=zz-secret' },
      { kind: 'audio', data: 'file:///virtual/zz-home/a.ogg' },
    ],
  };
  const report = await svc.processMessage(msg);
  const reasons = [
    '视频没取到：ENOENT: no such file or directory',
    '视频没取到（example.invalid）：上游返回 404',
    '音频没取到（example.invalid）：上游返回 404',
    '音频没取到：ENOENT: no such file or directory',
  ];
  expect(msg._attachmentDescriptions).toEqual([
    '[视频] 来源没有给出视频文件地址，无法获取内容',
    `[视频：获取或识别失败（${reasons[0]}），内容未知]`,
    `[视频：获取或识别失败（${reasons[1]}），内容未知]`,
    `[音频：获取或识别失败（${reasons[2]}），内容未知]`,
    `[音频：获取或识别失败（${reasons[3]}），内容未知]`,
  ]);
  expect(report.items.slice(1).map(item => item.error)).toEqual(reasons);
  expect(warn.mock.calls.map(([line]) => String(line).replace(/^.*?: |（session=.*$/g, ''))).toEqual(reasons);
});

it.each([true, false])('入站视频的日志不带本机路径（抽得出帧：%s）', async framed => {
  videoFiles();
  const runtime = getMediaRuntime();
  runtime.storage.resolveLocalPath = async () => '/virtual/zz-home/v.mp4';
  const data = `attachments:/s/v.${framed ? '1' : '0'}234123412341234.mp4`;
  if (!framed) runtime.proc.execFile = missing as never;
  const logger = silentLogger();
  const lines = (['debug', 'info', 'warn', 'error'] as const).map(level => vi.spyOn(logger, level));
  const svc = new MediaServiceImpl(recognitionCaps(logger, { see: () => '画面' }), cfg);
  const msg: IncomingMessage = { ...base, attachments: [{ kind: 'video', data }] };
  expect((await svc.processMessage(msg)).successCount).toBe(framed ? 1 : 0);
  const written = lines.flatMap(line => line.mock.calls).flat();
  expect(written.join('\n')).toContain('[video]');
  expect(written.join('\n')).not.toContain('zz-home');
});

it('正文里已有这张网址图的引用（网址里的「]」写成 %5D）：描述位只写描述，不再写一遍引用', async () => {
  const url = 'https://h.invalid/a.png?tag=[1]';
  getMediaRuntime().network = { fetchUntrusted: async () => new Response(PNG_BYTES) } as never;
  const svc = new MediaServiceImpl(recognitionCaps(silentLogger(), { see: () => '海面' }), cfg);
  const content = formatAttachmentRef({ kind: AttachmentRefKind.Image, ref: url });
  const msg: IncomingMessage = { ...base, content, attachments: [{ kind: 'image', data: url }] };
  await svc.processMessage(msg);
  expect(msg._attachmentDescriptions).toEqual(['[图片描述] 海面']);
});

it('describeVideo 取不到视频时告警写明原因、回空串', async () => {
  setMediaRuntime({
    storage: { resolveLocalPath: missing } as never,
    proc: {} as never,
    network: {} as never,
  });
  const logger = silentLogger();
  const warn = vi.spyOn(logger, 'warn');
  const svc = new MediaServiceImpl(recognitionCaps(logger, { see: () => '画面' }), cfg);
  expect(await svc.describeVideo('attachments:/s/gone.90ee90ee90ee90ee.mp4')).toBe('');
  expect(warn.mock.calls).toEqual([['describeVideo 失败: 视频没取到：ENOENT: no such file or directory']]);
});

it.each<[what: string, data: string, failure: () => unknown, reason: string]>([
  [
    '连不上：带上底层的原因，主机名已在原因里的不重复',
    'https://img.invalid/a.png?sig=zz-secret',
    () => new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND img.invalid') }),
    '图片没取到：fetch failed ← getaddrinfo ENOTFOUND img.invalid',
  ],
  [
    '原因里的网址只留主机名，换行折成空格',
    'https://img.invalid/a.png?sig=zz-secret',
    () => new TypeError('转到\nHTTPS://u:p@cdn.invalid/a.png?sig=zz-secret 又转到 https://b.invalid/?sig=zz-secret'),
    '图片没取到（img.invalid）：转到 cdn.invalid 又转到 b.invalid',
  ],
  [
    '网址写得不对：整个去掉',
    'https://img.invalid:99999/a.png?sig=zz-secret',
    () => new Error('https://img.invalid:99999/a.png?sig=zz-secret 不是网址。'),
    '图片没取到：… 不是网址',
  ],
  [
    '网址里有空格：整个去掉',
    'https://bad host.invalid/a.png?sig=zz-secret',
    () => new Error('https://bad host.invalid/a.png?sig=zz-secret 不是网址。'),
    '图片没取到：… 不是网址',
  ],
  ['不是能读的地址：不照写它', 'zz-secret', () => undefined, '图片没取到：来源不是能读的地址或内联数据'],
])('图片取不到的原因：%s', async (_what, data, failure, reason) => {
  const fetchUntrusted = async () => {
    throw failure();
  };
  setMediaRuntime({ storage: {} as never, proc: {} as never, network: { fetchUntrusted } as never });
  const svc = new MediaServiceImpl(recognitionCaps(silentLogger(), { see: () => '描述' }), cfg);
  await expect(svc.describeImage(data)).rejects.toThrow(new Error(reason));
});

it('网址的图落过盘：盘上那份不在了就取网址，也没取到时报取网址的原因；看盘途中中止的不再取', async () => {
  const url = 'https://example.invalid/landed.png';
  const stop = new AbortController();
  const fetchUntrusted = vi.fn(async () => new Response(null, { status: 404 }));
  setMediaRuntime({
    storage: { stat: missing } as never,
    proc: {} as never,
    network: { fetchUntrusted } as never,
  });
  const svc = new MediaServiceImpl(recognitionCaps(silentLogger(), { see: () => '描述' }), cfg);
  svc.rememberDescriptionAlias(url, 'attachments:/s/image.00112233aabbccdd.png');
  await expect(svc.describeImage(url)).rejects.toThrow(new Error('图片没取到（example.invalid）：上游返回 404'));
  expect(fetchUntrusted).toHaveBeenCalledOnce();
  getMediaRuntime().storage.stat = async () => {
    stop.abort(new Error('停下了'));
    return missing();
  };
  await expect(svc.describeImage(url, { signal: stop.signal })).rejects.toBe(stop.signal.reason);
  expect(fetchUntrusted).toHaveBeenCalledOnce();
  // 没有落盘的取网址：图与视频同样抛中止原因，不当成没取到
  await expect(svc.describeImage(`${url}?bare`, { signal: stop.signal })).rejects.toBe(stop.signal.reason);
  await expect(materializeAttachment(`${url}?bare`, '视频', stop.signal)).rejects.toBe(stop.signal.reason);
});

it('视频抽不出帧时 describeVideo 按服务契约返回空串', async () => {
  setMediaRuntime({
    storage: { resolveLocalPath: async () => '/virtual/v.mp4' } as never,
    proc: { makeTempDir: vi.fn(), execFile: async () => ({ stdout: '0' }) } as never,
    network: {} as never,
  });
  const warnings: string[] = [];
  const logger = silentLogger();
  logger.warn = message => void warnings.push(String(message));
  const svc = new MediaServiceImpl(visionMediaCaps(logger, [visionLLM('p/no-frame', () => '图')]), cfg);
  expect(await svc.describeVideo('attachments:/test/video.123456789abcdef0.mp4')).toBe('');
  expect(warnings.join('')).toContain('未能抽取');
  expect(getMediaRuntime().proc.makeTempDir).not.toHaveBeenCalled();
});

it('同一条消息中同图的两种旧描述都换成新描述，回执报两处，正文和通知保留美元符号和与号', async () => {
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
    await host.memory.use.saveMessage('s', {
      timestamp: 1,
      role: 'user',
      content: `[图片: 甲 | ref:${uri}] [图片: 乙 | ref:${uri}]`,
    });
    const result = await handlers.get('update_image_description')!(
      { ref: uri, description: '屏幕上写着 $&' },
      toolContext({ sessionId: 's', platform: 'onebot' }),
    );
    const text = `[图片: 屏幕上写着 $& | ref:${uri}]`;
    const expected = `${text} ${text}`;
    expect((await host.memory.use.getFullHistory('s', 1))[0].content).toBe(expected);
    expect(rewritten).toEqual([expected]);
    expect(result).toBe('已更新 2 处图片描述');
  } finally {
    await app.stop();
  }
});

it('启动灌回 5000 条描述时跳过已有键，容量淘汰优先保留启动期间的新值', async () => {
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
  const added = 'attachments:/s/new.00000000ffffffff.png';
  rememberDescription('p/cache', added, '新图');
  const snapshot = Array.from({ length: 4998 }, (_, i) => [`p/cache\n${i.toString(16).padStart(16, '0')}`, '快照描述']);
  snapshot.push(['p/cache\n1234567890abcdef', '另一张图'], ['p/cache\nabcdef0123456789', '快照描述']);
  gate.resolve(JSON.stringify(snapshot));
  await loading;
  await closeDescriptionCache();
  rememberDescription('p/cache', 'attachments:/s/later.eeeeeeee00000000.png', '稍后写入');
  expect(lookupCachedDescription('p/cache', added)).toBe('新图');
  expect(lookupCachedDescription('p/cache', 'attachments:/s/b.1234567890abcdef.png')).toBe('另一张图');
  expect(lookupCachedDescription('p/cache', key)).toBe('新描述');
});

it('图片转内联数据按存储地址或文件网址选择读取方', async () => {
  const stored = sizedPng(1, 2);
  const external = sizedPng(2, 1);
  setMediaRuntime({
    storage: { readFile: async () => stored } as never,
    proc: { readExternalFile: async () => external } as never,
    network: {} as never,
  });
  const seen: string[] = [];
  const model = visionLLM('p/path', req => {
    seen.push(...(req.messages[0].images ?? []));
    return '描述';
  });
  const svc = new MediaServiceImpl(visionMediaCaps(silentLogger(), [model]), cfg);
  await svc.describeImage('attachments:/s/p.0102010201020102.png');
  await svc.describeImage('file:///virtual/q.png');
  expect(seen).toEqual(
    [stored, external].map(bytes => `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`),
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
  await expect(materializeAttachment('data:video/mp4;base64,AAAA', '视频')).rejects.toThrow('视频写不进临时文件');
  expect(cleaned).toBe(1);
});

it('调用方中止转写后，处理器交回文字也以原中止原因拒绝', async () => {
  const gate = deferred<string>();
  const svc = new MediaServiceImpl(recognitionCaps(silentLogger(), { hear: () => gate.promise }), {
    ...cfg,
    audio: { mode: 'enabled' },
  });
  const stop = new AbortController();
  const work = svc.transcribe({ kind: 'audio', data: 'data:audio/wav;base64,AAAA' }, { signal: stop.signal });
  stop.abort(new Error('调用已停'));
  gate.resolve('转写结果');
  await expect(work).rejects.toBe(stop.signal.reason);
});

function loadImageCache(keys: string[], proc: ReturnType<typeof getMediaRuntime>['proc'] = {} as never) {
  setMediaRuntime({
    storage: memoryStorage(new Map(keys.map(key => [key, PNG_BYTES]))) as BoundStorage,
    proc,
    network: {} as never,
  });
  return loadDescriptionCache(silentLogger());
}

it.each([
  ['本会话图片', 'a1a1a1a1a1a1a1a1'],
  ['全局图片', 'a2a2a2a2a2a2a2a2'],
  ['别的会话图片', 'a3a3a3a3a3a3a3a3'],
  ['本会话视频', 'a4a4a4a4a4a4a4a4'],
])('清理%s只阻止相应语境的在途识图写回缓存', async (scope, hash) => {
  const gate = deferred<string>();
  const see = vi.fn(() => gate.promise);
  const svc = new MediaServiceImpl(recognitionCaps(silentLogger(), { see }), {
    ...cfg,
    recognitionTimeoutMs: 2000,
    contextHistory: { enabled: true, maxMessages: 0 },
  });
  const key = `attachments:/${session}/${scope}.${hash}.png`;
  const read = () => lookupCachedDescription('p/eye', key, session);
  await loadImageCache([key]);
  try {
    const work = svc.processMessage(pic(key));
    await tick();
    expect(see).toHaveBeenCalledOnce();
    const target = scope === '全局图片' ? undefined : scope === '别的会话图片' ? 'other' : session;
    await clearDescriptionCache(target, [scope === '本会话视频' ? 'video' : 'image'], new AbortController().signal);
    gate.resolve('清理前的语境');
    await work;
    if (scope === '本会话图片' || scope === '全局图片') {
      expect(read()).toBeNull();
      see.mockResolvedValue('清理后的语境');
      await svc.processMessage(pic(key));
      expect(read()).toBe('清理后的语境');
    } else expect(read()).toBe('清理前的语境');
  } finally {
    await closeDescriptionCache();
  }
});

it('描述视频时文件网址能直接取帧', async () => {
  const inputs: string[] = [];
  pngMediaRuntime();
  getMediaRuntime().proc = frameProcess(inputs);
  const svc = new MediaServiceImpl(recognitionCaps(silentLogger(), { see: () => '画面' }), cfg);
  const path = '/virtual/sample.mp4';
  expect(await svc.describeVideo(`file://${path}`)).toBe('画面');
  expect(inputs).toEqual([path]);
});

it('内联数据与存储地址中的文本即使标成图片也不交给识图模型', async () => {
  pngMediaRuntime();
  getMediaRuntime().storage.readFile = (async () => Buffer.from('abc')) as never;
  const see = vi.fn(() => '描述');
  const svc = new MediaServiceImpl(recognitionCaps(silentLogger(), { see }), cfg);
  const data = 'data:image/png;base64,YWJj';
  await expect(svc.describeImage(data)).rejects.toThrow('目标不是图片');
  const audio = Buffer.from('RIFF0000WAVE').toString('base64');
  await expect(svc.describeImage(`data:image/png;base64,${audio}`)).rejects.toThrow('目标不是图片');
  expect((await svc.processMessage(pic('data:/text.png'))).successCount).toBe(0);
  expect(see).not.toHaveBeenCalled();
});

it('只看视频帧却没有识图模型时，跳过物化与抽帧，继续转写随后的语音', async () => {
  const resolveLocalPath = vi.fn(async () => '/virtual/video.mp4');
  const execFile = vi.fn(async () => ({ stdout: '0' }));
  setMediaRuntime({ storage: { resolveLocalPath } as never, proc: { execFile } as never, network: {} as never });
  const svc = new MediaServiceImpl(recognitionCaps(silentLogger(), { hear: () => '语音文字' }), {
    ...cfg,
    audio: { mode: 'enabled' },
  });
  const msg: IncomingMessage = {
    sessionId: 's',
    platform: 'test',
    content: '',
    attachments: [
      { kind: 'video', data: 'data:/video.mp4' },
      { kind: 'audio', data: 'data:audio/wav;base64,AAAA' },
    ],
  };
  expect((await svc.processMessage(msg)).successCount).toBe(1);
  expect(msg._attachmentDescriptions?.[1]).toContain('语音文字');
  expect(await svc.describeVideo('data:/video.mp4')).toBe('');
  expect(resolveLocalPath).not.toHaveBeenCalled();
  expect(execFile).not.toHaveBeenCalled();
});

it('清理会话不挡没带语境的在途识别：它们跨会话共享', async () => {
  const [arrival, tool, video] = ['a.cafe0001cafe0001.png', 'b.cafe0002cafe0002.png', 'c.cafe0003cafe0003.mp4'].map(
    name => `attachments:/${session}/${name}`,
  );
  const gate = deferred<string>();
  const see = vi.fn(() => gate.promise);
  const svc = new MediaServiceImpl(recognitionCaps(silentLogger(), { see }), { ...cfg, recognitionTimeoutMs: 2000 });
  await loadImageCache([arrival, tool, 'tmp:/virtual/frame_0001.png'], frameProcess());
  getMediaRuntime().storage.resolveLocalPath = async () => '/virtual/clip.mp4';
  try {
    const work = Promise.all([svc.processMessage(pic(arrival)), svc.describeImage(tool), svc.describeVideo(video)]);
    await tick();
    expect(see).toHaveBeenCalledTimes(3);
    await clearDescriptionCache(session, ['image', 'video'], new AbortController().signal);
    gate.resolve('画面');
    await work;
    expect([
      lookupCachedDescription('p/eye', arrival),
      lookupCachedDescription('p/eye', tool),
      lookupCachedDescription('p/eye', video, undefined, 'video'),
    ]).toEqual(['画面', '画面', '画面']);
  } finally {
    await closeDescriptionCache();
  }
});

it('清会话再清全部后，在途识别不能写回共享哈希，后续会话清理也不能缩小范围', async () => {
  const uri = `attachments:/${session}/image.1234567890123456.png`;
  const gate = deferred<string>();
  const see = vi.fn(() => gate.promise);
  const svc = new MediaServiceImpl(recognitionCaps(silentLogger(), { see }), { ...cfg, recognitionTimeoutMs: 2000 });
  await loadImageCache([uri]);
  try {
    const work = svc.processMessage(pic(uri));
    await tick();
    expect(see).toHaveBeenCalledOnce();
    const { signal } = new AbortController();
    await clearDescriptionCache(session, ['image'], signal);
    await clearDescriptionCache(undefined, ['image', 'video'], signal);
    await clearDescriptionCache(session, ['image'], signal);
    gate.resolve('清理前开始的识别');
    await work;
    expect(svc.lookupDescription(uri)).toBeNull();
  } finally {
    await closeDescriptionCache();
  }
});

it('同一会话的识图交错结束，连续清理仍能挡住每一批过期语境', async () => {
  const keys = ['a', 'b', 'c'].map(name => `attachments:/${session}/${name}.b00b00b00b00b00${name}.png`);
  const gates = keys.map(() => deferred<string>());
  let calls = 0;
  const svc = new MediaServiceImpl(recognitionCaps(silentLogger(), { see: () => gates[calls++].promise }), {
    ...cfg,
    recognitionTimeoutMs: 2000,
    contextHistory: { enabled: true, maxMessages: 0 },
  });
  const clear = () => clearDescriptionCache(session, ['image'], new AbortController().signal);
  await loadImageCache(keys);
  try {
    const a = svc.processMessage(pic(keys[0]));
    const b = svc.processMessage(pic(keys[1]));
    await tick();
    gates[1].resolve('乙');
    await b;
    await clear();
    await clearDescriptionCache('other', ['image'], new AbortController().signal);
    const c = svc.processMessage(pic(keys[2]));
    await tick();
    gates[0].resolve('甲');
    await a;
    expect(lookupCachedDescription('p/eye', keys[0], session)).toBeNull();
    await clear();
    gates[2].resolve('丙');
    await c;
    expect(calls).toBe(3);
    expect(lookupCachedDescription('p/eye', keys[2], session)).toBeNull();
  } finally {
    await closeDescriptionCache();
  }
});

it('模型以字符串拒绝识图时，报告保留失败原因', async () => {
  pngMediaRuntime();
  const svc = new MediaServiceImpl(recognitionCaps(silentLogger(), { see: () => Promise.reject('识图不可用') }), cfg);
  const report = await svc.processMessage(pic('data:/reject.png'));
  expect(report.items[0].error).toBe('识图不可用');
});

it.each(['缓存命中', '没有模型'])('%s时内联图落盘慢，到时不等写入、不带引用，保留已有描述', async mode => {
  pngMediaRuntime();
  const gate = deferred();
  const write = vi.spyOn(getMediaRuntime().storage, 'writeFile').mockReturnValue(gate.promise);
  const read = vi.spyOn(getMediaRuntime().storage, 'readFile');
  const cached = mode === '缓存命中';
  const see = cached ? vi.fn(() => '海面') : undefined;
  const svc = new MediaServiceImpl(recognitionCaps(silentLogger(), { see }), cfg);
  const data = `data:image/png;base64,${Buffer.from(sizedPng(7, 3)).toString('base64')}`;
  if (cached) await svc.describeImage(data);
  const msg = pic(data);
  msg.attachments!.push({ kind: 'image', data: 'data:/second.png' });
  const work = svc.processMessage(msg);
  try {
    const report = await within(work, 150);
    expect(write).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    expect(report.successCount).toBe(cached ? 1 : 0);
    expect(report.items.map(item => item.error)).toEqual([undefined, cached ? '识别超时（0.05 秒）' : undefined]);
    expect(msg._attachmentDescriptions?.[0]).toBe(cached ? '[图片描述] 海面' : undefined);
    expect(msg.attachments?.[0].description).toBe(cached ? '海面' : undefined);
    expect(msg.attachments?.[0].ref).toBeUndefined();
    if (see) expect(see).toHaveBeenCalledOnce();
  } finally {
    gate.resolve();
    await work;
  }
  await tick();
  const copy = { ...msg };
  await svc.processMessage(copy);
  expect(copy.attachments?.[0].ref).toBeUndefined();
});

it('缓存已命中，等待内联图落盘期间停用也不记成功', async () => {
  pngMediaRuntime();
  const gate = deferred();
  const stop = new AbortController();
  getMediaRuntime().storage.writeFile = () => gate.promise;
  rememberDescription('p/cached', PNG_DATA_URL, '花');
  const caps = visionMediaCaps(silentLogger(), [visionLLM('p/cached', () => '识别')]);
  caps.lifecycle = fixedRef({ signal: stop.signal } as LifecycleCap);
  const svc = new MediaServiceImpl(caps, cfg);
  const work = svc.processMessage(pic(PNG_DATA_URL));
  await tick();
  stop.abort();
  gate.resolve();
  expect((await work).successCount).toBe(0);
});

it('模型已经返回、识图结果尚未写回时停用，不计成功也不写缓存', async () => {
  pngMediaRuntime();
  const stop = new AbortController();
  const gate = deferred<string>();
  const caps = visionMediaCaps(silentLogger(), [visionLLM('p/stop', () => gate.promise)]);
  caps.lifecycle = fixedRef({ signal: stop.signal } as LifecycleCap);
  const key = 'attachments:/s/before-write.5709570957095709.png';
  const work = new MediaServiceImpl(caps, cfg).processMessage(pic(key));
  await tick();
  gate.resolve('花');
  // 等模型、处理器、限时等待依次交回，识图单元还没有采纳结果。
  await gate.promise;
  await Promise.resolve();
  await Promise.resolve();
  stop.abort();
  expect((await work).successCount).toBe(0);
  expect(lookupCachedDescription('p/stop', key)).toBeNull();
});

it('带参数的内联图按原字节识别并保存，存储路径中的编码标记不算内联数据', async () => {
  const files = new Map<string, string | Uint8Array>();
  setMediaRuntime({ storage: memoryStorage(files) as BoundStorage, network: {} as never, proc: {} as never });
  const svc = new MediaServiceImpl(visionMediaCaps(silentLogger(), [visionLLM('p/params', () => '图像')]), cfg);
  const msg = pic(PNG_DATA_URL.replace(';base64', ';name=a.png;charset=utf-8;base64'));
  const read = vi.spyOn(getMediaRuntime().storage, 'readFile');
  await svc.processMessage(msg);
  expect(read).not.toHaveBeenCalled();
  expect(msg.attachments![0].description).toBe('图像');
  expect(files.get(msg.attachments![0].ref!)).toEqual(new Uint8Array(PNG_BYTES));
  const path = 'data:/image;base64,YQ==';
  files.set(path, PNG_BYTES);
  expect(await svc.describeImage(path)).toBe('图像');
});

it('视频抽帧后进入识别时已释放源文件，模型不响应中止也不会占用目录', async () => {
  const dirs = new Set<string>();
  const gate = deferred<string>();
  const see = vi.fn(() => gate.promise);
  const proc = {
    async makeTempDir(name: string) {
      dirs.add(name);
      return {
        path: `/${name}`,
        uri: `tmp:/${name}`,
        cleanup: async () => {
          dirs.delete(name);
        },
      };
    },
    execFile: async () => ({ stdout: '2' }),
  };
  setMediaRuntime({
    proc: proc as never,
    storage: { readFile: async () => PNG_BYTES, writeFile: async () => {} } as never,
    network: {} as never,
  });
  const svc = new MediaServiceImpl(visionMediaCaps(silentLogger(), [visionLLM('p/release', see)]), cfg);
  try {
    const work = svc.processMessage({
      platform: 'onebot',
      sessionId: session,
      content: '视频',
      attachments: [{ kind: 'video', data: 'data:video/mp4;base64,YQ==' }],
    });
    await tick();
    expect(see).toHaveBeenCalledOnce();
    expect([...dirs]).toEqual([]);
    await work;
    expect([...dirs]).toEqual([]);
  } finally {
    gate.resolve('迟到');
  }
});

it('视频描述按是否转写音轨复用，关闭转写不影响只看画面的缓存', async () => {
  videoFiles();
  const see = vi.fn(() => '画面');
  const caps = recognitionCaps(silentLogger(), { see, hear: () => '声音' });
  const video = { ...cfg.video, mode: 'frames+asr' as const };
  const audio = { mode: 'enabled' as const };
  const source = 'data:video/mp4;name=clip.mp4;base64,Yw==';
  const describe = (settings: MediaConfigResolved) => new MediaServiceImpl(caps, settings).describeVideo(source);
  expect(await describe({ ...cfg, video, audio })).toBe('画面\n声音');
  expect(await describe(cfg)).toBe('画面');
  expect(await describe({ ...cfg, video })).toBe('画面');
  expect(await describe({ ...cfg, audio })).toBe('画面');
  expect(await describe({ ...cfg, video, audio })).toBe('画面\n声音');
  expect(see).toHaveBeenCalledTimes(2);
});

it('视频音轨转写只有空白时只交出画面描述', async () => {
  videoFiles();
  const hear = vi.fn(() => '   ');
  const svc = new MediaServiceImpl(recognitionCaps(silentLogger(), { see: () => '画面', hear }), {
    ...cfg,
    audio: { mode: 'enabled' },
    video: { ...cfg.video, mode: 'frames+asr', audioTrackPrefix: '音轨' },
  });
  expect(await svc.describeVideo('data:video/mp4;base64,Yg==')).toBe('画面');
  expect(hear).toHaveBeenCalledOnce();
});

it('没有可用的识图模型时，主动描述与入站视频只转写音轨，不探测画面帧', async () => {
  const files = new Map([['tmp:/virtual/audio.mp3', Buffer.alloc(256)]]);
  const inputs: string[] = [];
  setMediaRuntime({ storage: memoryStorage(files) as BoundStorage, proc: frameProcess(inputs), network: {} as never });
  const svc = new MediaServiceImpl(recognitionCaps(silentLogger(), { hear: () => '语音' }), {
    ...cfg,
    audio: { mode: 'enabled' },
    video: { ...cfg.video, mode: 'frames+asr' },
  });
  const data = 'data:video/mp4;base64,YQ==';
  expect(await svc.describeVideo(data)).toBe('语音');
  const msg: IncomingMessage = {
    sessionId: session,
    platform: 'test',
    content: '',
    attachments: [{ kind: 'video', data }],
  };
  await svc.processMessage(msg);
  expect(msg._attachmentDescriptions).toEqual(['语音']);
  expect(msg.attachments?.[0].description).toBe('语音');
  expect(inputs).toEqual([]);
});

it('视频源文件清理期间中止，抽出的帧也不再交给模型', async () => {
  const stop = new AbortController();
  const see = vi.fn(() => '画面');
  pngMediaRuntime();
  getMediaRuntime().proc = frameProcess();
  getMediaRuntime().proc.makeTempDir = (async (name: string) => ({
    path: '/virtual',
    uri: 'tmp:/virtual',
    cleanup: async () => {
      if (name === 'media-src') stop.abort();
    },
  })) as never;
  const svc = new MediaServiceImpl(recognitionCaps(silentLogger(), { see }), cfg);
  expect(await svc.describeVideo('data:video/mp4;base64,Yg==', { signal: stop.signal })).toBe('');
  expect(stop.signal.aborted).toBe(true);
  expect(see).not.toHaveBeenCalled();
});

it('视频需要音轨时先取完画面和音轨，再按画面、转写的顺序交出文字', async () => {
  const files = videoFiles();
  const hear = vi.fn(() => '语音');
  const svc = new MediaServiceImpl(recognitionCaps(silentLogger(), { see: () => '画面', hear }), {
    ...cfg,
    audio: { mode: 'enabled' },
    video: { ...cfg.video, mode: 'frames+asr', audioTrackPrefix: '声音' },
  });
  expect(await svc.describeVideo('data:video/mp4;name=a.mp4;base64,YQ==')).toBe('画面\n声音语音');
  files.delete('tmp:/virtual/audio.mp3');
  expect(await svc.describeVideo('data:video/mp4;name=b.mp4;base64,Yg==')).toBe('画面');
  expect(hear).toHaveBeenCalledOnce();
});

it('能数帧但抽帧报错时，到达识别退回整图', async () => {
  const files = new Map<string, string | Uint8Array>();
  const proc = {
    makeTempDir: async (name: string) => ({ path: `/${name}`, uri: `tmp:/${name}`, cleanup: async () => {} }),
    execFile: async (cmd: string) => {
      if (cmd === 'ffprobe') return { stdout: '2' };
      throw new Error('解码错误');
    },
  };
  setMediaRuntime({ storage: memoryStorage(files) as BoundStorage, proc: proc as never, network: {} as never });
  const svc = new MediaServiceImpl(visionMediaCaps(silentLogger(), [visionLLM('p/animated', () => '整图描述')]), cfg);
  const result = await svc.processMessage(pic(`data:image/gif;base64,${Buffer.from(gif(2)).toString('base64')}`));
  expect(result.items[0].description).toContain('整图描述');
});

it.each<[what: string, hear: (() => string) | undefined, description: string, error?: string]>([
  ['没有人声', () => '  \n', '[音频] 没有转写出文字，可能没有人声'],
  [
    '没有能转写的处理器',
    undefined,
    '[音频] 识别失败（没有能转写音频的模型或语音识别服务）',
    '没有能转写音频的模型或语音识别服务',
  ],
  [
    '转写出错',
    () => {
      throw new Error('音频转码失败');
    },
    '[音频：获取或识别失败，内容未知]',
    '音频转码失败',
  ],
])('语音没转写出文字时，描述位分开写：%s', async (_what, hear, description, error) => {
  const svc = new MediaServiceImpl(recognitionCaps(silentLogger(), { hear }), { ...cfg, audio: { mode: 'enabled' } });
  const msg: IncomingMessage = { ...base, attachments: [{ kind: 'audio', data: 'data:audio/wav;base64,BBBB' }] };
  const report = await svc.processMessage(msg);
  expect(msg._attachmentDescriptions).toEqual([description]);
  expect(report.successCount).toBe(0);
  expect(report.items[0].error).toBe(error);
});

describe('视频没识别出来时按原因写，抽出了音轨或帧的不写成缺 ffmpeg', () => {
  const failing = () => {
    throw new Error('语音服务回 401');
  };
  const caps = (logger = silentLogger()) => ({
    没有人声: recognitionCaps(logger, { hear: () => '' }),
    转写出错: recognitionCaps(logger, { hear: failing }),
    听语音的模型没返回内容: visionMediaCaps(logger, [visionLLM('p/ear', () => '', ['audio'])]),
    识图模型没返回内容: recognitionCaps(logger, { see: () => '' }),
    '识图模型没返回内容、转写出错': recognitionCaps(logger, { see: () => '', hear: failing }),
  });
  const video = 'data:video/mp4;name=d.mp4;base64,ZGRk';
  const cfgAsr: MediaConfigResolved = {
    ...cfg,
    audio: { mode: 'enabled' },
    video: { ...cfg.video, mode: 'frames+asr' },
  };
  beforeEach(
    () => void videoFiles().set('tmp:/virtual/audio.mp3', Buffer.concat([Buffer.from('ID3\x04'), Buffer.alloc(256)])),
  );

  it.each([
    ['没有人声', '[视频] 画面没有识别，声音里没有转写出文字（可能没有音轨或没有人声）', undefined],
    ['转写出错', '[视频：获取或识别失败，内容未知]', '语音服务回 401'],
    ['听语音的模型没返回内容', '[视频] 识别失败（识别模型没有返回内容）', '识别模型没有返回内容'],
    ['识图模型没返回内容', '[视频：获取或识别失败，内容未知]', '识别模型没有返回内容'],
    ['识图模型没返回内容、转写出错', '[视频：获取或识别失败，内容未知]', '识别模型没有返回内容'],
  ] as const)('到达识别：%s', async (what, description, error) => {
    const msg: IncomingMessage = { ...base, attachments: [{ kind: 'video', data: video }] };
    const report = await new MediaServiceImpl(caps()[what], cfgAsr).processMessage(msg);
    expect(msg._attachmentDescriptions).toEqual([description]);
    expect(report.items[0].error).toBe(error);
    expect(report.successCount).toBe(0);
  });

  it('describeVideo：转写出错时告警写真正的原因', async () => {
    const logger = silentLogger();
    const warn = vi.spyOn(logger, 'warn');
    expect(await new MediaServiceImpl(caps(logger).转写出错, cfgAsr).describeVideo(video)).toBe('');
    expect(warn.mock.calls).toEqual([['音频识别失败: 语音服务回 401']]);
  });
});

it('没有落盘别名的网址取图失败时只请求一次，成功后按这个网址查得到', async () => {
  const url = 'https://example.invalid/direct.png';
  const fetchUntrusted = vi
    .fn(async () => new Response(PNG_BYTES))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  setMediaRuntime({ storage: {} as never, network: { fetchUntrusted } as never, proc: {} as never });
  const svc = new MediaServiceImpl(recognitionCaps(silentLogger(), { see: () => '海面' }), cfg);
  await expect(svc.describeImage(url)).rejects.toThrow(new Error('图片没取到（example.invalid）：上游返回 404'));
  expect(fetchUntrusted).toHaveBeenCalledOnce();
  expect(await svc.describeImage(url)).toBe('海面');
  expect(svc.lookupDescription(url)).toBe('海面');
});

it.each([
  '到达',
  '按需',
])('%s识图优先读网址已落盘的图，那份不在了就取网址、按取到的内容记，不记到落盘那张上', async path => {
  const url = `https://example.invalid/alias-${path}.png`;
  const local = Buffer.from(sizedPng(3, 2));
  const remote = Buffer.from(sizedPng(2, 3));
  const files = new Map<string, Uint8Array>();
  const fetchUntrusted = vi.fn(async () => new Response(remote));
  setMediaRuntime({
    storage: memoryStorage(files) as BoundStorage,
    network: { fetchUntrusted } as never,
    proc: {} as never,
  });
  const model = visionLLM(`p/alias-${path}`, req => {
    const image = req.messages[0].images?.[0];
    if (image === `data:image/png;base64,${local.toString('base64')}`) return '落盘图';
    if (image === `data:image/png;base64,${remote.toString('base64')}`) return '网址新图';
    return '其他图片';
  });
  const caps = visionMediaCaps(silentLogger(), [model]);
  const svc = new MediaServiceImpl(caps, cfg);
  const ref = await caps.attachments.use.write(session, { kind: 'image', bytes: local }, { from: 'test' });
  svc.rememberDescriptionAlias(url, ref);
  const describe = async () => {
    if (path === '按需') return svc.describeImage(url);
    const msg = pic(url);
    await svc.processMessage(msg);
    return msg.attachments![0].description;
  };

  expect(await describe()).toBe('落盘图');
  expect(fetchUntrusted).not.toHaveBeenCalled();
  await clearDescriptionCache(undefined, ['image'], new AbortController().signal);
  svc.rememberDescriptionAlias(url, ref);
  files.delete(ref);
  expect(await describe()).toBe('网址新图');
  expect(svc.lookupDescription(ref)).toBeNull();
  expect(await describe()).toBe('网址新图');
  expect(fetchUntrusted).toHaveBeenCalledOnce();
});

it.each(['到达', '按需'])('%s识图期间网址指向另一张图，描述只写给开始时的图', async path => {
  const first = Buffer.from(sizedPng(3, 5));
  const second = Buffer.from(sizedPng(5, 3));
  const url = `https://example.invalid/${path}.png`;
  const gate = deferred<string>();
  const seen = deferred<void>();
  const model = visionLLM(`p/${path}`, req => {
    seen.resolve();
    expect(req.messages[0].images).toEqual([`data:image/png;base64,${first.toString('base64')}`]);
    return gate.promise;
  });
  const caps = visionMediaCaps(silentLogger(), [model]);
  const svc = new MediaServiceImpl(caps, { ...cfg, recognitionTimeoutMs: 2000 });
  setMediaRuntime({
    storage: memoryStorage(new Map()) as BoundStorage,
    network: { fetchUntrusted: async () => new Response(first) } as never,
    proc: {} as never,
  });
  const land = async (bytes: Buffer) => {
    const ref = await caps.attachments.use.write(session, { kind: 'image', bytes }, { from: 'onebot' });
    svc.rememberDescriptionAlias(url, ref);
    return ref;
  };
  const a = await land(first);
  const pending = path === '到达' ? svc.processMessage(pic(url)) : svc.describeImage(url);
  await seen.promise;
  const b = await land(second);
  gate.resolve('甲图');
  await pending;
  expect(svc.lookupDescription(b)).toBeNull();
  expect(svc.lookupDescription(a)).toBe('甲图');
});

it('同图同时落到两个会话，各自的语境描述记在各自的地址上', async () => {
  pngMediaRuntime();
  const caps = recognitionCaps(silentLogger(), { see: () => '语境描述' });
  const svc = new MediaServiceImpl(caps, { ...cfg, contextHistory: { enabled: true, maxMessages: 0 } });
  const messages = ['session-left', 'session-right'].map(sessionId => ({ ...pic(PNG_DATA_URL), sessionId }));
  await Promise.all(messages.map(msg => svc.processMessage(msg)));
  for (const msg of messages) {
    expect(lookupCachedDescription('p/eye', msg.attachments![0].ref!, msg.sessionId)).toBe('语境描述');
  }
});

it('网址视频优先读落盘的那份；那份不在了就取网址，不把结果记到落盘那段上', async () => {
  const files = videoFiles();
  const inputs: string[] = [];
  const runtime = getMediaRuntime();
  runtime.proc = frameProcess(inputs);
  const fetchUntrusted = vi.fn(async () => new Response('new'));
  runtime.network = { fetchUntrusted } as never;
  const url = 'https://example.invalid/clip.mp4';
  const ref = 'attachments:/s/clip.0123456789abcdef.mp4';
  const path = '/virtual/landed.mp4';
  const svc = new MediaServiceImpl(
    recognitionCaps(silentLogger(), { see: () => (inputs.at(-1) === path ? '落盘画面' : '网址画面') }),
    cfg,
  );
  runtime.storage.resolveLocalPath = async uri => {
    expect(uri).toBe(ref);
    return path;
  };
  const gone = 'https://example.invalid/gone.mp4';
  svc.rememberDescriptionAlias(gone, ref);
  expect(await svc.describeVideo(gone)).toBe('网址画面');
  expect(lookupCachedDescription('p/eye', ref, undefined, 'video')).toBeNull();
  files.set(ref, Buffer.from('clip'));
  svc.rememberDescriptionAlias(url, ref);
  expect(await svc.describeVideo(url)).toBe('落盘画面');
  expect(await svc.describeVideo(ref)).toBe('落盘画面');
  const msg: IncomingMessage = { ...base, attachments: [{ kind: 'video', data: url }] };
  await svc.processMessage(msg);
  expect(msg.attachments?.[0].description).toBe('落盘画面');
  expect(fetchUntrusted).toHaveBeenCalledOnce();
  expect(inputs).toEqual(['/virtual/source.bin', path]);
});

it('按需读视频时网址尚未登记，识别期间落盘的另一段视频不继承描述', async () => {
  videoFiles();
  getMediaRuntime().network = { fetchUntrusted: async () => new Response('clip') } as never;
  const url = 'https://example.invalid/first.mp4';
  const other = 'attachments:/s/other.0777077707770777.mp4';
  const svc = new MediaServiceImpl(
    recognitionCaps(silentLogger(), {
      see: () => {
        svc.rememberDescriptionAlias(url, other);
        return '原画面';
      },
    }),
    cfg,
  );
  expect(await svc.describeVideo(url)).toBe('原画面');
  expect(lookupCachedDescription('p/eye', other, undefined, 'video')).toBeNull();
});

it.each([
  '只描述动作变化',
  '',
])('到达动图与按需识别共用动图提示词「%s」和描述，普通视频用视频帧提示', async animatedPrompt => {
  videoFiles();
  const prompts: Array<string | null> = [];
  const model = visionLLM(`p/motion-${animatedPrompt.length}`, request => {
    prompts.push(request.messages[0].content);
    return '动作描述';
  });
  const svc = new MediaServiceImpl(visionMediaCaps(silentLogger(), [model]), {
    ...cfg,
    vision: { ...cfg.vision, prompt: '单图', batchPrompt: '图组' },
    video: { ...cfg.video, animatedPrompt, framesHint: '视频帧' },
  });
  const data = `data:image/gif;base64,${Buffer.from(gif(2)).toString('base64')}`;
  expect((await svc.processMessage(pic(data))).successCount).toBe(1);
  expect(await svc.describeImage(data)).toContain('动作描述');
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain(animatedPrompt || DEFAULT_VISION_BATCH_PROMPT);
  await svc.describeVideo('file:///virtual/test.mp4');
  expect(prompts[1]).toContain('单图');
  expect(prompts[1]).toContain('视频帧');
  expect(prompts[1]).not.toContain('只描述动作变化');
});

it('交给识图模型的是抽出的各帧：视频的帧一次全交，动图不交原图', async () => {
  const frames = [sizedPng(1, 1), sizedPng(2, 1)];
  const files = new Map(frames.map((frame, i) => [`tmp:/virtual/frame_000${i + 1}.png`, frame]));
  const proc = {
    makeTempDir: async () => ({ path: '/virtual', uri: 'tmp:/virtual', cleanup: async () => {} }),
    execFile: async () => ({ stdout: '2' }),
  };
  setMediaRuntime({ storage: memoryStorage(files) as BoundStorage, proc: proc as never, network: {} as never });
  const seen: string[][] = [];
  const model = visionLLM('p/all-frames', request => {
    seen.push(request.messages[0].images ?? []);
    return '画面';
  });
  const svc = new MediaServiceImpl(visionMediaCaps(silentLogger(), [model]), {
    ...cfg,
    video: { ...cfg.video, maxFrames: 2 },
    animatedImage: { maxFrames: 2 },
  });
  await svc.describeVideo('file:///virtual/clip.mp4');
  await svc.describeImage(`data:image/gif;base64,${Buffer.from(gif(2)).toString('base64')}`);
  const extracted = frames.map(frame => `data:image/png;base64,${Buffer.from(frame).toString('base64')}`);
  expect(seen).toEqual([extracted, extracted]);
});
