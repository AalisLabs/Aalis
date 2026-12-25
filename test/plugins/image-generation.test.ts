import { afterEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import type { LLMUsageEvent } from '../../packages/api-llm/src/index.js';
import { sessionAttachments, sessionAttachmentsUri } from '../../packages/api-media/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { type NetworkProvider, network } from '../../packages/api-network/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { type AccessVerdict, sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type RegisteredTool, type ToolCallContext, tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import imageGeneration from '../../packages/plugin-image-generation/src/index.js';
import { t as networkText } from '../../packages/plugin-network/src/texts.js';
import { t as toolText } from '../../packages/plugin-tools/src/texts.js';
import { TextError } from '../../packages/schema-i18n/src/index.js';
import { type Message, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { gif, jpeg, sizedPng } from '../fixtures/file-heads.js';
import { provideEvents } from '../fixtures/hubs.js';
import { type MemoryFiles, memoryStorage } from '../fixtures/memory-files.js';
import { sessionInfoOf } from '../fixtures/rooms.js';
import { sessionAttachmentsOver } from '../fixtures/session-attachments.js';
import { toolContext } from '../fixtures/tool-call.js';

// ════════════════════════════════════════════════════════════
// generate_image：给了会话里的图走改图的端点，没给走从零画的端点，一次调用至多发一次请求；画好的存成会话附件。没成时写明是没有
// 生成、可以再试，还是可能已经收费、不要自己再试。用量进 llm:usage。网络、ffmpeg 是替身，不发真请求；真的 ffmpeg 重编码出来是什么样
// 见 image-generation-prepare.test.ts
// ════════════════════════════════════════════════════════════

const GROUP = 'onebot:10000:group:20001';
const OTHER = 'onebot:10000:group:20002';
const at = (sessionId: string, name: string) => `${sessionAttachmentsUri(sessionId)}/${name}.0123456789abcdef.bin`;
/** 目录对不上任何会话的图 */
const GONE = 'attachments:/zz-gone/a.0123456789abcdef.png';
const KEY = 'zz-key';
const PICTURE = sizedPng(640, 360);
/** 图像服务交回一张图，附用量 */
const drawn = (usage: unknown = { input_tokens: 812, output_tokens: 563, total_tokens: 1375 }) =>
  Response.json({ data: [{ b64_json: Buffer.from(PICTURE).toString('base64') }], usage });

const RETRY = '没有生成，过一会儿可以再试';
const CHARGED = '可能已经收费，不要自己再试，先告诉对方';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Reply = (url: string, init: RequestInit) => Response | Promise<Response>;

/** 起插件：reply 答图像服务收到的请求，download 答取图的请求，convert 在假 ffmpeg 转每一张时调，抛错就是这张转不了；getFullHistory 给了才有记忆；hasProcess 为 false 时没有进程服务 */
async function setup({
  config = { apiKey: KEY },
  reply = () => drawn(),
  download = () => new Response(Buffer.from(PICTURE)),
  convert = async () => {},
  getFullHistory,
  hasProcess = true,
}: {
  config?: Record<string, unknown>;
  reply?: Reply;
  download?: Reply;
  convert?: (signal?: AbortSignal) => Promise<void>;
  getFullHistory?: () => Promise<Message[]>;
  hasProcess?: boolean;
} = {}) {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const downloads: string[] = [];
  const converted: string[][] = [];
  const logs: string[] = [];
  const usages: LLMUsageEvent[] = [];
  const files: MemoryFiles = new Map([
    [at(GROUP, 'png'), sizedPng(100, 50)],
    [at(GROUP, 'jpeg'), jpeg(40, 30)],
    [at(GROUP, 'gif'), gif(2)],
    [at(OTHER, 'png'), sizedPng(10, 20)],
    [GONE, sizedPng(5, 6)],
  ]);
  const store = memoryStorage(files);
  let tool: Omit<RegisteredTool, 'pluginName'> | undefined;

  const log = (level: string) => (message: unknown) => void logs.push(`${level} ${message}`);
  const logger = { debug() {}, info: log('info'), warn: log('warn'), error: log('error'), child: () => logger };
  const app = new App({ logger });
  cleanups.push(() => app.stop());
  provideEvents(app);
  app.bind({ events }).events.use.on('llm:usage', usage => void usages.push(usage));
  const host = app.bind({ provide }).provide;
  host.use(tools, {
    register: (registered: Omit<RegisteredTool, 'pluginName'>) => {
      tool = registered;
      return () => {};
    },
    registerGroup: () => () => {},
  } as never);
  host.use(network, {
    fetchFixed: async (_caller: string, url: string, init: RequestInit) => {
      requests.push({ url, init });
      return reply(url, init);
    },
    fetchUntrusted: async (_caller: string, url: string, init: RequestInit) => {
      downloads.push(url);
      return download(url, init);
    },
  } as unknown as NetworkProvider);
  host.use(storage, store);
  host.use(sessionAttachments, sessionAttachmentsOver(store));
  const ffmpeg = {
    makeTempDir: async () => ({ uri: 'tmp:/zz', path: '/zz', cleanup: async () => {} }),
    execFile: async (_command: string, args: string[], { signal }: { signal?: AbortSignal } = {}) => {
      await convert(signal);
      converted.push(args);
      // 产物写成「转过的」加原来的字节，看得出交出去的是转过的
      const input = files.get(args[args.indexOf('-i') + 1].replace('/zz', 'tmp:/zz')) as Uint8Array;
      files.set(args.at(-1)!.replace('/zz', 'tmp:/zz'), Buffer.concat([Buffer.from('转过的'), input]));
      return { code: 0, signal: null, stdout: '', stderr: '' };
    },
  };
  if (hasProcess) host.use(processService, ffmpeg as never);
  const rooms = [GROUP, OTHER].map(id => sessionInfoOf(id));
  const verdict: AccessVerdict = { ok: true, inRange: true, passive: true };
  host.use(sessionManager, {
    getSession: (id: string) => rooms.find(room => room.id === id),
    listSessions: () => rooms,
    canAccess: () => verdict,
  } as never);
  if (getFullHistory) host.use(memory, { getFullHistory } as never);
  await app.plugins.register(imageGeneration, config);

  const call = async (args: Record<string, unknown>, ctx: Partial<ToolCallContext> = {}) =>
    JSON.parse(String(await tool!.handler(args, { ...toolContext({ sessionId: GROUP }), ...ctx })));
  return { app, call, requests, downloads, converted, logs, usages, files, tool: () => tool };
}

/** 不应答，被停下时以停下的原因失败 */
const hanging: Reply = (_url, { signal }) =>
  new Promise((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason)));

/** 定时器换成假的，AbortSignal.timeout 跟着走假的时间 */
function fakeTime() {
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('到时', 'TimeoutError')), ms);
    return controller.signal;
  });
}

