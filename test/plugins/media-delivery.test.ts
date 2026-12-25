import { createHash } from 'node:crypto';
import { App, services } from '@aalis/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecutionGuard } from '../../packages/api-authority/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import type { SessionAttachmentsService } from '../../packages/api-media/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import {
  ACCESS_UNKNOWN,
  type SessionInfo,
  type SessionManagerService,
} from '../../packages/api-session-manager/src/index.js';
import type { BoundStorage } from '../../packages/api-storage/src/index.js';
import { type ToolCallRequest, tools, wrapUntrustedContent } from '../../packages/api-tools/src/index.js';
import { DescriptionCache } from '../../packages/plugin-media/src/cache.js';
import { setMediaRuntime } from '../../packages/plugin-media/src/runtime.js';
import type { MediaConfigResolved, VisionSettings } from '../../packages/plugin-media/src/service.js';
import { MediaServiceImpl } from '../../packages/plugin-media/src/service.js';
import { registerMediaTools } from '../../packages/plugin-media/src/tools.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { type IncomingMessage, type Message, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { chunk, png } from '../fixtures/file-heads.js';
import { provideEvents } from '../fixtures/hubs.js';
import { storedRoom } from '../fixtures/rooms.js';
import { fixedRef, ref, visionConfig, visionLLM, visionMediaCaps } from '../fixtures/service-ref.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

/**
 * analyze_image 直通分支的远端下载桩：只替换 safeFetchBuffer，其余走原实现；seen 记下下载的网址，signal 是最近一次交来的中止信号，
 * next 为空时按下载失败抛错
 */
const download = vi.hoisted(() => ({
  next: null as Uint8Array | null,
  seen: [] as string[],
  signal: undefined as AbortSignal | undefined,
}));
vi.mock(import('../../packages/plugin-media/src/safe-fetch.js'), async importOriginal => ({
  ...(await importOriginal()),
  safeFetchBuffer: async (url: string, signal?: AbortSignal) => {
    download.seen.push(url);
    download.signal = signal;
    if (!download.next) throw new Error('上游返回 404');
    return Buffer.from(download.next);
  },
}));

// ════════════════════════════════════════════════════════════
// 识图模型 + 两项设置
//   recognizeOnArrival：接触到图立即识别落描述（关 = 档案只留指针）
//   看图方式：主模型需要看图时怎么给——自动按调用方交来的 acceptsImages（agent 按这一轮的模型登记的视觉能力填）；
//             当轮附件（agent:llm:before 出口）与 analyze_image 走同一判定
// ════════════════════════════════════════════════════════════

const logger = silentLogger();
/**
 * 门槛一律放行的执行守卫：analyze_image 的门槛只有 owner，这里测的是它交付图片的行为，不是权限；没装权限插件时工具表对门槛高于 0
 * 的一律拒绝，装上它让调用照常执行。取用判定里有拒的照拒（同权限插件）；能看哪些图由工具自己的判据管（这一轮的主体）
 */
const passing: ExecutionGuard = async ({ judgments }) => judgments?.find(judgment => !judgment.ok) ?? { ok: true };
const DATA_URI = 'data:image/png;base64,iVBORw0KGgo=';
/** 每个工具用例一张不同的图：描述缓存是模块级的，同一 data URI 会命中缓存而不再调识别模型 */
const toolUri = (n: number) =>
  `data:image/png;base64,${Buffer.from(png(chunk('IDAT', Array(n).fill(0)))).toString('base64')}`;

/** 识图模型替身（回「一只猫」）：记下每次请求的提示词（hint 接在后面）与记账的会话 */
function fakeVision() {
  const calls: Array<{ prompt: string; sessionId?: string }> = [];
  const entry = visionLLM('p/eye', req => {
    calls.push({ prompt: String(req.messages[0]?.content), sessionId: req.sessionId });
    return '一只猫';
  });
  return { entry, calls };
}

/** 有识图替身的服务：settings 是看图设置 */
/** 一条用例里各次起的服务共用一份描述缓存 */
let descriptions: DescriptionCache;
beforeEach(() => {
  descriptions = new DescriptionCache(logger);
});

function visionService(vision: Partial<MediaConfigResolved['vision']>, settings: Partial<VisionSettings> = {}) {
  const eye = fakeVision();
  const caps = { ...visionMediaCaps(logger, [eye.entry], settings), descriptions };
  const svc = new MediaServiceImpl(caps, visionConfig(vision));
  return { svc, calls: eye.calls };
}

