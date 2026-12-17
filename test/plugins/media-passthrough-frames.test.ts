import { Buffer } from 'node:buffer';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { processService } from '@aalis/api-process';
import { storage } from '@aalis/api-storage';
import { App, type Logger, provide } from '@aalis/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { llm } from '../../packages/api-llm/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { setMediaRuntime } from '../../packages/plugin-media/src/runtime.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { be32, bytes, chunk, gif, jpeg, le32, png, riffChunk, webp } from '../fixtures/file-heads.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { emptyMediaCaps, visionLLM, visionMediaCaps } from '../fixtures/service-ref.js';
import { boundNetwork } from '../helpers/bound-network.js';

// ════════════════════════════════════════════════════════════
// 交给主模型之前的出口变换（transformModelImages + agent:llm:before 中间件）：这一轮按看图方式交原图时静图规范化交出，动图
// 抽帧为多张静图 data URI，抽不出帧的不交；交不出的交回原因，中间件写进这条消息的正文、记 error；交识图模型的描述或看不了时
// 一张不交给主模型（识别是识图模型的职责，结果已在正文文字里）
// 要不要抽帧按来源的字节判：视频容器，或多帧的 GIF、APNG、动态 WebP；单帧 GIF 按静图。扩展名、data URL 写的类型与
// 适配器报的 mimeType 都不看。
// ════════════════════════════════════════════════════════════

const mocks = vi.hoisted(() => ({
  getFrameCount: vi.fn<(path: string) => Promise<number>>(),
  extractFrames: vi.fn<(path: string, indices: number[]) => Promise<string[]>>(),
  materializeBytes:
    vi.fn<(bytes: Uint8Array) => Promise<{ path: string; uri: string; cleanup: () => Promise<void> } | null>>(),
  cleanup: vi.fn(async () => {}),
}));

vi.mock(import('../../packages/plugin-media/src/ffmpeg.js'), async importOriginal => {
  const actual = await importOriginal();
  return {
    ...actual,
    getFrameCount: mocks.getFrameCount,
    extractFrames: mocks.extractFrames,
    materializeBytes: mocks.materializeBytes,
  };
});

import { type MediaConfigResolved, MediaServiceImpl } from '../../packages/plugin-media/src/service.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import { sessionTableManager } from '../fixtures/session-table.js';