/** 请求的 JSON 正文 */
const jsonOf = ({ init }: { init: RequestInit }) => JSON.parse(String(init.body));
/** 请求的表单：文字字段原样，文件写成「文件名 类型 内容」 */
const formOf = async ({ init }: { init: RequestInit }) =>
  Promise.all(
    [...(init.body as FormData)].map(async ([name, value]) => [
      name,
      typeof value === 'string' ? value : [value.name, value.type, Buffer.from(await value.arrayBuffer())],
    ]),
  );
const converted = (original: Uint8Array) => Buffer.concat([Buffer.from('转过的'), original]);

describe('发出去的请求', () => {
  it('没给图：向 images/generations 发一次 JSON，带密钥，没写的项不带', async () => {
    const { call, requests } = await setup();
    await call({ prompt: '一只猫' });
    expect(requests).toHaveLength(1);
    const [{ url, init }] = requests;
    expect([init.method, url]).toEqual(['POST', 'https://api.openai.com/v1/images/generations']);
    expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${KEY}`);
    expect(new Headers(init.headers).get('content-type')).toBe('application/json');
    expect(jsonOf(requests[0])).toEqual({ model: 'gpt-image-2.6-flare', prompt: '一只猫', quality: 'low' });
  });

  it('尺寸写了就传，画质清空时不传；地址末尾的斜杠不重', async () => {
    const config = { apiKey: KEY, baseUrl: 'https://gw.invalid/v1/', model: 'zz-image', quality: '' };
    const { call, requests } = await setup({ config });
    await call({ prompt: '一只猫', size: '1024x768' });
    expect(requests[0].url).toBe('https://gw.invalid/v1/images/generations');
    expect(jsonOf(requests[0])).toEqual({ model: 'zz-image', prompt: '一只猫', size: '1024x768' });
  });

  it('给了一张图：转过的那份经表单发到 images/edits，字段是 image；要求后面接真人照片那句', async () => {
    const { call, requests } = await setup();
    await call({ prompt: '背景换成海边', images: [at(GROUP, 'jpeg')], size: '1024x768' });
    expect(requests.map(({ url }) => url)).toEqual(['https://api.openai.com/v1/images/edits']);
    const form = await formOf(requests[0]);
    expect(Object.fromEntries(form)).toEqual({
      model: 'gpt-image-2.6-flare',
      prompt: expect.stringMatching(/^背景换成海边\n\n给的图里如果有真人：他们的脸、身体、衣着和动作保持原样/),
      quality: 'low',
      size: '1024x768',
      image: ['1.jpg', 'image/jpeg', converted(jpeg(40, 30))],
    });
    // 表单的类型与分界由 fetch 按正文写，自己写了会对不上
    expect(new Headers(requests[0].init.headers).has('content-type')).toBe(false);
  });

  it('给了几张图：每张一个 image[]，按次序；不是 JPEG 的交 PNG', async () => {
    const { call, requests } = await setup();
    await call({ prompt: '放在一起', images: [at(GROUP, 'png'), at(GROUP, 'jpeg'), at(GROUP, 'gif')] });
    expect((await formOf(requests[0])).filter(([name]) => String(name).startsWith('image'))).toEqual([
      ['image[]', ['1.png', 'image/png', converted(sizedPng(100, 50))]],
      ['image[]', ['2.jpg', 'image/jpeg', converted(jpeg(40, 30))]],
      ['image[]', ['3.png', 'image/png', converted(gif(2))]],
    ]);
  });

  it('要求是空白的不发', async () => {
    const { call, requests } = await setup();
    expect(await call({ prompt: ' \n' })).toEqual({ error: 'prompt 为空' });
    expect(requests).toEqual([]);
  });
});

describe('画好之后', () => {
  it('存成调用所在会话的附件，来历是本插件，交回引用与宽高', async () => {
    const { app, call, files } = await setup();
    const out = await call({ prompt: '一只猫' });
    expect(out).toEqual({ ref: expect.any(String), width: 640, height: 360, message: expect.any(String) });
    expect(out.ref.startsWith(`${sessionAttachmentsUri(GROUP)}/`)).toBe(true);
    expect(Buffer.from(files.get(out.ref) as Uint8Array)).toEqual(Buffer.from(PICTURE));
    expect(await app.bind({ sessionAttachments }).sessionAttachments.use.get(out.ref)).toMatchObject({
      kind: 'image',
      from: '@aalis/plugin-image-generation',
    });
  });

  it('交回网址的当场下载', async () => {
    const url = 'https://cdn.invalid/a.png';
    const { call, downloads } = await setup({ reply: () => Response.json({ data: [{ url }] }) });
    expect(await call({ prompt: '一只猫' })).toMatchObject({ width: 640, height: 360 });
    expect(downloads).toEqual([url]);
  });

  it.each<[string, Reply, string]>([
    ['回了错', () => new Response('x', { status: 404 }), '图画好了，下载失败（HTTP 404）'],
    [
      '连不上',
      () => {
        throw new TypeError('fetch failed', { cause: new Error('read ECONNRESET') });
      },
      '图画好了，下载失败（fetch failed ← read ECONNRESET）',
    ],
    ['超过 40 MiB', () => new Response(new Uint8Array(40 * 1024 * 1024 + 1)), '图画好了，下载失败（超过 40 MiB）'],
    ['不是完整的图', () => new Response(Buffer.from(PICTURE.subarray(0, -1))), '图像服务交回的不是一张完整的图'],
  ])('网址取回来（%s）：写明原因，可能已经收费', async (_what, download, message) => {
    const { call } = await setup({
      reply: () => Response.json({ data: [{ url: 'https://cdn.invalid/a.png' }] }),
      download,
    });
    expect(await call({ prompt: '一只猫' })).toEqual({ error: `${message}，${CHARGED}` });
  });

  it('下载回了错的，正文取消掉，不占着连接', async () => {
    const cancel = vi.fn();
    const { call } = await setup({
      reply: () => Response.json({ data: [{ url: 'https://cdn.invalid/a.png' }] }),
      download: () => new Response(new ReadableStream({ cancel }), { status: 404 }),
    });
    await call({ prompt: '一只猫' });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('下载至多等 60 秒', async () => {
    const { call } = await setup({
      reply: () => Response.json({ data: [{ url: 'https://cdn.invalid/a.png' }] }),
      download: hanging,
    });
    fakeTime();
    const done = vi.fn();
    void call({ prompt: '一只猫' }).then(done);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledWith({ error: `图画好了，下载失败（到时），${CHARGED}` });
  });
});

/** OpenAI 写法的报错应答 */
const failed = (status: number, error: Record<string, unknown>) => Response.json({ error }, { status });
const thrown = (error: unknown) => () => {
  throw error;
};
const refused = Object.assign(new Error('connect ECONNREFUSED 192.0.2.1:443'), { requestSent: false });

describe('没成：只发一次，写明是没有生成还是可能已经收费', () => {
  it.each<[string, Reply, string]>([
    [
      '没连上',
      thrown(new TypeError('fetch failed', { cause: refused })),
      `请求没发到图像服务（fetch failed ← connect ECONNREFUSED 192.0.2.1:443），${RETRY}`,
    ],
    [
      '出口没有定义',
      thrown(new TextError(networkText('unknownEgress', { instance: '@aalis/plugin-image-generation', egress: 'zz' }))),
      '请求没发到图像服务（插件实例 @aalis/plugin-image-generation 的出口 zz 没有定义，它的出站连接一律拒绝。），没有生成，' +
        '要 owner 检查网络插件的设置',
    ],
    [
      '密钥里有写不进请求头的字，请求造不出来',
      thrown(new TypeError('Cannot convert argument to a ByteString')),
      '请求没发到图像服务（Cannot convert argument to a ByteString），没有生成，要 owner 检查图像生成插件的 API Key',
    ],
    [
      '忙',
      () => failed(429, { message: '当前分组上游负载已饱和', type: 'rate_limit_error' }),
      `图像服务现在忙（HTTP 429：当前分组上游负载已饱和），${RETRY}`,
    ],
    [
      '额度用完',
      () => failed(429, { message: '余额不足', code: 'insufficient_quota' }),
      '图像服务的额度用完了（HTTP 429：余额不足），没有生成，要 owner 去充值，再试没有用',
    ],
    [
      '额度用完，状态码是 400',
      () => failed(400, { message: 'Billing hard limit has been reached', code: 'billing_hard_limit_reached' }),
      '图像服务的额度用完了（HTTP 400：Billing hard limit has been reached），没有生成，要 owner 去充值，再试没有用',
    ],
    [
      '余额不足，状态码是 403',
      () => failed(403, { message: '用户额度不足', code: 'insufficient_user_quota' }),
      '图像服务的额度用完了（HTTP 403：用户额度不足），没有生成，要 owner 去充值，再试没有用',
    ],
    [
      '密钥的额度不足，状态码是 403',
      () => failed(403, { message: '令牌额度不足', code: 'pre_consume_token_quota_failed' }),
      '图像服务的额度用完了（HTTP 403：令牌额度不足），没有生成，要 owner 去充值，再试没有用',
    ],
    [
      '额度用完，写在 200 的应答里',
      () => failed(200, { message: '用户额度不足', code: 'insufficient_user_quota' }),
      '图像服务的额度用完了（HTTP 200：用户额度不足），没有生成，要 owner 去充值，再试没有用',
    ],
    [
      '要付费',
      () => failed(402, { message: '余额不足' }),
      '图像服务的额度用完了（HTTP 402：余额不足），没有生成，要 owner 去充值，再试没有用',
    ],
    [
      '密钥不对',
      () => failed(401, { message: 'Incorrect API key' }),
      '图像服务不认配置里的密钥、地址或模型（HTTP 401：Incorrect API key），没有生成，要 owner 检查配置',
    ],
    [
      '地址不对，应答不是 JSON',
      () => new Response('<h1>Not\n Found</h1>', { status: 404 }),
      '图像服务不认配置里的密钥、地址或模型（HTTP 404：<h1>Not Found</h1>），没有生成，要 owner 检查配置',
    ],
    [
      '参数不收',
      () => failed(400, { message: 'Invalid size', code: 'invalid_value' }),
      '图像服务拒绝了（HTTP 400：Invalid size），没有生成，照它说的改了再试',
    ],
    [
      '内容审核，状态码是 403',
      () => failed(403, { message: 'blocked' }),
      '图像服务不给做（HTTP 403：blocked），多半是内容审核，原样再试没有用',
    ],
    [
      '内容审核，写在 code 里',
      () => failed(400, { message: 'blocked', code: 'moderation_blocked' }),
      '图像服务不给做（HTTP 400：blocked），多半是内容审核，原样再试没有用',
    ],
    [
      '内容政策，写在 code 里',
      () => failed(400, { message: 'blocked', code: 'content_policy_violation' }),
      '图像服务不给做（HTTP 400：blocked），多半是内容审核，原样再试没有用',
    ],
    ['服务出错', () => failed(503, { message: '无可用渠道' }), `图像服务出错（HTTP 503：无可用渠道），${CHARGED}`],
    ['中间一层等到时', () => new Response('', { status: 408 }), `图像服务出错（HTTP 408），${CHARGED}`],
    [
      '发出去之后断线',
      thrown(new TypeError('fetch failed', { cause: new Error('read ECONNRESET') })),
      `请求已经发给图像服务，没等到结果（fetch failed ← read ECONNRESET），${CHARGED}`,
    ],
    [
      '应答读到一半断线',
      () => new Response(new ReadableStream({ pull: c => c.error(new TypeError('terminated')) })),
      `请求已经发给图像服务，没等到结果（terminated），${CHARGED}`,
    ],
    [
      '应答太大',
      () => new Response(new Uint8Array(64 * 1024 * 1024 + 1)),
      `请求已经发给图像服务，没等到结果（应答超过 64 MiB），${CHARGED}`,
    ],
    [
      '只给了一段文字',
      () => Response.json({ data: [{ text: '这个我不能画' }] }),
      `图像服务没有给图，它说：{"data":[{"text":"这个我不能画"}]}，${CHARGED}`,
    ],
    [
      '200 里写着报错',
      () => Response.json({ error: { message: '上游没有应答' } }),
      `图像服务没有给图，它说：上游没有应答，${CHARGED}`,
    ],
    [
      '图的两项写成别的类型',
      () => Response.json({ data: [{ b64_json: 1, url: {} }] }),
      `图像服务没有给图，它说：{"data":[{"b64_json":1,"url":{}}]}，${CHARGED}`,
    ],
    ['应答不是 JSON', () => new Response('ok'), `图像服务没有给图，它说：ok，${CHARGED}`],
    ['应答是 null', () => Response.json(null), `图像服务没有给图，它说：null，${CHARGED}`],
  ])('%s', async (_what, reply, error) => {
    const { call, requests, logs } = await setup({ reply });
    expect(await call({ prompt: '一只猫' })).toEqual({ error });
    expect(requests).toHaveLength(1);
    expect(logs.some(line => line.startsWith('warn') && line.includes(error))).toBe(true);
  });

  it('原话至多带 500 字', async () => {
    const { call } = await setup({ reply: () => failed(400, { message: 'x'.repeat(600) }) });
    expect((await call({ prompt: '一只猫' })).error).toBe(
      `图像服务拒绝了（HTTP 400：${'x'.repeat(500)}…），没有生成，照它说的改了再试`,
    );
  });

  it('至多等 10 分钟', async () => {
    const { call } = await setup({ reply: hanging });
    fakeTime();
    const done = vi.fn();
    void call({ prompt: '一只猫' }).then(done);
    await vi.advanceTimersByTimeAsync(599_999);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledWith({
      error: `请求已经发给图像服务，没等到结果（等满了 10 分钟），${CHARGED}`,
    });
  });

  it.each(['这次调用被停下', '工具被撤下', '插件停用'])('%s：在途的请求停下', async how => {
    const { app, call, requests } = await setup({ reply: hanging });
    const controller = new AbortController();
    const running = call({ prompt: '一只猫' }, { signal: controller.signal });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    if (how === '插件停用') void app.plugins.disable('@aalis/plugin-image-generation');
    // 执行器撤下工具时停下的原因是文字报错，与出口拒绝同一类，不能当成没发出去
    else
      controller.abort(
        how === '工具被撤下' ? new TextError(toolText('withdrawn', { name: 'generate_image' })) : undefined,
      );
    expect(await running).toEqual({ error: `请求已经发给图像服务，没等到结果（被停下了），${CHARGED}` });
  });

  it('取图的途中被停下：下载随之停下', async () => {
    const { call, downloads } = await setup({
      reply: () => Response.json({ data: [{ url: 'https://cdn.invalid/a.png' }] }),
      download: hanging,
    });
    const controller = new AbortController();
    const running = call({ prompt: '一只猫' }, { signal: controller.signal });
    await vi.waitFor(() => expect(downloads).toHaveLength(1));
    controller.abort(new Error('停下了'));
    expect(await running).toEqual({ error: `图画好了，下载失败（停下了），${CHARGED}` });
  });

  it('还没发出去就停下的不发，也不说收费', async () => {
    const { call, requests } = await setup();
    const { error } = await call({ prompt: '一只猫' }, { signal: AbortSignal.abort(new Error('停下了')) });
    expect(error).toBe('停下了');
    expect(requests).toEqual([]);
  });
});

describe('给的图', () => {
  it('别的会话的图：取用判定交给 approveFor，没过就不转、不发，回它的原因', async () => {
    const { call, requests, converted } = await setup();
    const approveFor = vi.fn(async () => ({ ok: false as const, reason: '要 owner 同意' }));
    expect(await call({ prompt: '换背景', images: [at(OTHER, 'png')] }, { approveFor })).toEqual({
      error: '要 owner 同意',
    });
    expect(approveFor).toHaveBeenCalledTimes(1);
    expect(converted).toEqual([]);
    expect(requests).toEqual([]);
  });

  it('没给图的照样交一次空的取用判定，没过就不发', async () => {
    const { call, requests } = await setup();
    const approveFor = vi.fn(async () => ({ ok: false as const, reason: '不行' }));
    expect(await call({ prompt: '一只猫' }, { approveFor })).toEqual({ error: '不行' });
    expect(approveFor).toHaveBeenCalledWith([]);
    expect(requests).toEqual([]);
  });

  it('目录对不上会话的图：历史里系统记过就能用，回看 200 条；没有记忆时用不了', async () => {
    const history: Message[] = [
      {
        role: 'user',
        content: 'zz',
        metadata: { [WellKnownMetadataKeys.Attachments]: [{ kind: 'image', ref: GONE }] },
      },
    ];
    const getFullHistory = vi.fn(async () => history);
    const remembering = await setup({ getFullHistory });
    expect(await remembering.call({ prompt: '换背景', images: [GONE] })).toHaveProperty('ref');
    expect(getFullHistory).toHaveBeenCalledWith(GROUP, 200);

    const { call, requests } = await setup();
    expect((await call({ prompt: '换背景', images: [GONE] })).error).toMatch(/^第 1 张取不了/);
    expect(requests).toEqual([]);
  });

  it.each<[string, unknown, string]>([
    ['转不了', new Error('Invalid data'), '第 2 张转不了（Invalid data）'],
    [
      '没装 ffmpeg',
      Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' }),
      '改图要先装 ffmpeg（Aalis 所在的机器上没有找到它），从零画不用',
    ],
  ])('有一张%s：不发，写明原因', async (_what, reason, error) => {
    let count = 0;
    const convert = async () => {
      if (++count === 2) throw reason;
    };
    const { call, requests } = await setup({ convert });
    expect(await call({ prompt: '换背景', images: [at(GROUP, 'png'), at(GROUP, 'jpeg')] })).toEqual({ error });
    expect(requests).toEqual([]);
  });

  it('转到一半被停下：转换随之停下、不发，说的是停下，不说这张转不了', async () => {
    const controller = new AbortController();
    const convert = (signal?: AbortSignal) =>
      new Promise<void>((_, reject) => {
        signal!.addEventListener('abort', () => reject(new Error('execFile ffmpeg 退出码 null')));
        controller.abort(new Error('停下了'));
      });
    const { call, requests } = await setup({ convert });
    expect(await call({ prompt: '换背景', images: [at(GROUP, 'png')] }, { signal: controller.signal })).toEqual({
      error: '停下了',
    });
    expect(requests).toEqual([]);
  });
});

it('没有进程服务：从零画照样画得了', async () => {
  const { call } = await setup({ hasProcess: false });
  expect(await call({ prompt: '一只猫' })).toHaveProperty('ref');
});

describe('花了多少看得到', () => {
  it('服务报了用量：发一条 llm:usage，日志写明改图还是从零画、给了几张、多少 token、存到哪', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const sentAt = Date.now();
    const { call, usages, logs } = await setup({
      reply: () => {
        vi.setSystemTime(sentAt + 40_000);
        return drawn();
      },
    });
    const { ref } = await call({ prompt: '换背景', images: [at(GROUP, 'png'), at(GROUP, 'jpeg')] });
    expect(usages).toEqual([
      {
        provider: '@aalis/plugin-image-generation',
        model: 'gpt-image-2.6-flare',
        sessionId: GROUP,
        purpose: '生成图片',
        startedAt: sentAt,
        inputTokens: 812,
        outputTokens: 563,
      },
    ]);
    expect(logs.filter(line => line.includes(ref))).toEqual([
      expect.stringMatching(/^info .*改图（给了 2 张）.*输入 812、输出 563 token/),
    ]);
  });

  it('没报用量的不发事件，日志写明；从零画的日志写从零画', async () => {
    const { call, usages, logs } = await setup({ reply: () => drawn(null) });
    const { ref } = await call({ prompt: '一只猫' });
    expect(usages).toEqual([]);
    expect(logs.filter(line => line.includes(ref))).toEqual([expect.stringMatching(/从零画.*没报用量/)]);
  });

  it('没有图、取不回图的照样记，报错的日志里带着用量', async () => {
    const usage = { input_tokens: 43, output_tokens: 0 };
    for (const data of [[], [{ url: 'https://cdn.invalid/a.png' }]]) {
      const { call, usages, logs } = await setup({
        reply: () => Response.json({ data, usage }),
        download: () => new Response('', { status: 404 }),
      });
      await call({ prompt: '一只猫' });
      expect(usages).toMatchObject([{ inputTokens: 43, outputTokens: 0 }]);
      expect(logs.filter(line => line.startsWith('warn'))).toEqual([expect.stringContaining('输入 43、输出 0 token')]);
    }
  });

  it('密钥不进日志与报错', async () => {
    const { call, logs } = await setup({ reply: thrown(new TypeError('fetch failed', { cause: refused })) });
    const out = await call({ prompt: '一只猫' });
    expect(JSON.stringify([out, logs])).not.toContain(KEY);
  });
});

describe('登记', () => {
  it('没填密钥：不激活，工具不登记', async () => {
    const { app, tool } = await setup({ config: {} });
    expect(app.plugins.getPlugin('@aalis/plugin-image-generation')?.state).toBe('error');
    expect(tool()).toBeUndefined();
  });

  it('本会话的图人人能用，别的会话的按读别的会话判；能与别的同时做，久了转到后台', async () => {
    const { tool } = await setup();
    expect(tool()).toMatchObject({
      policy: { level: 'owner', inScope: 0, confirm: false },
      touches: ['session:read'],
      parallel: true,
      background: {},
    });
  });
});