describe('recognizeOnArrival：到达即识别 vs 只留指针', () => {
  const msg = (): IncomingMessage =>
    ({
      sessionId: 's',
      platform: 'test',
      content: '[图片 | ref:x]',
      attachments: [{ kind: 'image', data: DATA_URI, mimeType: 'image/png' }],
    }) as unknown as IncomingMessage;

  it('开：识别模型被调，描述写进 _attachmentDescriptions', async () => {
    const { svc, calls } = visionService({ recognizeOnArrival: true });
    const m = msg();
    const report = await svc.processMessage(m);
    expect(calls).toHaveLength(1);
    expect(report.successCount).toBe(1);
    expect(m._attachmentDescriptions?.[0]).toContain('一只猫');
  });

  it('关：不调识别模型；OneBot 的图（data 是落盘后的存储地址、正文已有这个引用）描述位留空', async () => {
    const { svc, calls } = visionService({ recognizeOnArrival: false });
    const landed = 'attachments:/s/image.0123456789abcdef.png';
    const m: IncomingMessage = {
      ...msg(),
      content: `[图片 | ref:${landed}]`,
      attachments: [{ kind: 'image', data: landed, mimeType: 'image/png' }],
    };
    const report = await svc.processMessage(m);
    expect(calls).toHaveLength(0);
    expect(report.successCount).toBe(0);
    expect(m._attachmentDescriptions).toEqual([undefined]);
  });

  it('关闭识别时内联图仍落盘，正文已有落盘引用时描述位不再重复写', async () => {
    const written: string[] = [];
    setMediaRuntime({
      proc: {} as never,
      storage: { writeFile: async (uri: string) => void written.push(uri) } as never,
      network: {} as never,
    });
    const { svc } = visionService({ recognizeOnArrival: false });
    const m = { ...msg(), content: '' } as IncomingMessage;
    await svc.processMessage(m);
    expect(written).toHaveLength(1);
    expect(m._attachmentDescriptions?.[0]).toMatch(/^\[图片 \| ref:attachments:\/s\/image\.[0-9a-f]{16}\.png\]$/);
    const referenced = { ...msg(), content: `[图片 | ref:${written[0]}]` };
    await svc.processMessage(referenced);
    expect(referenced.attachments?.[0].ref).toBe(written[0]);
    expect(referenced._attachmentDescriptions).toEqual([undefined]);
  });

  it('内联交来的图存成这个会话的附件：带原文件名，来历记这条消息的平台与发来的人', async () => {
    const writes: unknown[][] = [];
    const attachments = {
      write: async (...args: unknown[]) => {
        writes.push(args);
        return 'attachments:/s/cat.0123456789abcdef.png';
      },
    } as Partial<SessionAttachmentsService> as SessionAttachmentsService;
    const svc = new MediaServiceImpl(
      { ...visionMediaCaps(logger, [fakeVision().entry]), attachments: fixedRef(attachments) },
      visionConfig({ recognizeOnArrival: false }),
    );
    const m = {
      ...msg(),
      content: '',
      userId: 'u1',
      attachments: [{ kind: 'image', data: DATA_URI, mimeType: 'image/png', name: 'cat.png' }],
    } as IncomingMessage;
    await svc.processMessage(m);
    const bytes = Buffer.from(DATA_URI.slice(DATA_URI.indexOf(',') + 1), 'base64');
    expect(writes).toEqual([['s', { kind: 'image', bytes, name: 'cat.png' }, { from: 'test', sender: 'u1' }]]);
    expect(m._attachmentDescriptions?.[0]).toBe('[图片 | ref:attachments:/s/cat.0123456789abcdef.png]');
  });
});