const dataUrl = (mime: string, bytes: Uint8Array) => `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;

const ANIMATED_GIF = dataUrl('image/gif', gif(2));
const SINGLE_GIF = dataUrl('image/gif', gif(1));
const APNG = dataUrl('image/png', png(chunk('acTL', [...be32(2), ...be32(0)]), chunk('IDAT', [0])));
const STATIC_PNG = dataUrl('image/png', png(chunk('IDAT', [0])));
const STATIC_WEBP = dataUrl('image/webp', webp(riffChunk('VP8L', [0x2f, 0, 0, 0, 0])));
/** 存储里没有扩展名的两帧 GIF */
const NOEXT_REF = 'attachments:/s/image.0123456789abcdef';
/** 存储里扩展名写着 .png 的 JPEG 静图 */
const JPEG_REF = 'attachments:/s/image.fedcba9876543210.png';
const JPEG = jpeg();
/** 抽出的帧（各帧内容不同的 PNG） */
const FRAMES = [0, 1, 2, 3, 4].map(i => dataUrl('image/png', png(chunk('IDAT', [i]))));

/** makeSvc 建的服务记的 warn：每例之前由 vi.clearAllMocks 清空 */
const warn = vi.fn();

/** answer 给了时有识图模型（替身，按 answer 回话）；动图判定与抽帧都不碰服务 */
function makeSvc(recognizeOnArrival = false, answer?: ReturnType<typeof visionAnswering>): MediaServiceImpl {
  const cfg = {
    recognitionTimeoutMs: 60_000,
    vision: { recognizeOnArrival, background: true, maxTokens: 300 },
    animatedImage: { maxFrames: 5 },
    video: { mode: 'disabled', maxFrames: 2, framePrefix: '[画面] ' },
    audio: { mode: 'disabled' },
    contextHistory: { enabled: false },
  } as unknown as MediaConfigResolved;
  const logger = { info: vi.fn(), warn, debug: vi.fn() } as unknown as Logger;
  const caps = answer ? visionMediaCaps(logger, [answer.entry]) : emptyMediaCaps(logger);
  return new MediaServiceImpl(caps, cfg);
}

/** 网络服务的出口策略不只放行公网地址：只为连本机的上游桩（网址来源一组的上游在 127.0.0.1） */
let local: Awaited<ReturnType<typeof boundNetwork>>;
beforeAll(async () => {
  local = await boundNetwork({ policy: { blockPrivate: false } });
});
afterAll(() => local.stop());

beforeEach(() => {
  vi.clearAllMocks();
  mocks.materializeBytes.mockResolvedValue({
    path: '/tmp/zz-frames-src',
    uri: 'tmp:/zz-frames-src',
    cleanup: mocks.cleanup,
  });
  mocks.getFrameCount.mockResolvedValue(20);
  mocks.extractFrames.mockImplementation(async (_p, indices) => indices.map((_, i) => FRAMES[i]));
  // 存储里只有那张没有扩展名的两帧 GIF 与写着 .png 的 JPEG；上传的图照常落盘（写入不留），存储地址解析成同名的本机路径
  setMediaRuntime({
    proc: {} as never,
    storage: {
      readFile: async (uri: string) => {
        if (uri === NOEXT_REF) return gif(2);
        if (uri === JPEG_REF) return JPEG;
        throw Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
      },
      writeFile: async () => {},
      resolveLocalPath: async (uri: string) => `/zz-local/${uri.slice(uri.lastIndexOf('/') + 1)}`,
    } as never,
    network: local.network,
  });
});

describe('transformModelImages：原图交给主模型之前', () => {
  it('passthrough + 静图：原样，不抽帧', async () => {
    const svc = makeSvc();
    expect(await svc.transformModelImages([STATIC_PNG])).toEqual({ images: [STATIC_PNG], failures: [] });
    expect(mocks.materializeBytes).not.toHaveBeenCalled();
  });

  it('passthrough + 存储地址的静图：按读到的字节转成 data URL 交出，类型取判定结果，不按扩展名猜', async () => {
    const svc = makeSvc();
    expect((await svc.transformModelImages([JPEG_REF])).images).toEqual([dataUrl('image/jpeg', JPEG)]);
  });

  it('passthrough + 单帧 GIF：按静图规范化交出，不抽帧', async () => {
    const svc = makeSvc();
    expect((await svc.transformModelImages([SINGLE_GIF])).images).toEqual([SINGLE_GIF]);
    expect(mocks.getFrameCount).not.toHaveBeenCalled();
  });

  it.each([
    ['两帧 GIF 的 data URL', ANIMATED_GIF],
    ['APNG', APNG],
    ['没有扩展名的存储地址里的两帧 GIF', NOEXT_REF],
  ])('passthrough + %s：抽帧替换，并清理临时文件', async (_label, source) => {
    const svc = makeSvc();
    expect((await svc.transformModelImages([source])).images).toEqual(FRAMES);
    expect(mocks.cleanup).toHaveBeenCalledTimes(1);
  });

  it('passthrough：帧数受 animatedImage.maxFrames 截断（100 帧源 → 采样 5 个索引）', async () => {
    const svc = makeSvc();
    mocks.getFrameCount.mockResolvedValue(100);
    await svc.transformModelImages([ANIMATED_GIF]);
    const indices = mocks.extractFrames.mock.calls[0][1];
    expect(indices).toHaveLength(5);
  });

  it('临时文件写不出 / 抽不出帧：动图整张不交，交回原因与来源', async () => {
    const svc = makeSvc();
    const unframed = {
      images: [],
      failures: [{ reason: expect.stringContaining('动图抽不出帧'), source: ANIMATED_GIF }],
    };
    mocks.materializeBytes.mockResolvedValueOnce(null);
    expect(await svc.transformModelImages([ANIMATED_GIF])).toEqual(unframed);
    mocks.getFrameCount.mockResolvedValueOnce(0);
    expect(await svc.transformModelImages([ANIMATED_GIF])).toEqual(unframed);
  });

  it('passthrough：静图只交 PNG、JPEG、WebP 与 GIF，别的图片格式与认不出格式的丢掉，交回格式与来源', async () => {
    const svc = makeSvc();
    const bmp = dataUrl('image/bmp', bytes('BM', le32(0), le32(0), le32(54), le32(40)));
    const avif = dataUrl('image/avif', bytes(be32(16), 'ftyp', 'avif', be32(0)));
    const svg = dataUrl('image/svg+xml', bytes('<svg xmlns="http://www.w3.org/2000/svg"/>'));
    // 写着的类型不看：类型写成 png、文件头认不出的同样丢掉
    const svgAsPng = dataUrl('image/png', bytes('<svg xmlns="http://www.w3.org/2000/svg"/>'));
    const out = await svc.transformModelImages([
      STATIC_PNG,
      bmp,
      dataUrl('image/jpeg', JPEG),
      avif,
      STATIC_WEBP,
      svg,
      SINGLE_GIF,
      svgAsPng,
    ]);
    expect(out.images).toEqual([STATIC_PNG, dataUrl('image/jpeg', JPEG), STATIC_WEBP, SINGLE_GIF]);
    expect(out.failures).toEqual([
      { reason: expect.stringContaining('BMP'), source: bmp },
      { reason: expect.stringContaining('AVIF'), source: avif },
      { reason: expect.stringContaining('认不出格式'), source: svg },
      { reason: expect.stringContaining('认不出格式'), source: svgAsPng },
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('passthrough：每张图解码后至多 20 MiB，超过的丢掉，交回原因；data URL 与存储地址读出的图一样限', async () => {
    const svc = makeSvc();
    const limit = 20 * 1024 * 1024;
    const jpegOf = (size: number) => {
      const image = new Uint8Array(size);
      image.set(JPEG);
      return image;
    };
    // 正好 20 MiB 的 base64 末尾带一个填充的「=」：字节数要扣掉填充
    const atLimit = dataUrl('image/jpeg', jpegOf(limit));
    const overLimit = dataUrl('image/jpeg', jpegOf(limit + 1));
    const bigRef = 'attachments:/s/image.0000000000000000.jpg';
    setMediaRuntime({
      proc: {} as never,
      storage: {
        readFile: async (uri: string) => {
          if (uri === bigRef) return jpegOf(limit + 1);
          throw Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
        },
      } as never,
      network: local.network,
    });
    const out = await svc.transformModelImages([atLimit, overLimit, bigRef]);
    // 只比长度与是否同一串：直接比几十 MB 的串，断言失败时报不回结果
    expect(out.images.map(url => url.length)).toEqual([atLimit.length]);
    expect(out.images[0] === atLimit).toBe(true);
    expect(out.failures.map(f => f.reason)).toEqual([
      expect.stringContaining(String(limit + 1)),
      expect.stringContaining(String(limit + 1)),
    ]);
    expect(out.failures[0].source === overLimit).toBe(true);
    expect(out.failures[1].source).toBe(bigRef);
  });

  it('passthrough：合规的 data URL 再过一遍原样交出（看图工具直通交出的图，在交给主模型之前的中间件里还会过一遍）', async () => {
    const svc = makeSvc();
    const compliant = [STATIC_PNG, dataUrl('image/jpeg', JPEG), STATIC_WEBP, SINGLE_GIF];
    const once = await svc.transformModelImages(compliant);
    expect(once).toEqual({ images: compliant, failures: [] });
    expect(await svc.transformModelImages(once.images)).toEqual({ images: compliant, failures: [] });
  });

  it('混合列表保持顺序：静图不动、动图原位展开', async () => {
    const svc = makeSvc();
    mocks.extractFrames.mockResolvedValue(FRAMES.slice(0, 2));
    const out = await svc.transformModelImages([STATIC_PNG, ANIMATED_GIF, SINGLE_GIF]);
    expect(out.images).toEqual([STATIC_PNG, ...FRAMES.slice(0, 2), SINGLE_GIF]);
  });
});

describe('网址来源：先下载下来判，只下一次', () => {
  let server: Server;
  let origin: string;
  const requests: string[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      requests.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(req.url === '/anim' ? gif(2) : png(chunk('IDAT', [0])));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise(resolve => server.close(resolve));
  });

  it('静图按下到的字节转成 data URL 交出，类型取判定结果；没有扩展名的两帧 GIF 抽帧', async () => {
    const svc = makeSvc();
    requests.length = 0;
    const out = await svc.transformModelImages([`${origin}/still`, `${origin}/anim`]);
    expect(out.images).toEqual([STATIC_PNG, ...FRAMES]);
    expect(requests, '每张只下一次').toEqual(['/still', '/anim']);
  });

  it('到达识别命中缓存时不再下载来源，描述位与第一次同一形态', async () => {
    const vision = visionAnswering(() => '一张图');
    const svc = makeSvc(true, vision);
    requests.length = 0;
    const url = `${origin}/cached-still`;
    const first = await svc.processMessage(imageMessage(url));
    const second = await svc.processMessage(imageMessage(url));
    expect(requests).toEqual(['/cached-still']);
    expect(vision.modes).toEqual(['single']);
    expect(second.items[0].description).toBe(first.items[0].description);
  });
});

/** 识图模型替身：按识别模式（多张图是帧的合并识别）回一句，记下每次的模式与交来的图 */
function visionAnswering(answer: (mode: string) => string) {
  const modes: string[] = [];
  const sent: string[] = [];
  const entry = visionLLM('p/eye', req => {
    const images = req.messages[0]?.images ?? [];
    const mode = images.length > 1 ? 'combined' : 'single';
    modes.push(mode);
    sent.push(...images);
    return answer(mode);
  });
  return { entry, modes, sent };
}

/** 一条只带一张图的入站消息（每次新建：同一条消息对象只处理一次） */
const imageMessage = (data: string) =>
  ({
    sessionId: 's',
    platform: 'test',
    content: '',
    attachments: [{ kind: 'image', data }],
  }) as unknown as IncomingMessage;

describe('到达识别（recognizeOnArrival）按字节判动图', () => {
  it('单帧 GIF（适配器报的 mimeType 是 image/gif）走单图识别，不抽帧', async () => {
    const vision = visionAnswering(() => '一张图');
    const { modes } = vision;
    const svc = makeSvc(true, vision);
    const msg = {
      sessionId: 's',
      platform: 'test',
      content: '',
      attachments: [{ kind: 'image', data: SINGLE_GIF, mimeType: 'image/gif' }],
    } as unknown as IncomingMessage;
    await svc.processMessage(msg);
    expect(modes).toEqual(['single']);
    expect(mocks.getFrameCount).not.toHaveBeenCalled();
  });

  it('到达的动图按动图帧数上限合并识别，描述位带落盘引用', async () => {
    const vision = visionAnswering(() => '一段动图');
    const svc = makeSvc(true, vision);
    const report = await svc.processMessage(imageMessage(dataUrl('image/gif', gif(3))));
    expect(vision.modes).toEqual(['combined']);
    expect(vision.sent).toEqual(FRAMES);
    expect(report.items[0].description).toMatch(
      /^\[图片: \[画面］ 一段动图 \| ref:attachments:\/[^/]+\/image\.[0-9a-f]{16}\.gif\]$/,
    );
  });

  it('动图抽不出帧：退回整图识别，不写视频的失败说明', async () => {
    mocks.getFrameCount.mockResolvedValue(0);
    const vision = visionAnswering(() => '一张图');
    const svc = makeSvc(true, vision);
    const report = await svc.processMessage(imageMessage(dataUrl('image/gif', gif(4))));
    expect(vision.modes).toEqual(['single']);
    expect(report.items[0].description).toMatch(/^\[图片: 一张图 \| ref:attachments:\//);
  });

  it('动图抽不出帧、整图也没识别出：不进缓存，下一条照样重试', async () => {
    mocks.getFrameCount.mockResolvedValue(0);
    const svc = makeSvc(
      true,
      visionAnswering(() => ''),
    );
    const data = dataUrl('image/gif', gif(5));
    await svc.processMessage(imageMessage(data));
    await svc.processMessage(imageMessage(data));
    expect(mocks.getFrameCount).toHaveBeenCalledTimes(2);
  });
});

describe('describeImage 按字节判动图', () => {
  it('动图抽不出帧：退回整图识别', async () => {
    mocks.getFrameCount.mockResolvedValue(0);
    const vision = visionAnswering(() => '一张图');
    const svc = makeSvc(false, vision);
    expect(await svc.describeImage(dataUrl('image/gif', gif(6)), { noCache: true })).toBe('一张图');
    expect(vision.modes).toEqual(['single']);
  });

  it('存储地址的静图：按读到的字节转成 data URL 交给识别，类型取判定结果，不按扩展名猜', async () => {
    const vision = visionAnswering(() => '一张图');
    const svc = makeSvc(false, vision);
    await svc.describeImage(JPEG_REF, { noCache: true });
    expect(vision.sent).toEqual([dataUrl('image/jpeg', JPEG)]);
  });

  it('给了本地缓存路径：从它读字节判动图，不下载网址', async () => {
    const guarded = await boundNetwork();
    onTestFinished(() => guarded.stop());
    setMediaRuntime({
      proc: {
        readExternalFile: async (uri: string) => {
          if (uri === 'file:///zz-cache/local.gif') return gif(2);
          throw new Error(`没有这个文件：${uri}`);
        },
      } as never,
      storage: {} as never,
      network: guarded.network,
    });
    const vision = visionAnswering(() => '一段动图');
    const svc = makeSvc(false, vision);
    // 网址指向本机：网络服务的出口策略拒内网地址，读它的话拿不到字节
    await svc.describeImage('http://127.0.0.1:9/remote.gif', { localPath: '/zz-cache/local.gif', noCache: true });
    expect(vision.modes).toEqual(['combined']);
  });
});

describe('agent:llm:before 中间件接线', () => {
  /** media 记的 error */
  const errors: string[] = [];
  beforeEach(() => {
    errors.length = 0;
  });

  /** 装一份真 media：process / storage 是它的 required 依赖，不放桩它停在 pending、中间件不挂 */
  async function bootMedia(visionMode: string, capabilities = ['chat']) {
    const hub = new LogHub();
    hub.onEntry(entry => {
      if (entry.level === 'error') errors.push(entry.message);
    });
    const app = new App({ logger: new DefaultLogger('app', 'error', hub) });
    await registerHubs(app);
    const host = app.bind({ provide, hooks });
    host.provide.use(processService, {} as never);
    host.provide.use(sessionManager, sessionTableManager([]));
    host.provide.use(storage, {} as never);
    // media 自己取得到的对话模型：看图方式不看它，只看钩子交来的 acceptsImages
    host.provide.use(llm, { id: 'm', capabilities } as never, { entryId: 'zz-p/m' });
    const media = (await import('../../packages/plugin-media/src/index.js')).default;
    await registerNetwork(app);
    await app.plugins.register(media, { visionMode });
    if (app.plugins.getPlugin(media.name)?.state !== 'active') throw new Error('plugin-media 未激活');
    return { app, host };
  }

  async function runHookWith(visionMode: string, dryRun: boolean, acceptsImages = true, capabilities?: string[]) {
    const { app, host } = await bootMedia(visionMode, capabilities);
    const data = {
      messages: [
        { role: 'system' as const, content: '头' },
        { role: 'user' as const, content: '先到的输入', images: [ANIMATED_GIF] },
        { role: 'user' as const, content: '后到的输入', images: [ANIMATED_GIF, STATIC_PNG] },
      ],
      tools: [],
      sessionId: 's',
      acceptsImages,
      dryRun,
    };
    await host.hooks.use.run('agent:llm:before', data as never);
    await app.stop();
    return data;
  }

  it('看图方式主模型、主模型能看图：这一轮各条带图的 user 消息里的动图都被抽帧替换（历史消息不带图）', async () => {
    const data = await runHookWith('main', false);
    expect(data.messages[2].images).toEqual([...FRAMES, STATIC_PNG]);
    expect(data.messages[1].images).toEqual(FRAMES);
  });

  it('dryRun 估算轮：跳过变换', async () => {
    const data = await runHookWith('main', true);
    expect(data.messages[2].images).toEqual([ANIMATED_GIF, STATIC_PNG]);
  });

  it('看图方式识图模型：主模型能看图也把这一轮各条 user 的 images 清空（主模型不重复识别）', async () => {
    const data = await runHookWith('model', false);
    expect(data.messages[2].images).toEqual([]);
    expect(data.messages[1].images).toEqual([]);
  });

  it('auto：只按这一轮交来的 acceptsImages 判，不查 media 自己取得到的模型：不能看图清空 user 的 images，能看图抽帧交出', async () => {
    const blind = await runHookWith('auto', false, false, ['chat', 'vision']);
    expect(blind.messages[2].images).toEqual([]);
    const sees = await runHookWith('auto', false, true, ['chat']);
    expect(sees.messages[2].images).toEqual([...FRAMES, STATIC_PNG]);
  });

  it.each([
    ['不识别', 'off', true],
    ['主模型、主模型不能看图', 'main', false],
  ])('看不了（%s）：这一轮各条 user 的 images 清空', async (_label, visionMode, acceptsImages) => {
    const data = await runHookWith(visionMode, false, acceptsImages);
    expect(data.messages[1].images).toEqual([]);
    expect(data.messages[2].images).toEqual([]);
  });

  it('交不出的图：这条消息（user 与 tool 一样）的正文后面另起一行写明几张、为什么，不用她自己找原文件或转码，记一条 error；交得出的照交', async () => {
    const { app, host } = await bootMedia('main');
    mocks.materializeBytes.mockResolvedValue(null);
    const bmp = dataUrl('image/bmp', bytes('BM', le32(0), le32(0), le32(54), le32(40)));
    const data = {
      messages: [
        { role: 'user' as const, content: '看看', images: [STATIC_PNG, ANIMATED_GIF, bmp] },
        { role: 'tool' as const, content: '{"ok":true}', toolCallId: 'c1', images: [bmp] },
        { role: 'user' as const, content: '', images: [bmp] },
      ],
      tools: [],
      sessionId: 's',
      acceptsImages: true,
      dryRun: false,
    };
    await host.hooks.use.run('agent:llm:before', data as never);
    expect(data.messages[0].images).toEqual([STATIC_PNG]);
    expect(data.messages[0].content).toMatch(
      /^看看\n\[1 张图已随这条消息交给你，不用再调 analyze_image 看\]\n\[2 张图交不出：动图抽不出帧[^；]*；格式是 BMP[^\]]*\]$/,
    );
    expect(data.messages[1].images).toEqual([]);
    expect(data.messages[1].content).toMatch(/^\{"ok":true\}\n\[1 张图交不出：格式是 BMP/);
    // 只有图、没写字的：正文就是这一行
    expect(data.messages[2].content).toBe(
      '[1 张图交不出：格式是 BMP，主模型只收 PNG、JPEG、WebP 与 GIF。不用自己去找原文件或转码，照实告诉用户就行]',
    );
    expect(errors).toEqual([
      expect.stringContaining('session=s'),
      expect.stringContaining(bmp.slice(0, 40)),
      expect.stringContaining(bmp.slice(0, 40)),
    ]);
    await app.stop();
  });

  it('交原图：这条输入附的图交出了的，正文后面另起一行写明已随消息交给她、不用再调 analyze_image 看；工具结果、交描述与看不了的不写', async () => {
    const delivered = await runHookWith('main', false);
    expect(delivered.messages[1].content).toBe('先到的输入\n[1 张图已随这条消息交给你，不用再调 analyze_image 看]');
    expect(delivered.messages[2].content).toBe('后到的输入\n[2 张图已随这条消息交给你，不用再调 analyze_image 看]');
    for (const [visionMode, acceptsImages] of [
      ['model', true],
      ['main', false],
    ] as const) {
      const data = await runHookWith(visionMode, false, acceptsImages);
      expect(data.messages.map(m => m.content)).toEqual(['头', '先到的输入', '后到的输入']);
    }
    const { app, host } = await bootMedia('main');
    const tool = {
      messages: [{ role: 'tool' as const, content: '{"ok":true}', toolCallId: 'c1', images: [STATIC_PNG] }],
      tools: [],
      sessionId: 's',
      acceptsImages: true,
      dryRun: false,
    };
    await host.hooks.use.run('agent:llm:before', tool as never);
    await app.stop();
    expect(tool.messages[0]).toMatchObject({ content: '{"ok":true}', images: [STATIC_PNG] });
  });

  it('工具循环重跑钩子：同一份 images 只变换一次（成功不重做，失败不重试、原因不重复写）', async () => {
    const { app, host } = await bootMedia('main');

    // 失败形态：临时文件写不出 → 这张不交
    mocks.materializeBytes.mockResolvedValue(null);
    const data = {
      messages: [{ role: 'user' as const, content: '当前', images: [ANIMATED_GIF] }],
      tools: [],
      sessionId: 's',
      acceptsImages: true,
      dryRun: false,
    };
    await host.hooks.use.run('agent:llm:before', data as never);
    expect(data.messages[0].images).toEqual([]);
    // 工具循环第二、三轮重跑同一钩子：不得再次尝试抽帧，正文里的原因只有一行
    await host.hooks.use.run('agent:llm:before', data as never);
    await host.hooks.use.run('agent:llm:before', data as never);
    expect(mocks.materializeBytes).toHaveBeenCalledTimes(1);
    expect(data.messages[0].content.match(/交不出/g)).toHaveLength(1);
    await app.stop();
  });

  it('按 images 数组认变换过的：浅拷贝的消息带着变换过的图不再变换；同一条消息换上新的图照样变换', async () => {
    const { app, host } = await bootMedia('main');
    const message = { role: 'user' as const, content: '当前', images: [ANIMATED_GIF] };
    const data = { messages: [message], tools: [], sessionId: 's', acceptsImages: true, dryRun: false };
    await host.hooks.use.run('agent:llm:before', data as never);
    expect(message.images).toEqual(FRAMES);
    // 变换过的那一份原样留着（再变换会换成一个新数组）
    const delivered = message.images;
    await host.hooks.use.run('agent:llm:before', data as never);
    expect(message.images).toBe(delivered);
    data.messages = [{ ...message }];
    await host.hooks.use.run('agent:llm:before', data as never);
    expect(data.messages[0].images).toBe(delivered);
    expect(mocks.extractFrames).toHaveBeenCalledTimes(1);
    message.images = [ANIMATED_GIF];
    data.messages = [message];
    await host.hooks.use.run('agent:llm:before', data as never);
    expect(mocks.extractFrames).toHaveBeenCalledTimes(2);
    expect(message.images).toEqual(FRAMES);
    await app.stop();
  });

  it('tool 消息里的图（工具交回的）固定按交原图变换一次：看图方式是识图模型时照样交出，user 的图照旧按看图方式', async () => {
    const { app, host } = await bootMedia('model');
    const bmp = dataUrl('image/bmp', bytes('BM', le32(0), le32(0), le32(54), le32(40)));
    const data = {
      messages: [
        { role: 'user' as const, content: '看看', images: [STATIC_PNG] },
        { role: 'tool' as const, content: '{"ok":true}', toolCallId: 'c1', images: [ANIMATED_GIF, STATIC_PNG, bmp] },
      ],
      tools: [],
      sessionId: 's',
      acceptsImages: true,
      dryRun: false,
    };
    await host.hooks.use.run('agent:llm:before', data as never);
    expect(data.messages[0].images).toEqual([]);
    expect(data.messages[1].images).toEqual([...FRAMES, STATIC_PNG]);
    // 插进来的输入与工具循环会让钩子在同一批消息上重跑：已变换的不再变换
    await host.hooks.use.run('agent:llm:before', data as never);
    expect(mocks.extractFrames).toHaveBeenCalledTimes(1);
    expect(data.messages[1].images).toEqual([...FRAMES, STATIC_PNG]);
    await app.stop();
  });
});
