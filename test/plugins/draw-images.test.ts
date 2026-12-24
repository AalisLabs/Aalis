import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionAttachmentsUri } from '../../packages/api-media/src/index.js';
import type { AccessVerdict } from '../../packages/api-session-manager/src/index.js';
import type { RegisteredTool, ToolCallContext } from '../../packages/api-tools/src/index.js';
import type { LifecycleCap } from '../../packages/core/src/index.js';
import drawPlugin from '../../packages/plugin-draw/src/index.js';
import { type Message, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import type { RenderRequest } from '../../packages/util-chromium/src/index.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { bytes, gif, jpeg, png, riffChunk, segment, sizedPng, webp } from '../fixtures/file-heads.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { sessionInfoOf } from '../fixtures/rooms.js';
import { fixedRef, ref } from '../fixtures/service-ref.js';
import { toolContext } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// draw_image、draw_animation 引用会话里的图（参数 images）：判过、读齐、核对过才渲染，图经渲染请求的资源交给页面，source 里写
// img1、img2；哪张不行当场报错、点名第几张；source 里用了没给的报错，给了没用上的写进 warnings；结果写每张图显示出来的宽高。
// 离线渲染是替身：页面要哪些网址按 source 里写的地址算，不画。真的渲出来是什么样见 draw-images-render.test.ts。
// ════════════════════════════════════════════════════════════

const renders = vi.hoisted(() => ({ requests: [] as RenderRequest[] }));
vi.mock(import('../../packages/util-chromium/src/index.js'), async importOriginal => {
  /** 页面要过的网址：入口，与 body 里 src、href、url() 写的地址（data: 的不算） */
  const requested = (request: RenderRequest) => {
    renders.requests.push(request);
    const html = new TextDecoder().decode(request.resources.get(request.entry)?.body);
    const written = html.slice(html.indexOf('<body>')).matchAll(/(?:src|href)="([^"]*)"|url\(([^)]*)\)/g);
    const urls = [...written].map(([, attribute, css]) => new URL(attribute ?? css, request.entry).href);
    return [...new Set([request.entry, ...urls.filter(url => !url.startsWith('data:'))])];
  };
  return {
    ...(await importOriginal()),
    OfflineRenderer: class {
      renderPng = async (request: RenderRequest) => ({ png: sizedPng(200, 100), requested: requested(request) });
      renderFrames = async (request: RenderRequest) => ({
        frames: [png(), png()],
        durationMs: 1000,
        animationCount: 1,
        inexactCount: 0,
        requested: requested(request),
      });
      dispose = async () => {};
    } as never,
  };
});
beforeEach(() => {
  renders.requests.length = 0;
});

const GROUP = 'onebot:10000:group:20001';
const OTHER = 'onebot:10000:group:20002';
const at = (sessionId: string, name: string) => `${sessionAttachmentsUri(sessionId)}/${name}.0123456789abcdef.bin`;

/** EXIF 写着转 90 度的 APP1 */
const TURNED = segment(0xe1, [
  ...[...'Exif'].map(c => c.charCodeAt(0)),
  ...[0, 0, 0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0],
]);
const WEBP = webp(riffChunk('VP8L', [0x2f, 29, 0, 5, 0, 0, 0]));
const BMP = bytes('BM', [0, 0, 0, 0, 0, 0, 0, 0, 54, 0, 0, 0, 40, 0, 0, 0]);

const FILES: Record<string, Uint8Array> = {
  [at(GROUP, 'png')]: sizedPng(640, 360),
  [at(GROUP, 'jpeg')]: jpeg(4000, 3000, TURNED),
  [at(GROUP, 'gif')]: gif(2),
  [at(GROUP, 'webp')]: WEBP,
  [at(OTHER, 'png')]: sizedPng(10, 20),
  [at(GROUP, 'text')]: bytes('zz'),
  [at(GROUP, 'audio')]: bytes('fLaC', [0, 0, 0, 0]),
  [at(GROUP, 'bmp')]: BMP,
  [at(GROUP, 'cut')]: sizedPng(640, 360).subarray(0, -1),
  [at(GROUP, 'big')]: sizedPng(8000, 8000),
  [at(GROUP, 'dot')]: png(),
  'attachments:/zz-gone/a.0123456789abcdef.png': sizedPng(5, 6),
  'workspace:/zz-tmp/out.gif': gif(1),
};
const IN: AccessVerdict = { ok: true, inRange: true, passive: true };

