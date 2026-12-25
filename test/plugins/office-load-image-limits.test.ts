import { Buffer } from 'node:buffer';
import { createServer, type Server } from 'node:http';
import { Readable } from 'node:stream';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Network } from '../../packages/api-network/src/index.js';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { App } from '../../packages/core/src/index.js';
import { DocSessionManager } from '../../packages/plugin-office/src/session.js';
import { registerDocxTools } from '../../packages/plugin-office/src/tools/docx.js';
import { registerPptTools } from '../../packages/plugin-office/src/tools/pptx.js';
import { loadImage } from '../../packages/plugin-office/src/utils.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { localDeps } from '../fixtures/local-deps.js';
import { networkFor, registerNetwork } from '../fixtures/network.js';
import { toolContext } from '../fixtures/tool-call.js';
import { webStream } from '../fixtures/web-stream.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// doc_add_image / ppt_add_image 的图片：
//   - 远程下载与 plugin-media、ASR 同口径：带 15 秒超时信号、20 MiB 流式限额（慢速对端不让整轮工具调用一直阻塞，超大响应
//     不整块读进内存）；另接这次工具调用的中止信号，回合中止时下载随之断开
//   - 格式按文件头认，不看扩展名与 Content-Type；不是图片的拒绝，Word 与 PPT 嵌不进的格式明确报错，不产出打不开的文档
//   - 本机来源与文件工具同一做法：接在当前目录后，按读交判定，经本机文件视图读；与 plugin-image-sender 同口径最多读 100 MiB
// ════════════════════════════════════════════════════════════

const MIB = 1024 * 1024;
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const JPEG = Buffer.from('ffd8ffe000104a464946', 'hex');
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([26, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);
/** 'BM'、文件长度、保留字、像素偏移与 40 字节的 DIB 头长度 */
const BMP = Buffer.from('424d3a0000000000000036000000280000000000', 'hex');

let app: App;
let network: Network;
let server: Server;
let base: string;
/** /hang 只收不回：收到与断开了的次数 */
const hang = { requested: 0, closed: 0 };

beforeAll(async () => {
  app = new App({ logger: silentLogger() });
  await registerNetwork(app, { policy: { blockPrivate: false } }); // 只为连本机测试服务
  network = await networkFor(app, 'office-images');
  server = createServer((req, res) => {
    if (req.url === '/hang') {
      hang.requested++;
      req.on('close', () => {
        hang.closed++;
      });
      return;
    }
    if (req.url === '/ok.png') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(PNG);
      return;
    }
    if (req.url === '/mislabeled.png') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(JPEG);
      return;
    }
    if (req.url === '/text.png') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end('not an image');
      return;
    }
    if (req.url === '/big-chunked') {
      // 不带 Content-Length（分块传输）：只有流式累计才能在读完之前发现超限
      res.writeHead(200, { 'content-type': 'image/png' });
      Readable.from(Array.from({ length: 21 }, () => Buffer.alloc(MIB))).pipe(res);
      return;
    }
    if (req.url === '/big-declared') {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(21 * MIB) });
      Readable.from(Array.from({ length: 21 }, () => Buffer.alloc(MIB))).pipe(res);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await app.stop();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** 网址来源只经触及判联网：替身一律放行 */
const netOnly = localDeps('/w');
const CTX = toolContext({ sessionId: 's' });

describe('office loadImage：远程图片下载', () => {
  it('超过 20 MiB 的响应在读完之前被拒（无 Content-Length 按流式累计，有则按声明值）', async () => {
    // 只取错误文案断言：若误放行，把 21 MiB 的 Buffer 交给断言库会在格式化失败信息时耗尽内存
    const failure = (path: string) =>
      loadImage(netOnly, network, `${base}${path}`, CTX).then(
        () => '未拒绝',
        (err: unknown) => (err instanceof Error ? err.message : String(err)),
      );
    expect(await failure('/big-chunked')).toMatch(/图片过大/);
    expect(await failure('/big-declared')).toMatch(/图片过大/);
  });

  it('下载请求带 15 秒超时信号；正常大小照常返回内容与格式', async () => {
    let signal: AbortSignal | undefined;
    const watched = {
      fetchUntrusted: (url: string, init?: RequestInit) => {
        signal = init?.signal ?? undefined;
        return network.fetchUntrusted(url, init);
      },
    };
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const r = await loadImage(netOnly, watched, `${base}/ok.png`, CTX);
    expect(PNG.equals(r.buffer)).toBe(true);
    expect(r.format.format).toBe('PNG');
    expect(signal, '下载未带 AbortSignal，慢速对端会让整轮工具调用一直阻塞').toBeInstanceOf(AbortSignal);
    const i = timeoutSpy.mock.results.findIndex(res => res.value === signal);
    expect(i, '下载信号不是 AbortSignal.timeout 造的').toBeGreaterThanOrEqual(0);
    expect(timeoutSpy.mock.calls[i]).toEqual([15_000]);
  });

  it('协议名大写的网址同样按网址下载（协议名不分大小写），不当成相对路径去读存储', async () => {
    const r = await loadImage(netOnly, network, `${base.replace('http://', 'HTTP://')}/ok.png`, CTX);
    expect(PNG.equals(r.buffer)).toBe(true);
  });

  it('非 2xx 响应先取消响应体再报错，不占着连接', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull() {}, // 对端不再发数据：不取消的话流一直不结束
      cancel() {
        cancelled = true;
      },
    });
    const notFound = { fetchUntrusted: async () => new Response(body, { status: 404 }) };
    await expect(loadImage(netOnly, notFound, `${base}/missing.png`, CTX)).rejects.toThrow('图片下载失败：404');
    expect(cancelled, '没读的响应体没有取消').toBe(true);
  });
});