describe('analyze_image：按看图方式返回图片、文字或原因', () => {
  /** 识别模型写下的描述是从外来的图里读出的，与抓取的网页一样标成外部数据 */
  const DESCRIBED = wrapUntrustedContent('一只猫', '图片识别结果');

  async function withTool(
    visionMode: VisionSettings['visionMode'],
    acceptsImages: boolean,
    uri: string,
    extraArgs: Record<string, unknown> = {},
  ) {
    const app = new App({ logger: silentLogger() });
    provideEvents(app);
    // 工具经宿主根激活的绑定门面登记，落进 plugin-tools 的真实注册表
    const host = app.bind({ services, tools, memory, events });
    // 会话设置是工具插件的必需依赖：替身不给任何会话层，各会话读到的就是插件配置里的值
    await app.plugins.register(sessionValuesPlugin({}));
    await app.plugins.register(toolsPlugin);
    // 主模型能不能看图只看工具上下文的 acceptsImages
    const { svc, calls } = visionService({}, { visionMode });
    registerMediaTools({ ...host, sessionManager: ref(), storage: ref(), reach: ref() }, svc);
    const registry = host.services.use.get(tools);
    if (!registry) throw new Error('tools 服务未注册');
    registry.setExecutionGuard(passing);
    const result = await registry.execute(
      'analyze_image',
      { image: uri, ...extraArgs },
      toolRequest({ sessionId: 's', platform: 'test', ...(acceptsImages ? { acceptsImages: true } : {}) }),
    );
    await app.stop();
    return { result, calls };
  }

  it.each([
    ['类型写成 text/plain', 'text/plain'],
    ['类型写成 image/png', 'image/png'],
  ])('passthrough + 内容不是图片的 data URI（%s）：按文件头判，在工具层返回错误，不交给主请求（否则整轮 400）', async (_label, mime) => {
    const { result, calls } = await withTool(
      'main',
      true,
      `data:${mime};base64,${Buffer.from('not an image').toString('base64')}`,
    );
    expect(JSON.parse(result.content).error).toMatch(/不是图片/);
    expect(result.images).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('passthrough + 类型写成 octet-stream 的真图：按文件头认，图片随结果交出、类型取判定结果', async () => {
    const image = Buffer.from(png()).toString('base64');
    const { result, calls } = await withTool('main', true, `data:application/octet-stream;base64,${image}`);
    expect(calls).toHaveLength(0);
    expect(result.images).toEqual([`data:image/png;base64,${image}`]);
  });

  it.each([
    'https://example.invalid/pic',
    'HTTPS://example.invalid/pic',
  ])('passthrough + 远端图片 %s：工具层先下载并按文件头认是图片，转成 data URL 随结果交出，不落临时文件', async url => {
    const image = Buffer.from(png());
    download.next = image;
    // 不落临时文件：物化链与存储一样都碰不到
    setMediaRuntime({ proc: {} as never, storage: {} as never, network: {} as never });
    const { result, calls } = await withTool('main', true, url);
    expect(download.seen.at(-1)).toBe(url);
    expect(download.signal, '下载随这次调用中止').toBeInstanceOf(AbortSignal);
    expect(calls).toHaveLength(0);
    expect(result.images).toEqual([`data:image/png;base64,${image.toString('base64')}`]);
    expect(JSON.parse(result.content)).toMatchObject({ ok: true, image: url });
  });

  it.each([
    ['下载失败：写明主机名与原因，不带网址', null, '图片没取到（example.invalid）：上游返回 404'],
    [
      '下到的不是图片：只说不是图片',
      Buffer.from('<!doctype html><p>placeholder</p>'),
      '目标不是图片（文件内容不是受支持的图片格式）',
    ],
  ])('passthrough + 远端%s，不交给主请求', async (_label, next, error) => {
    download.next = next;
    const { result, calls } = await withTool('main', true, 'https://example.invalid/404');
    expect(JSON.parse(result.content)).toEqual({ error });
    expect(result.images).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('passthrough + 主模型收不了的图片格式（BMP）：工具层返回原因，不交给主请求', async () => {
    const bmp = Buffer.from([0x42, 0x4d, 0, 0, 0, 0, 0, 0, 0, 0, 54, 0, 0, 0, 40, 0, 0, 0]).toString('base64');
    const { result, calls } = await withTool('main', true, `data:image/bmp;base64,${bmp}`);
    expect(JSON.parse(result.content).error).toMatch(/^图片交不出：格式是 BMP，主模型只收 PNG、JPEG、WebP 与 GIF$/);
    expect(result.images).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('交识图模型时用原网址查描述缓存，命中后不再下载', async () => {
    const url = 'https://example.invalid/cache.png';
    download.next = png();
    expect((await withTool('model', false, url)).calls).toHaveLength(1);
    download.next = null;
    const count = download.seen.length;
    const { result, calls } = await withTool('model', false, url);
    expect(JSON.parse(result.content)).toEqual({ description: DESCRIBED });
    expect(calls).toHaveLength(0);
    expect(download.seen).toHaveLength(count);
  });

  it('历史占位符里的引用是网址：按网址处理', async () => {
    download.next = null;
    const url = 'https://example.invalid/cat.png';
    const { result } = await withTool('main', true, `[图片 | ref:${url}]`);
    expect(download.seen.at(-1)).toBe(url);
    expect(JSON.parse(result.content).error).toBe('图片没取到（example.invalid）：上游返回 404');
  });

  it('passthrough + 调用方接图（agent 循环）：图片随结果交给主模型，识别模型一次不调；content 对后续回合也成立', async () => {
    const { result, calls } = await withTool('main', true, toolUri(1));
    expect(calls).toHaveLength(0);
    expect(result.images).toEqual([toolUri(1)]);
    const body = JSON.parse(result.content);
    expect(body.ok).toBe(true);
    expect(body.image).toBe('直接给出的图片');
    expect(result.content).not.toContain(toolUri(1).split(',')[1]);
  });

  it('自动、调用方不接图（mcp-server / 工作流只读 content）：识图模型出文字，不给空壳', async () => {
    const { result, calls } = await withTool('auto', false, toolUri(2));
    expect(calls).toHaveLength(1);
    expect(result.images).toBeUndefined();
    expect(JSON.parse(result.content).description).toBe(DESCRIBED);
  });

  it.each([
    ['主模型、调用方不接图', 'main', false, '看图方式是「主模型」'],
    ['不识别', 'off', true, '「不识别」'],
  ] as const)('%s：回原因，不读图、不调识图模型', async (_label, visionMode, acceptsImages, reason) => {
    const { result, calls } = await withTool(visionMode, acceptsImages, toolUri(7));
    expect(JSON.parse(result.content).error).toContain(reason);
    expect(result.images).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('task 与 prompt 同传：两者都进 hint（工具描述用一整段教模型写 prompt，不能被静默丢弃）', async () => {
    const { result, calls } = await withTool('model', false, toolUri(4), {
      task: '看看这题',
      prompt: '请用 LaTeX 抄录所有公式',
      context: '这是第 3 页',
    });
    expect(JSON.parse(result.content).description).toBe(DESCRIBED);
    expect(calls).toHaveLength(1);
    expect(calls[0].prompt).toContain('用户需求：看看这题');
    expect(calls[0].prompt).toContain('分析提示词：请用 LaTeX 抄录所有公式');
    expect(calls[0].prompt).toContain('补充上下文：这是第 3 页');
  });

  it('auto：按工具上下文的 acceptsImages 判，能看图的直通、不能看图的会话走识别模型', async () => {
    const blind = await withTool('auto', false, toolUri(5));
    expect(blind.calls).toHaveLength(1);
    expect(blind.result.images).toBeUndefined();
    expect(JSON.parse(blind.result.content).description).toBe(DESCRIBED);
    const sees = await withTool('auto', true, toolUri(6));
    expect(sees.calls).toHaveLength(0);
    expect(sees.result.images).toEqual([toolUri(6)]);
  });

  it('识图模型：主模型能看图也由识图模型出文字，套上外部数据的边界交回，不带 images；识别按调用工具的会话记账', async () => {
    const { result, calls } = await withTool('model', true, toolUri(3));
    expect(calls).toHaveLength(1);
    expect(calls[0].sessionId).toBe('s');
    expect(result.images).toBeUndefined();
    expect(JSON.parse(result.content).description).toBe(DESCRIBED);
  });
});

/** 一张最小的 PNG 与几样不是图片的内容（占位符） */
const PNG = png();
const YAML = new TextEncoder().encode('token: PLACEHOLDER\n');
const MP3 = Uint8Array.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 0, 0]);

const GROUP = 'onebot:10000:group:20001';
const GROUP_DIR = 'onebot_10000_group_20001';

describe('analyze_image：存储里的图先过附件判据、读一次、核文件头', () => {
  async function analyze(
    files: Record<string, Uint8Array>,
    image: string,
    opts: { visionMode: 'main' | 'model'; call?: ToolCallRequest; sessions?: SessionInfo[]; archived?: Message[] },
  ) {
    const app = new App({ logger: silentLogger() });
    provideEvents(app);
    const host = app.bind({ services, tools, memory, events });
    // 会话设置是工具插件的必需依赖：替身不给任何会话层，各会话读到的就是插件配置里的值
    await app.plugins.register(sessionValuesPlugin({}));
    await app.plugins.register(toolsPlugin);
    const { svc, calls } = visionService({}, { visionMode: opts.visionMode });
    const reads: string[] = [];
    const storageStub = {
      readFile: async (uri: string) => {
        reads.push(uri);
        const data = files[uri];
        if (!data) throw Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
        return data;
      },
      readFileRange: async () => {
        throw new Error('只整读一次，不另读文件头');
      },
    } as unknown as BoundStorage;
    setMediaRuntime({ proc: {} as never, storage: storageStub, network: {} as never });
    // 会话管理的取用规则是一律不放行的替身：取用规则本身由 session-access-rule 钉住
    const sessions = new Map((opts.sessions ?? []).map(info => [info.id, info]));
    registerMediaTools(
      {
        ...host,
        sessionManager: fixedRef({
          getSession: (id: string) => sessions.get(id),
          listSessions: () => [...sessions.values()],
          canAccess: () => ({ ok: false, reason: ACCESS_UNKNOWN }),
        } as unknown as SessionManagerService),
        storage: fixedRef(storageStub),
        reach: ref(),
        // 给了 archived 时它们是已归档的：只在完整历史里，不在活跃历史里
        ...(opts.archived
          ? {
              memory: fixedRef({
                getHistory: async () => [],
                getFullHistory: async () => opts.archived,
              } as unknown as MemoryService),
            }
          : {}),
      },
      svc,
    );
    const registry = host.services.use.get(tools);
    if (!registry) throw new Error('tools 服务未注册');
    registry.setExecutionGuard(passing);
    const result = await registry.execute(
      'analyze_image',
      { image },
      opts.call ?? toolRequest({ sessionId: 's', platform: 'test', acceptsImages: true }),
    );
    await app.stop();
    return { result, calls, reads };
  }

  it('看图工具按落盘引用复用到达识别的默认描述', async () => {
    const uri = `attachments:/s/image.${createHash('sha256').update(PNG).digest('hex').slice(0, 16)}.png`;
    setMediaRuntime({ proc: {} as never, storage: { readFile: async () => PNG } as never, network: {} as never });
    const { svc, calls } = visionService({});
    await svc.processMessage({
      sessionId: 's',
      platform: 'test',
      content: '',
      attachments: [{ kind: 'image', data: uri }],
    });
    expect(calls).toHaveLength(1);
    expect(svc.lookupDescription(uri)).toBe('一只猫');
    const { result, calls: requests } = await analyze({ [uri]: PNG }, `[图片 | ref:${uri}]`, { visionMode: 'model' });
    expect(JSON.parse(result.content).description).toContain('一只猫');
    expect(requests).toHaveLength(0);
  });

  it('直通 + attachments:/… 存储地址：按存储读取交出图片，只读一次', async () => {
    const { result, calls, reads } = await analyze({ 'attachments:/s/cat.png': PNG }, 'attachments:/s/cat.png', {
      visionMode: 'main',
    });
    expect(JSON.parse(result.content).error).toBeUndefined();
    expect(result.images).toEqual([`data:image/png;base64,${Buffer.from(PNG).toString('base64')}`]);
    expect(calls).toHaveLength(0);
    expect(reads).toEqual(['attachments:/s/cat.png']);
  });

  it('历史里的占位符：取出其中的引用读', async () => {
    const { result, reads } = await analyze(
      { 'attachments:/s/cat.png': PNG },
      '[图片: 一只猫 | ref:attachments:/s/cat.png]',
      { visionMode: 'main' },
    );
    expect(result.images).toEqual([`data:image/png;base64,${Buffer.from(PNG).toString('base64')}`]);
    expect(reads).toEqual(['attachments:/s/cat.png']);
  });

  it.each([
    ['文本', YAML, 'model'],
    ['音频', MP3, 'model'],
    ['文本', YAML, 'main'],
  ] as const)('扩展名是 .png、内容是%s：用本工具的话拒，不交给模型', async (_label, content, visionMode) => {
    const { result, calls } = await analyze({ 'attachments:/s/fake.png': content }, 'attachments:/s/fake.png', {
      visionMode,
    });
    expect(JSON.parse(result.content).error).toBe('目标不是图片（文件内容不是受支持的图片格式）');
    expect(calls).toHaveLength(0);
  });

  it.each([
    'out.png',
    'attachments/s/cat.png',
    '/srv/pics/cat.png',
    'C:\\pics\\cat.png',
  ])('image 写成相对路径或本机路径（%s）：回「本机文件用 path」，不读文件', async image => {
    const { result, calls, reads } = await analyze({ 'attachments:/s/cat.png': PNG }, image, {
      visionMode: 'model',
      call: toolRequest({ sessionId: 's', platform: 'test', userId: 'u1' }),
    });
    expect(JSON.parse(result.content).error).toBe('image 要写会话里的附件引用或网址；本机文件用 path');
    expect(calls).toHaveLength(0);
    expect(reads).toEqual([]);
  });

  it('房间里看别的会话的图，取用规则判不出：照它拒，不读文件', async () => {
    const { result, calls, reads } = await analyze(
      { 'attachments:/onebot_10000_group_20002/x.png': PNG, [`attachments:/${GROUP_DIR}/y.png`]: PNG },
      'attachments:/onebot_10000_group_20002/x.png',
      {
        visionMode: 'model',
        call: toolRequest({ sessionId: GROUP, platform: 'onebot', userId: '90002' }),
        sessions: [GROUP, 'onebot:10000:group:20002'].map(id => storedRoom(id) as unknown as SessionInfo),
      },
    );
    expect(JSON.parse(result.content).error).toBe(toSource(ACCESS_UNKNOWN));
    expect(calls).toHaveLength(0);
    expect(reads).toEqual([]);
  });

  it('别的会话的图记在调用所在会话已归档的历史里：不过取用规则，照读', async () => {
    const image = 'attachments:/onebot_10000_group_20002/x.png';
    const { result, reads } = await analyze({ [image]: PNG }, image, {
      visionMode: 'main',
      call: toolRequest({ sessionId: GROUP, platform: 'onebot', userId: '90002', acceptsImages: true }),
      sessions: [GROUP, 'onebot:10000:group:20002'].map(id => storedRoom(id) as unknown as SessionInfo),
      archived: [
        {
          role: 'user',
          content: '[图片 | ref:attachments:/onebot_10000_group_20002/x.png]',
          timestamp: 1,
          metadata: { [WellKnownMetadataKeys.Attachments]: [{ kind: 'image', ref: image }] },
        },
      ],
    });
    expect(JSON.parse(result.content).error).toBeUndefined();
    expect(reads).toEqual([image]);
  });
});

describe('update_image_description：只改调用所在会话', () => {
  it('传 session_id 被参数校验拒；不传时改调用所在会话', async () => {
    const app = new App({ logger: silentLogger() });
    provideEvents(app);
    const updates: Array<[string, string, string]> = [];
    const history: Message[] = [{ role: 'user', content: '[图片 | ref:attachments:/s/a.png]', timestamp: 1 }];
    const memoryStub = {
      getFullHistory: async () => history,
      updateMessageContent: async (sessionId: string, oldText: string, newText: string) => {
        updates.push([sessionId, oldText, newText]);
        return 1;
      },
    } as unknown as MemoryService;
    const host = app.bind({ services, tools, events });
    // 会话设置是工具插件的必需依赖：替身不给任何会话层，各会话读到的就是插件配置里的值
    await app.plugins.register(sessionValuesPlugin({}));
    await app.plugins.register(toolsPlugin);
    const { svc } = visionService({});
    registerMediaTools(
      { ...host, memory: fixedRef(memoryStub), sessionManager: ref(), storage: ref(), reach: ref() },
      svc,
    );
    const registry = host.services.use.get(tools);
    if (!registry) throw new Error('tools 服务未注册');
    const call = toolRequest({ sessionId: 's', platform: 'test' });
    const refused = await registry.execute(
      'update_image_description',
      { ref: 'attachments:/s/a.png', description: '一只猫', session_id: 'other' },
      call,
    );
    expect(JSON.parse(refused.content).error).toContain('包含未知参数「session_id」');
    expect(updates).toEqual([]);
    await registry.execute('update_image_description', { ref: 'attachments:/s/a.png', description: '一只猫' }, call);
    await app.stop();
    expect(updates).toEqual([['s', '[图片 | ref:attachments:/s/a.png]', '[图片: 一只猫 | ref:attachments:/s/a.png]']]);
  });

  it('记忆服务不在时报没有记忆服务', async () => {
    const handlers: Record<string, (args: Record<string, unknown>, ctx: { sessionId: string }) => Promise<string>> = {};
    registerMediaTools(
      {
        tools: fixedRef(
          stubBoundTools({
            onRegister: tool => {
              handlers[tool.definition.function.name] = tool.handler as (typeof handlers)[string];
            },
          }),
        ),
        memory: ref(),
        events: ref(),
        sessionManager: ref(),
        storage: ref(),
        reach: ref(),
      },
      visionService({}).svc,
    );
    const result = await handlers.update_image_description(
      { ref: 'attachments:/s/a.png', description: '一只猫' },
      { sessionId: 's' },
    );
    expect(JSON.parse(result)).toEqual({ error: '没有记忆服务' });
  });
});