/**
 * 起绘图插件：reads 是读过的附件，stored 是存下的产物数；sizes 换掉看大小时给的字节数，是 Error 的抛它；onRead 在读一张时调；history
 * 是这个会话的历史，给了才有记忆
 */
async function setup({
  sizes = {},
  onRead,
  history,
}: {
  sizes?: Record<string, number | Error>;
  onRead?: () => void;
  history?: Message[];
} = {}) {
  const registered: Record<string, Omit<RegisteredTool, 'pluginName'>> = {};
  const store = memoryStorage(new Map(Object.entries(FILES)));
  const reads: string[] = [];
  let stored = 0;
  const getFullHistory = vi.fn(async () => history ?? []);
  const rooms = [GROUP, OTHER].map(id => sessionInfoOf(id));
  await drawPlugin.apply({
    tools: fixedRef(
      stubBoundTools({
        onRegister: t => {
          registered[t.definition.function.name] = t;
        },
      }),
    ),
    storage: fixedRef({
      ...store,
      stat: async (uri: string) => {
        const size = sizes[uri];
        if (size instanceof Error) throw size;
        return { ...(await store.stat(uri)), ...(size !== undefined && { size }) };
      },
      readFile: async (uri: string) => {
        reads.push(uri);
        onRead?.();
        return store.readFile(uri);
      },
    } as never),
    processService: fixedRef({
      makeTempDir: async () => ({ uri: 'workspace:/zz-tmp', path: '/zz-tmp', cleanup: async () => {} }),
      execFile: async () => ({ code: 0, signal: null, stdout: '', stderr: '' }),
    } as never),
    attachments: fixedRef({
      write: async () => {
        stored++;
        return at(GROUP, 'draw');
      },
    } as never),
    sessionManager: ref([
      {
        contextId: 'zz',
        instance: {
          getSession: (id: string) => rooms.find(room => room.id === id),
          listSessions: () => rooms,
          canAccess: () => IN,
        } as never,
      },
    ]),
    memory: ref(history && [{ contextId: 'zz', instance: { getFullHistory } as never }]),
    logger: fixedRef(silentLogger()),
    lifecycle: fixedRef({ signal: new AbortController().signal, onDispose: () => () => {} } as unknown as LifecycleCap),
    config: fixedRef({}),
  });
  const call = async (
    args: Record<string, unknown>,
    { tool = 'draw_image', ...ctx }: Partial<ToolCallContext> & { tool?: string } = {},
  ) => {
    const out = await registered[tool].handler(args, { ...toolContext({ sessionId: GROUP }), ...ctx });
    return JSON.parse(typeof out === 'string' ? out : out.content);
  };
  const parametersOf = (tool: string) => registered[tool].definition.function.parameters;
  return { call, reads, storedCount: () => stored, getFullHistory, parametersOf };
}

/** 一段用到前 n 张图的 HTML */
const using = (n: number) => Array.from({ length: n }, (_, i) => `<img src="img${i + 1}">`).join('');