/** 本机依赖替身（当前目录 /w）：本机文件视图只读，每个路径按读流读出 files 里的字节，记下读过的路径 */
function localWith(files: Record<string, Buffer>) {
  const reads: string[] = [];
  const local = localDeps('/w', {
    createReadStream: async (path: string) => {
      reads.push(path);
      const data = files[path];
      if (!data) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
      return webStream([data]);
    },
  });
  return { local, reads };
}

describe('office loadImage：本机来源限量读', () => {
  it('超过 100 MiB 的本机文件读到上限就停、报图片过大，不整份读进内存', async () => {
    // 1 GiB 的文件：整份读与按读流读各记下交出了多少字节
    let served = 0;
    const local = localDeps('/w', {
      readFile: async () => {
        served += 1024 * MIB;
        return Buffer.from('<1 GiB 的内容>');
      },
      createReadStream: async () =>
        webStream(
          (function* () {
            for (let i = 0; i < 1024; i++) {
              served += MIB;
              yield Buffer.alloc(MIB);
            }
          })(),
        ),
    });
    const failure = await loadImage(local, network, 'huge.png', CTX).then(
      () => '未拒绝',
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    expect(failure).toMatch(/图片过大/);
    expect(failure).toContain(`> ${100 * MIB}`);
    expect(served).toBeLessThanOrEqual(102 * MIB);
  });
});

describe('office loadImage：格式按文件头认', () => {
  it('扩展名写成 .png 的 JPEG：本机与网址来源都按 JPEG 收下', async () => {
    const { local } = localWith({ '/w/pic.png': JPEG });
    expect((await loadImage(local, network, '/w/pic.png', CTX)).format.format).toBe('JPEG');
    expect((await loadImage(netOnly, network, `${base}/mislabeled.png`, CTX)).format.format).toBe('JPEG');
  });

  it('类型头写着 image/png、内容是文本：报不是图片', async () => {
    await expect(loadImage(netOnly, network, `${base}/text.png`, CTX)).rejects.toThrow('不是图片');
  });

  it('相对路径接在当前目录后，绝对路径原样，都经本机文件视图读', async () => {
    const { local, reads } = localWith({ '/w/a/pic.png': PNG, '/abs/x.png': PNG });
    expect((await loadImage(local, network, 'a/pic.png', CTX)).format.format).toBe('PNG');
    expect((await loadImage(local, network, '/abs/x.png', CTX)).format.format).toBe('PNG');
    expect(reads).toEqual(['/w/a/pic.png', '/abs/x.png']);
  });
});

describe('doc_add_image / ppt_add_image：嵌不进的格式明确报错', () => {
  const files = { '/w/pic.webp': WEBP, '/w/pic.bmp': BMP, '/w/pic.png': JPEG };

  function tools(register: typeof registerDocxTools | typeof registerPptTools, sessions = new DocSessionManager()) {
    const out: Record<string, Omit<RegisteredTool, 'pluginName'>> = {};
    register(
      stubBoundTools({
        onRegister: t => {
          out[t.definition.function.name] = t;
        },
      }),
      sessions,
      localWith(files).local,
      network,
      'Aalis',
    );
    return out;
  }
  const ctx = toolContext({ sessionId: 's', selection: undefined });

  it('Word：WebP 报不支持，扩展名写错的 JPEG 照常插入', async () => {
    const docx = tools(registerDocxTools);
    const { docId } = JSON.parse((await docx.doc_create.handler({ filename: 'a.docx' }, ctx)) as string);
    await expect(docx.doc_add_image.handler({ docId, source: 'pic.webp' }, ctx)).rejects.toThrow(
      'Word 文档不支持 WebP 图片',
    );
    expect(String(await docx.doc_add_image.handler({ docId, source: 'pic.png' }, ctx))).toContain('图片已添加');
  });

  it('PPT：WebP 与 BMP 报不支持，扩展名写错的 JPEG 按 image/jpeg 插入', async () => {
    const sessions = new DocSessionManager();
    const ppt = tools(registerPptTools, sessions);
    const { docId } = JSON.parse((await ppt.ppt_create.handler({ filename: 'a.pptx' }, ctx)) as string);
    await ppt.ppt_add_slide.handler({ docId }, ctx);
    const slide = (sessions.require(docId).doc as { slides: Array<{ addImage: (o: { data: string }) => unknown }> })
      .slides[0];
    const added = vi.spyOn(slide, 'addImage');
    await expect(ppt.ppt_add_image.handler({ docId, source: 'pic.webp' }, ctx)).rejects.toThrow('PPT 不支持 WebP 图片');
    await expect(ppt.ppt_add_image.handler({ docId, source: 'pic.bmp' }, ctx)).rejects.toThrow('PPT 不支持 BMP 图片');
    await ppt.ppt_add_image.handler({ docId, source: 'pic.png' }, ctx);
    expect(added.mock.calls.map(([o]) => o.data.slice(0, 18))).toEqual(['image/jpeg;base64,']);
  });
});

describe('doc_add_image / ppt_add_image：打开的文档里插的图片合计最多 100 MiB', () => {
  /** PNG 文件头补到 mib MiB */
  const sized = (mib: number) => Buffer.concat([PNG, Buffer.alloc(mib * MIB - PNG.length)]);
  const files = { '/w/60.png': sized(60), '/w/40.png': sized(40), '/w/small.png': PNG };
  const TOO_MUCH = '打开的文档里插的图片合计会超过 100 MiB，没有插入；请先保存一些文档（保存后释放）再插';

  /** 同一份文档会话里开一份 Word、一份有一页幻灯片的 PPT */
  async function opened() {
    const sessions = new DocSessionManager();
    const out: Record<string, Omit<RegisteredTool, 'pluginName'>> = {};
    const onRegister = (t: Omit<RegisteredTool, 'pluginName'>) => {
      out[t.definition.function.name] = t;
    };
    registerDocxTools(stubBoundTools({ onRegister }), sessions, localWith(files).local, network, 'Aalis');
    registerPptTools(stubBoundTools({ onRegister }), sessions, localWith(files).local, network);
    const ctx = toolContext({ sessionId: 's' });
    const call = async (name: string, args: Record<string, unknown>) => String(await out[name].handler(args, ctx));
    const doc: string = JSON.parse(await call('doc_create', { filename: 'a.docx' })).docId;
    const ppt: string = JSON.parse(await call('ppt_create', { filename: 'a.pptx' })).docId;
    await call('ppt_add_slide', { docId: ppt });
    const slide = (sessions.require(ppt).doc as { slides: Array<{ addImage: (o: object) => unknown }> }).slides[0];
    return { sessions, call, doc, ppt, added: vi.spyOn(slide, 'addImage') };
  }
  type Opened = Awaited<ReturnType<typeof opened>>;

  it('Word 与 PPT 合计：正好 100 MiB 收下，再多一张报错、两边都不插入', async () => {
    const { sessions, call, doc, ppt, added } = await opened();
    expect(await call('doc_add_image', { docId: doc, source: '60.png', width: 10, height: 10 })).toContain(
      '图片已添加',
    );
    expect(await call('ppt_add_image', { docId: ppt, source: '40.png' })).toContain('图片已添加');
    await expect(call('doc_add_image', { docId: doc, source: 'small.png', width: 10, height: 10 })).rejects.toThrow(
      TOO_MUCH,
    );
    await expect(call('ppt_add_image', { docId: ppt, source: 'small.png' })).rejects.toThrow(TOO_MUCH);
    expect((sessions.require(doc).doc as { state: { sections: unknown[] } }).state.sections).toHaveLength(1);
    expect(added).toHaveBeenCalledTimes(1);
  });

  // Word 里插了 60 MiB、PPT 里插了 40 MiB，合计已满；Word 那份关掉之后，PPT 正好再插得下 60 MiB，再多一张不行
  it.each([
    ['保存（释放会话）', async ({ sessions, doc }: Opened) => sessions.remove(doc)],
    [
      '30 分钟没动过期',
      async ({ call, ppt }: Opened) => {
        vi.advanceTimersByTime(29 * 60 * 1000);
        await call('ppt_add_slide', { docId: ppt });
        vi.advanceTimersByTime(60 * 1000);
      },
    ],
    [
      '超过 50 份时作为最久没动的被逐出',
      async ({ call, ppt }: Opened) => {
        await call('ppt_add_slide', { docId: ppt });
        for (let i = 0; i < 49; i++) await call('doc_create', { filename: 'zz.docx' });
      },
    ],
  ])('关掉的一份空出它插的图片，不多不少：%s', async (_, close) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const opened_ = await opened();
      const { sessions, call, doc, ppt } = opened_;
      await call('doc_add_image', { docId: doc, source: '60.png', width: 10, height: 10 });
      await call('ppt_add_image', { docId: ppt, source: '40.png' });
      await expect(call('ppt_add_image', { docId: ppt, source: 'small.png' })).rejects.toThrow(TOO_MUCH);

      await close(opened_);
      expect(() => sessions.require(doc)).toThrow('文档不存在或已过期');
      expect(await call('ppt_add_image', { docId: ppt, source: '60.png' })).toContain('图片已添加');
      await expect(call('ppt_add_image', { docId: ppt, source: 'small.png' })).rejects.toThrow(TOO_MUCH);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('doc_add_image / ppt_add_image：下载随这次调用中止', () => {
  it.each([
    ['doc_add_image', registerDocxTools, 'doc_create', 'a.docx'],
    ['ppt_add_image', registerPptTools, 'ppt_create', 'a.pptx'],
  ] as const)('%s 下载途中中止：到上游的请求随之断开，调用以中止原因拒绝', async (name, register, create, filename) => {
    const out: Record<string, Omit<RegisteredTool, 'pluginName'>> = {};
    const sessions = new DocSessionManager();
    const onRegister = (t: Omit<RegisteredTool, 'pluginName'>) => {
      out[t.definition.function.name] = t;
    };
    register(stubBoundTools({ onRegister }), sessions, netOnly, network, 'Aalis');
    const ctx = toolContext({ sessionId: 's' });
    const { docId } = JSON.parse((await out[create].handler({ filename }, ctx)) as string);
    if (name === 'ppt_add_image') await out.ppt_add_slide.handler({ docId }, ctx);
    const ac = new AbortController();
    const before = { ...hang };
    const pending = out[name].handler({ docId, source: `${base}/hang` }, { ...ctx, signal: ac.signal });
    await expect.poll(() => hang.requested).toBe(before.requested + 1);
    ac.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await expect.poll(() => hang.closed).toBe(before.closed + 1);
  });
});