describe('引用会话里的图', () => {
  it.each([
    'draw_image',
    'draw_animation',
  ])('%s：图原样交给页面，网址是 img1、img2，类型按内容认；结果写显示出来的宽高', async tool => {
    const { call, parametersOf } = await setup();
    expect(parametersOf(tool)).toMatchObject({ properties: { images: { type: 'array', items: { type: 'string' } } } });
    const images = [at(GROUP, 'png'), `[图片: 一只猫 | ref:${at(GROUP, 'jpeg')}]`, at(GROUP, 'gif'), at(GROUP, 'webp')];
    const source =
      '<img src="img1"><p style="background:url(img2)">字</p><svg><image href="img3"/></svg><img src="img4">';
    const result = await call({ source, images }, { tool });
    expect(result).toMatchObject({ ref: at(GROUP, 'draw') });
    expect(result.images).toEqual([
      { name: 'img1', width: 640, height: 360 },
      { name: 'img2', width: 3000, height: 4000 },
      { name: 'img3', width: 1, height: 1 },
      { name: 'img4', width: 30, height: 21 },
    ]);
    expect(result).not.toHaveProperty('warnings');
    const [{ entry, resources }] = renders.requests;
    const given = [...resources].filter(([url]) => url !== entry);
    expect(given.map(([url, { body, contentType }]) => [url, contentType, Buffer.from(body)])).toEqual([
      [`${entry}img1`, 'image/png', Buffer.from(FILES[at(GROUP, 'png')])],
      [`${entry}img2`, 'image/jpeg', Buffer.from(FILES[at(GROUP, 'jpeg')])],
      [`${entry}img3`, 'image/gif', Buffer.from(FILES[at(GROUP, 'gif')])],
      [`${entry}img4`, 'image/webp', Buffer.from(FILES[at(GROUP, 'webp')])],
    ]);
  });

  it('没引用图的：结果不带 images，交空的取用判定', async () => {
    const { call } = await setup();
    const judged: unknown[] = [];
    const approveFor: ToolCallContext['approveFor'] = async judgments => {
      judged.push(judgments);
      return { ok: true };
    };
    expect(await call({ source: '<p>字</p>' }, { approveFor })).not.toHaveProperty('images');
    expect(judged).toEqual([[]]);
  });

  it('别的会话的图：取用判定交给 approveFor，没过就不读、不画，回它的原因', async () => {
    const { call, reads } = await setup();
    const judged: unknown[] = [];
    const refused = await call(
      { source: using(2), images: [at(GROUP, 'png'), at(OTHER, 'png')] },
      {
        approveFor: async judgments => {
          judged.push(judgments);
          return { ok: false, reason: 'zz-没批' };
        },
      },
    );
    expect(refused).toEqual({ error: 'zz-没批' });
    expect(judged).toEqual([[IN]]);
    expect([reads, renders.requests]).toEqual([[], []]);
    expect(await call({ source: using(1), images: [at(OTHER, 'png')] })).toMatchObject({
      images: [{ width: 10, height: 20 }],
    });
  });

  it('认不出是哪个会话的，历史里系统记过就能用：回看 200 条', async () => {
    const gone = 'attachments:/zz-gone/a.0123456789abcdef.png';
    const history: Message[] = [
      {
        role: 'user',
        content: 'zz',
        metadata: { [WellKnownMetadataKeys.Attachments]: [{ kind: 'image', ref: gone }] },
      },
    ];
    const { call, getFullHistory } = await setup({ history });
    expect(await call({ source: using(1), images: [gone] })).toMatchObject({ images: [{ width: 5, height: 6 }] });
    expect(getFullHistory).toHaveBeenCalledWith(GROUP, 200);
  });
});

describe('哪张不行当场报错，点名第几张', () => {
  it.each([
    ['网址', 'https://example.invalid/a.png', /^第 2 张取不了：只认会话里的附件引用/],
    ['本机路径', '/pics/a.png', /^第 2 张取不了：只认会话里的附件引用/],
    ['data URI', 'data:image/png;base64,AAAA', /^第 2 张取不了：只认会话里的附件引用/],
    ['认不出哪个会话的', `attachments:/zz-gone/a.0123456789abcdef.png`, /^第 2 张取不了：只认会话里的附件引用/],
    ['没有这份文件', at(GROUP, 'gone'), /^第 2 张找不到：/],
    ['不是图片', at(GROUP, 'text'), /^第 2 张不是图片/],
    ['是音频', at(GROUP, 'audio'), /^第 2 张不是图片/],
    ['格式画不了', at(GROUP, 'bmp'), /^第 2 张是 BMP，只收 PNG、JPEG、GIF、WebP/],
    ['截断的', at(GROUP, 'cut'), /^第 2 张不完整/],
  ])('%s：不画', async (_label, image, error) => {
    const { call, storedCount } = await setup();
    const result = await call({ source: using(2), images: [at(GROUP, 'png'), image] });
    expect(result).toEqual({ error: expect.stringMatching(error) });
    expect([renders.requests, storedCount()]).toEqual([[], 0]);
  });

  it('至多 10 张', async () => {
    const { call, reads } = await setup();
    const images = Array(11).fill(at(GROUP, 'dot'));
    expect((await call({ source: using(11), images })).error).toMatch(/最多 10 张.*11 张/);
    expect(reads).toEqual([]);
    expect((await call({ source: using(10), images: images.slice(1) })).images).toHaveLength(10);
  });

  it('合计至多 40 MiB：先看大小，超了的一张都不读', async () => {
    const [a, b] = [at(GROUP, 'png'), at(GROUP, 'dot')];
    const half = 20 * 1024 * 1024;
    const over = await setup({ sizes: { [a]: half, [b]: half + 1 } });
    expect((await over.call({ source: using(2), images: [a, b] })).error).toMatch(/^第 2 张太大.*40 MiB/);
    expect(over.reads).toEqual([]);
    const fits = await setup({ sizes: { [a]: half, [b]: half } });
    expect(await fits.call({ source: using(2), images: [a, b] })).toHaveProperty('ref');
  });

  it('合计至多 6400 万像素', async () => {
    const { call } = await setup();
    const big = at(GROUP, 'big');
    expect(await call({ source: using(1), images: [big] })).toHaveProperty('ref');
    const over = await call({ source: using(2), images: [big, at(GROUP, 'dot')] });
    expect(over.error).toMatch(/^第 2 张太大.*6400 万像素/);
  });

  it('看不了大小、又不是没有这份文件的：原样报', async () => {
    const { call } = await setup({ sizes: { [at(GROUP, 'png')]: new Error('zz-读不了') } });
    expect(await call({ source: using(1), images: [at(GROUP, 'png')] })).toEqual({ error: 'zz-读不了' });
  });

  it('读到一半中止：后面的不读、不画', async () => {
    const controller = new AbortController();
    const { call, reads } = await setup({ onRead: () => controller.abort(new Error('zz-停')) });
    const images = [at(GROUP, 'png'), at(GROUP, 'dot')];
    expect(await call({ source: using(2), images }, { signal: controller.signal })).toEqual({ error: 'zz-停' });
    expect([reads, renders.requests]).toEqual([[images[0]], []]);
  });
});

describe('source 里写的与给的对照', () => {
  it.each([
    ['只给两张却写了 img3', '<img src="img1"><b style="background:url(img3)"></b><img src="img2">', 'img3'],
    ['名字写错', '<img src="img1.png"><img src="img2">', 'img1.png'],
    ['本机的绝对路径', '<b style="background:url(/zz/图%.png)"></b>', '/zz/图%.png'],
    ['相对的路径', '<img src="./zz/a.png">', 'zz/a.png'],
    ['把引用直接写进来', '<img src="attachments:/s/a.png">', 'attachments:/s/a.png'],
  ])('%s：报错点名，不留下产物', async (_label, source, name) => {
    for (const tool of ['draw_image', 'draw_animation']) {
      const { call, storedCount } = await setup();
      const { error } = await call({ source, images: [at(GROUP, 'png'), at(GROUP, 'dot')] }, { tool });
      expect(error).toContain(`source 里用了没给的：${name}。`);
      expect(error).toContain('这次给了 2 张');
      expect(storedCount()).toBe(0);
    }
  });

  it('外链的照旧拦下、不算没给的', async () => {
    const { call } = await setup();
    const source = '<img src="img1"><img src="https://example.invalid/a.png">';
    const result = await call({ source, images: [at(GROUP, 'png')] });
    expect(result).toHaveProperty('ref');
    expect(result).not.toHaveProperty('warnings');
  });

  it.each(['draw_image', 'draw_animation'])('%s：给了没用上的照画，warnings 里点名', async tool => {
    const { call } = await setup();
    const images = [at(GROUP, 'png'), at(GROUP, 'dot'), at(GROUP, 'gif')];
    const { ref: drawn, warnings } = await call({ source: '<img src="img2">', images }, { tool });
    expect(drawn).toBe(at(GROUP, 'draw'));
    expect(warnings).toEqual([expect.stringMatching(/img1、img3.*没有用上/)]);
  });
});
