import { afterEach, describe, expect, it } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import type { ASRService } from '../../packages/api-asr/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { type HookContextMap, hooks, type MiddlewareFn } from '../../packages/api-hooks/src/index.js';
import type { ChatModelRequest } from '../../packages/api-llm/src/index.js';
import { media } from '../../packages/api-media/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, type Logger, provide } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import { buildInputMiddleware } from '../../packages/plugin-media/src/input-middleware.js';
import {
  type MediaConfigResolved,
  MediaServiceImpl,
  type VisionSettings,
} from '../../packages/plugin-media/src/service.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import type { IncomingMessage, Message, MessageAttachment } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { storedRoom } from '../fixtures/rooms.js';
import { pngMediaRuntime, ref, visionLLM, visionMediaCaps } from '../fixtures/service-ref.js';
import { recordingLogger, sessionValuesPlugin } from '../fixtures/session-settings.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { callTool, StepModel, stepModelPlugin, VisionModel } from '../fixtures/step-llm.js';
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 她这一轮的输入自己带的图：这一轮的图交原图给主模型时（看图方式自动且主模型能看图，或看图方式是主模型），进这一轮之前不等这张
// 图的描述，原图照常交给主模型，描述识别落定后由存档补进这条聊天记录；要识图模型的描述时（主模型不能看图的自动，或看图方式是
// 识图模型）等描述写进正文再交给她。看不了时不等，原因另成一块系统消息、记一条 error。语音、视频照旧等。
//
// 真实的 agent、存档（内存记忆）与 MediaServiceImpl（识图模型与听语音的换成可卡住的替身），media 挂在输入阶段的中间件由测试宿主
// 登记；主模型是能卡住某一次调用的替身，按用例给它看图的能力。会话是本机会话（不一到就记），各用例用不同的图片地址，避开描述缓存。
//
// 上文里的图不等：她开一轮时读上文，前面的图识别已落定的给描述，还没落定的给正文里的图片引用；落定后那一条补上描述，下一轮
// 的上文里看得到。群里的话按适配器的写法在正文里带图片引用。
// ════════════════════════════════════════════════════════════

const LOCAL = 'webui:local-1';
const ROOM = 'onebot:10000:group:20001';

/** 记下 error 的日志 */
function errorLogger(errors: string[]): Logger {
  return {
    ...silentLogger(),
    error: (...args: unknown[]) => void errors.push(args.map(String).join(' ')),
    child: () => errorLogger(errors),
  };
}

const apps: App[] = [];
/** 各用例的识别闸门：停之前都放开，没走到放行那一步的用例也停得下 */
const gates: Array<() => void> = [];
afterEach(async () => {
  for (const release of gates.splice(0)) release();
  for (const app of apps.splice(0)) await app.stop();
});

const image = (name: string): MessageAttachment => ({ kind: 'image', data: `data:/images/webui-local-1/${name}.jpg` });
const voice = (name: string): MessageAttachment => ({ kind: 'audio', data: `data:/audio/webui-local-1/${name}.ogg` });

const input = (content: string, attachments: MessageAttachment[]): IncomingMessage => ({
  sessionId: LOCAL,
  platform: 'webui',
  userId: 'owner',
  content,
  attachments,
});

/** 交给主模型的、写着看不了哪几张图的那一块 */
const unseenBlock = (request: ChatModelRequest | undefined) =>
  request?.messages.find(m => m.role === 'system' && m.content?.startsWith('这一轮的图里有没交给你的'))?.content ?? '';

/** 交给主模型的这一条输入（带 content 的那条 user 消息） */
const userTurn = (request: ChatModelRequest | undefined, content: string) =>
  request?.messages.find(m => m.role === 'user' && typeof m.content === 'string' && m.content.includes(content));

async function boot({
  sees = false,
  settings = {},
  withMedia = true,
  decide,
  warns,
  errors,
  before,
}: {
  /** 收集各处的告警：给了就用记下告警的日志 */
  warns?: string[];
  /** 收集各处的 error：给了就用记下 error 的日志 */
  errors?: string[];
  /** 输入阶段排在媒体的中间件之前的一个中间件 */
  before?: MiddlewareFn<HookContextMap['agent:input:before']>;
  /** 主模型能不能看图 */
  sees?: boolean;
  /** media 的看图设置（识图模型不给时是识图替身） */
  settings?: Partial<VisionSettings>;
  /** 装不装 media */
  withMedia?: boolean;
  /** 主模型怎么答：不给即第 n 次答「回n」 */
  decide?: ConstructorParameters<typeof StepModel>[0];
} = {}) {
  const log = warns ? recordingLogger(warns) : errors ? errorLogger(errors) : silentLogger();
  const app = new App({ logger: log });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, events, hooks, memory, messageArchive, agent });
  host.provide.use(storage, memoryStorage(new Map()));
  const local = {
    id: LOCAL,
    children: [],
    status: 'waiting',
    config: {},
    createdAt: 0,
    updatedAt: 0,
    historyClearedAt: 0,
  };
  host.provide.use(sessionManager, sessionTableManager([local, storedRoom(ROOM)]));

  // 识图与听语音的替身：各一个闸门，放行前不返回
  const recognition = { images: 0, voices: 0, vision: deferred(), hearing: deferred() };
  gates.push(recognition.vision.resolve, recognition.hearing.resolve);
  pngMediaRuntime();
  const cfg = {
    recognitionTimeoutMs: 60_000,
    vision: { recognizeOnArrival: true, background: true, maxTokens: 300, prompt: '' },
    audio: { mode: 'enabled', prefer: '', language: '' },
    video: { mode: 'disabled' },
    animatedImage: { maxFrames: 4 },
    contextHistory: { enabled: false, maxMessages: 0 },
  } as unknown as MediaConfigResolved;
  const eye = visionLLM('p/eye', async () => {
    recognition.images++;
    await recognition.vision.promise;
    return '一只橘猫';
  });
  const ear: ASRService = {
    model: 'm',
    transcribe: async () => {
      recognition.voices++;
      await recognition.hearing.promise;
      return { text: '早上好' };
    },
  };
  const svc = new MediaServiceImpl(
    { ...visionMediaCaps(log, [eye], settings), asr: ref([{ instance: ear, contextId: 'fake-ear' }]) },
    cfg,
  );
  if (withMedia) host.provide.use(media, svc);
  if (before) host.hooks.use.middleware('agent:input:before', before);
  if (withMedia) host.hooks.use.middleware('agent:input:before', buildInputMiddleware(svc));

  const answer = decide ?? ((_request, n) => ({ content: `回${n}` }));
  const model = sees ? new VisionModel(answer) : new StepModel(answer);
  await app.plugins.register(stepModelPlugin(model));
  await app.plugins.register(sessionValuesPlugin({}));
  await app.plugins.register(toolsPlugin, { enabledToolGroups: [] });
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  await app.plugins.register(agentPlugin, { systemPrompt: 'test' });
  await pluginsSettled(app);

  const archived: Message[] = [];
  host.events.use.on('inbound:message:archived', ({ archivedMessage }) => void archived.push(archivedMessage));
  const history = (sessionId = LOCAL) => host.memory.use.getFullHistory(sessionId, Infinity);
  /** 交给 agent：它在这一条处理完时才兑现，用例不等它，看主模型收到了什么 */
  const send = (message: IncomingMessage) => host.agent.use.handleMessage(message);
  return { host, svc, model, recognition, archived, history, send, local };
}

/** 群里一句话：正文按适配器的写法带上图片引用 */
const roomSay = (content: string, attachments: MessageAttachment[] = []): IncomingMessage => ({
  sessionId: ROOM,
  platform: 'onebot',
  userId: '30001',
  nickname: '甲',
  content: [content, ...attachments.map(a => `[图片 | ref:${a.data}]`)].join(' '),
  attachments,
  ...(attachments.length === 0 && { triggerType: 'immediate' as const }),
});

/** 等到条件成立（轮询，最多 ms 毫秒），返回最终的值 */
async function eventually(cond: () => boolean, ms = 1000): Promise<boolean> {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise(r => setTimeout(r, 5));
  return cond();
}

describe('交原图给主模型：进这一轮之前不等图的描述', () => {
  it('识别没落定就开轮：原图交给主模型，正文里还没有描述；落定后那一条补上描述，入站已归档发一次', async () => {
    const s = await boot({ sees: true });
    void s.send(input('看看这个', [image('pass-1')]));

    expect(await eventually(() => s.model.requests.length === 1), '识别没落定也开轮').toBe(true);
    const given = userTurn(s.model.requests[0], '看看这个');
    expect(given?.images).toEqual(['data:/images/webui-local-1/pass-1.jpg']);
    expect(given?.content).not.toContain('一只橘猫');
    expect(s.recognition.images).toBe(1);

    s.recognition.vision.resolve();
    expect(await eventually(() => s.archived.length === 1)).toBe(true);
    const [recorded] = (await s.history()).filter(m => m.role === 'user');
    expect(recorded.content).toContain('一只橘猫');
    expect(s.archived[0].content).toContain('一只橘猫');
    expect(s.recognition.images, '整条链只识别一次').toBe(1);
  });

  it('看图方式是主模型时同样不等', async () => {
    const s = await boot({ sees: true, settings: { visionMode: 'main' } });
    void s.send(input('看看这个', [image('pass-2')]));
    expect(await eventually(() => s.model.requests.length === 1)).toBe(true);
    s.recognition.vision.resolve();
  });
});

describe('交原图给主模型：这一轮的正文只留图的引用，不另给识图模型的描述，不管描述写好没有', () => {
  const HINT = '系统预处理的附件描述';
  const hinted = (request: ChatModelRequest) => request.messages.some(m => m.content?.includes(HINT));
  /** 发给模型的这一条去掉前面标的时间与发送者 */
  const said = (request: ChatModelRequest, content: string) =>
    userTurn(request, content)?.content?.replace(/^\(.+?\) \[owner\]: /, '');

  it('判定时先等过识别、描述写好了才开轮：只有引用，没有怎么用描述的说明；存进历史的带描述，下一轮看得到', async () => {
    const s = await boot({ sees: true });
    s.recognition.vision.resolve();
    const message = input('看看这个', [image('ready-1')]);
    await s.svc.processMessage(message);
    expect(message._attachmentDescriptions?.[0]).toContain('一只橘猫');
    await s.send(message);
    await s.send(input('嗯', []));

    const [now, later] = s.model.requests;
    expect(userTurn(now, '看看这个')?.images).toEqual(['data:/images/webui-local-1/ready-1.jpg']);
    expect(said(now, '看看这个')).toBe('看看这个\n[图片 | ref:data:/images/webui-local-1/ready-1.jpg]');
    expect(hinted(now)).toBe(false);
    expect((await s.history()).find(m => m.role === 'user')?.content).toContain('一只橘猫');
    expect(userTurn(later, '看看这个')?.content).toContain('一只橘猫');
  });

  it('途中插进来的、开轮时排着的几条同样', async () => {
    const s = await boot({
      sees: true,
      decide: (_request, n) => (n === 2 ? callTool('no_such_tool', {}, 'call-1') : { content: `回${n}` }),
    });
    s.recognition.vision.resolve();
    const ready = async (content: string, name: string) => {
      const message = input(content, [image(name)]);
      await s.svc.processMessage(message);
      return message;
    };
    const [first, second] = [s.model.hold(1), s.model.hold(2)];
    void s.send(input('先说一句', []));
    await first.entered;
    void s.send(await ready('看看这个', 'ready-2'));
    void s.send(await ready('还有这张', 'ready-3'));
    first.release();
    await second.entered;
    void s.send(await ready('再看这张', 'ready-4'));
    second.release();
    expect(await eventually(() => s.model.requests.length === 3)).toBe(true);
    const last = s.model.requests[2];
    expect(['看看这个', '还有这张', '再看这张'].map(content => said(last, content))).toEqual([
      '看看这个\n[图片 | ref:data:/images/webui-local-1/ready-2.jpg]',
      '还有这张\n[图片 | ref:data:/images/webui-local-1/ready-3.jpg]',
      '再看这张\n[图片 | ref:data:/images/webui-local-1/ready-4.jpg]',
    ]);
    expect(hinted(last)).toBe(false);
  });

  it('排着的几条里只有前面一条的语音有转写：怎么用描述的说明照样给', async () => {
    const s = await boot({ sees: true });
    s.recognition.vision.resolve();
    s.recognition.hearing.resolve();
    const first = s.model.hold(1);
    void s.send(input('先说一句', []));
    await first.entered;
    void s.send(input('听听这个', [voice('ready-6')]));
    void s.send(input('看看这个', [image('ready-6')]));
    await new Promise(r => setTimeout(r, 50));
    first.release();
    expect(await eventually(() => s.model.requests.length === 2)).toBe(true);
    expect(said(s.model.requests[1], '听听这个')).toContain('早上好');
    expect(said(s.model.requests[1], '看看这个')).not.toContain('一只橘猫');
    expect(hinted(s.model.requests[1])).toBe(true);
  });

  it('同一条里语音的转写、引用的那条里的图的描述照旧给', async () => {
    const s = await boot({ sees: true });
    s.recognition.vision.resolve();
    s.recognition.hearing.resolve();
    const message = input('看看这个', [image('ready-5'), voice('ready-5')]);
    message.replyTo = { messageId: '1', content: '[图片: 一只狗 | ref:data:/images/webui-local-1/old.jpg]' };
    await s.svc.processMessage(message);
    await s.send(message);
    const [request] = s.model.requests;
    expect(said(request, '看看这个')).toBe(
      [
        '看看这个',
        '[引用 ? 的消息: [图片: 一只狗 | ref:data:/images/webui-local-1/old.jpg]]',
        '[图片 | ref:data:/images/webui-local-1/ready-5.jpg]',
        '[音频 | ref:data:/audio/webui-local-1/ready-5.ogg] [音频] 早上好',
      ].join('\n'),
    );
    expect(hinted(request)).toBe(true);
  });
});

describe('等描述写进正文再交给她', () => {
  it('主模型不能看图：识别落定之前不开轮；交给主模型的正文带描述', async () => {
    const s = await boot({ sees: false });
    void s.send(input('看看这个', [image('blind-1')]));

    expect(await eventually(() => s.recognition.images === 1)).toBe(true);
    await new Promise(r => setTimeout(r, 50));
    expect(s.model.requests, '识别没落定不开轮').toEqual([]);

    s.recognition.vision.resolve();
    expect(await eventually(() => s.model.requests.length === 1)).toBe(true);
    expect(userTurn(s.model.requests[0], '看看这个')?.content).toContain('一只橘猫');
    expect(s.recognition.images).toBe(1);
  });

  it('看图方式是识图模型：主模型能看图也等描述', async () => {
    const s = await boot({ sees: true, settings: { visionMode: 'model' } });
    void s.send(input('看看这个', [image('describe-1')]));

    expect(await eventually(() => s.recognition.images === 1)).toBe(true);
    await new Promise(r => setTimeout(r, 50));
    expect(s.model.requests).toEqual([]);

    s.recognition.vision.resolve();
    expect(await eventually(() => s.model.requests.length === 1)).toBe(true);
    expect(userTurn(s.model.requests[0], '看看这个')?.content).toContain('一只橘猫');
  });

  it('带语音的：主模型能看图也等转写', async () => {
    const s = await boot({ sees: true });
    void s.send(input('听听这个', [voice('voice-1')]));

    expect(await eventually(() => s.recognition.voices === 1)).toBe(true);
    await new Promise(r => setTimeout(r, 50));
    expect(s.model.requests).toEqual([]);

    s.recognition.hearing.resolve();
    expect(await eventually(() => s.model.requests.length === 1)).toBe(true);
    expect(userTurn(s.model.requests[0], '听听这个')?.content).toContain('早上好');
  });
});

describe('看不了：不等，另成一块写明是哪一条带的与原因，记一条 error', () => {
  it('识图模型没选、主模型不能看图：不识别、不等，写明去哪选', async () => {
    const errors: string[] = [];
    const s = await boot({ sees: false, settings: { visionModel: undefined }, errors });
    void s.send(input('看看这个', [image('unset-1')]));
    expect(await eventually(() => s.model.requests.length === 1)).toBe(true);
    const time = userTurn(s.model.requests[0], '看看这个')?.content?.match(/^\(.+?\)/)?.[0];
    expect(unseenBlock(s.model.requests[0]).split('\n')[1]).toMatch(/\[附了 1 张图，看不了：没选识图模型：.+\]$/);
    expect(unseenBlock(s.model.requests[0]), '与正文前面标的时间对得上').toContain(`- ${time} owner：[附了`);
    expect(s.recognition.images).toBe(0);
    expect(errors.some(e => e.includes('没选识图模型'))).toBe(true);
    // 原因只交给这一次，不进聊天记录
    expect((await s.history()).find(m => m.role === 'user')?.content).not.toContain('看不了');
  });

  it('看图方式是主模型、主模型不能看图：写明原因，不找识图模型', async () => {
    const s = await boot({ sees: false, settings: { visionMode: 'main' } });
    void s.send(input('看看这个', [image('main-blind-1')]));
    expect(await eventually(() => s.model.requests.length === 1)).toBe(true);
    expect(unseenBlock(s.model.requests[0])).toContain('看图方式是「主模型」');
  });

  it('没装 media、主模型不能看图：写明原因，记一条 error', async () => {
    const errors: string[] = [];
    const s = await boot({ sees: false, withMedia: false, errors });
    void s.send(input('看看这个', [image('no-media-1')]));
    expect(await eventually(() => s.model.requests.length === 1)).toBe(true);
    expect(unseenBlock(s.model.requests[0])).toContain(
      '[附了 1 张图，看不了：这一轮的主模型没有登记看图能力，也没装识图插件；它能看图的话，在提供它的插件的「单模型能力覆盖」里把它的能力写全、带上 vision；不能、或那里没有这一栏，就装上「多模态媒体识别」并选一个识图模型]',
    );
    expect(userTurn(s.model.requests[0], '看看这个')?.images).toBeUndefined();
    expect(errors).toHaveLength(1);
  });

  it('没装 media、主模型能看图、存储里读不出这张图：不交，写明读不出', async () => {
    const s = await boot({ sees: true, withMedia: false });
    void s.send(input('看看这个', [image('no-media-2')]));
    expect(await eventually(() => s.model.requests.length === 1)).toBe(true);
    expect(unseenBlock(s.model.requests[0])).toContain('[有 1 张图读不出来，没交给你]');
    expect(userTurn(s.model.requests[0], '看看这个')?.images).toBeUndefined();
  });

  it('一轮里几条带着看不了的图：合成一块、逐条写；途中插进来的另成一块，先前的那一块不动', async () => {
    const s = await boot({
      sees: false,
      settings: { visionModel: undefined },
      decide: (_request, n) => (n === 2 ? callTool('no_such_tool', {}, 'call-1') : { content: `回${n}` }),
    });
    const [first, second] = [s.model.hold(1), s.model.hold(2)];
    void s.send(input('先说一句', []));
    await first.entered;
    void s.send(input('看看这个', [image('several-1')]));
    void s.send(input('还有这两张', [image('several-2'), image('several-3')]));
    await new Promise(r => setTimeout(r, 50));
    first.release();
    await second.entered;
    void s.send(input('再看这张', [image('several-4')]));
    await new Promise(r => setTimeout(r, 50));
    second.release();
    expect(await eventually(() => s.model.requests.length === 3)).toBe(true);

    const blocks = (request: ChatModelRequest) =>
      request.messages
        .filter(m => m.role === 'system' && m.content?.startsWith('这一轮的图里有没交给你的'))
        .map(m => [...m.content!.matchAll(/附了 (\d) 张图/g)].map(([, count]) => count).join());
    expect(s.model.requests.map(blocks)).toEqual([[], ['1,2'], ['1,2', '1']]);
    // 说明都排在它们说的那几条之后
    const start = ({ role, content }: Message) =>
      role === 'tool'
        ? '工具结果'
        : content
          ? content.match(/看看这个|还有这两张|再看这张|^上面最后几条|^这一轮的图里/)?.[0]
          : '调用';
    expect(s.model.requests[2].messages.slice(3).map(start)).toEqual([
      '看看这个',
      '还有这两张',
      '上面最后几条',
      '这一轮的图里',
      '调用',
      '工具结果',
      '再看这张',
      '上面最后几条',
      '这一轮的图里',
    ]);
  });
});

// 挂在这一条上的图不比：交描述与看不了时由 media 在出口剥掉，这里没有登记那个中间件
describe('这一轮的输入发出去的那一条，与下一轮它在历史里的那一条相同（内容、角色、发送者标识）', () => {
  it.each<[string, Parameters<typeof boot>[0]]>([
    ['带识图模型写的描述', { sees: false }],
    ['看不了', { sees: false, settings: { visionModel: undefined } }],
    ['没装 media、主模型不能看图', { sees: false, withMedia: false }],
    ['没装 media、图读不出来', { sees: true, withMedia: false }],
  ])('%s', async (name, opts) => {
    const s = await boot(opts);
    s.recognition.vision.resolve();
    await s.send(input('看看这个', [image(`same-${name}`)]));
    await s.send(input('嗯', []));

    const [now, later] = s.model.requests.map(request => {
      const { role, content, name } = userTurn(request, '看看这个')!;
      return { role, content, name };
    });
    expect(later).toEqual(now);
  });
});

describe('同一条消息只识别一次', () => {
  it('输入阶段的中间件按契约换成展开拷贝：一到就开始的那次识别被拷贝命中，不再识别一遍；交给主模型的正文带描述', async () => {
    const s = await boot({ sees: false });
    s.host.hooks.use.middleware('agent:input:before', async (data, next) => {
      data.message = { ...data.message };
      await next();
    });
    const picture = roomSay('看图', [
      { kind: 'image', data: 'data:/images/onebot_10000_group_20001/onebot/copy-agent-1.jpg' },
    ]);
    await s.host.agent.use.arrive(picture);
    void s.send(picture);
    expect(await eventually(() => s.recognition.images > 0)).toBe(true);
    await new Promise(r => setTimeout(r, 50));
    s.recognition.vision.resolve();
    expect(await eventually(() => s.model.requests.length === 1)).toBe(true);
    expect(s.recognition.images).toBe(1);
    expect(userTurn(s.model.requests[0], '看图')?.content).toContain('一只橘猫');
  });

  it('本机会话一轮在跑时插进带图的输入，排在媒体的中间件之前的中间件换成展开拷贝、还没往下走：插入点等它时与之后的处理命中同一次识别', async () => {
    const copied = deferred();
    const proceed = deferred();
    gates.push(proceed.resolve);
    const s = await boot({
      sees: false,
      decide: (_request, n) => (n === 1 ? callTool('no_such_tool', {}, 'call-1') : { content: `回${n}` }),
      before: async (data, next) => {
        if (data.message.content === '看看这个') {
          data.message = { ...data.message };
          copied.resolve();
          await proceed.promise;
        }
        await next();
      },
    });
    const first = s.model.hold(1);
    void s.send(input('先说一句', []));
    await first.entered;
    void s.send(input('看看这个', [image('copy-joined-1')]));
    await copied.promise;
    first.release();
    expect(await eventually(() => s.model.requests.length === 2), '插入点不等它').toBe(true);
    proceed.resolve();
    s.recognition.vision.resolve();
    expect(await eventually(() => userTurn(s.model.requests.at(-1), '看看这个') !== undefined)).toBe(true);
    expect(userTurn(s.model.requests.at(-1), '看看这个')?.content).toContain('一只橘猫');
    expect(s.recognition.images).toBe(1);
  });
});

describe('等描述期间这一轮被停下：不再等', () => {
  it('清消息历史：不等识别落定就清；清成了，这一轮的输入不归档，识别落定之后也不归档、不发入站已归档', async () => {
    const s = await boot({ sees: false });
    void s.send(input('看看这个', [image('cleared-1')]));
    expect(await eventually(() => s.recognition.images === 1)).toBe(true);

    let cleared = false;
    const clearing = s.host.agent.use.clearing([LOCAL], async () => {
      cleared = true;
      s.local.historyClearedAt = Date.now();
    });
    expect(await eventually(() => cleared, 300), '不等识别落定').toBe(true);
    await clearing;
    s.recognition.vision.resolve();
    await new Promise(r => setTimeout(r, 50));
    expect(s.archived).toEqual([]);
    expect((await s.history()).filter(m => m.role === 'user')).toEqual([]);
    expect(s.model.requests).toEqual([]);
  });

  it('停止键：不等识别落定、以中止收尾，这一轮的输入照常归档；识别落定之后那一条补上描述', async () => {
    const s = await boot({ sees: false });
    const outcomes: string[] = [];
    s.host.hooks.use.middleware('agent:turn:after', async ({ outcome }, next) => {
      outcomes.push(outcome);
      await next();
    });
    void s.send(input('看看这个', [image('stopped-1')]));
    expect(await eventually(() => s.recognition.images === 1)).toBe(true);

    s.host.agent.use.abort(LOCAL);
    expect(await eventually(() => outcomes.length === 1, 300), '不等识别落定').toBe(true);
    expect(outcomes).toEqual(['aborted']);
    expect((await s.history()).filter(m => m.role === 'user')).toHaveLength(1);
    s.recognition.vision.resolve();
    expect(await eventually(() => s.archived.length === 1)).toBe(true);
    expect(s.archived[0].content).toContain('一只橘猫');
    expect(s.model.requests).toEqual([]);
  });
});

describe('媒体服务拒绝这条消息的识别：调用方都接住，不另记告警', () => {
  /** 媒体服务每次调用都交回一个新的拒绝（契约允许实现拒绝）：哪个调用方没接住，就是一个未处理的拒绝，用例随之失败 */
  function refuse(svc: MediaServiceImpl) {
    svc.processMessage = () => Promise.reject(new Error('识别被拒'));
    svc.othersOf = () => Promise.reject(new Error('识别被拒'));
  }

  it('带图、主模型不能看图：输入阶段、开轮与归档都接住，这条照常交给模型并归档', async () => {
    const warns: string[] = [];
    const s = await boot({ sees: false, warns });
    refuse(s.svc);
    void s.send(input('看看这个', [image('refused')]));
    expect(await eventually(() => s.model.requests.length === 1)).toBe(true);
    expect(userTurn(s.model.requests[0], '看看这个')).toBeDefined();
    expect(await eventually(() => s.archived.length === 1)).toBe(true);
    expect(warns.filter(w => w.includes('识别被拒'))).toEqual([]);
  });

  it('带语音的输入阶段要等识别：中间件接住，这条照常交给模型', async () => {
    const warns: string[] = [];
    const s = await boot({ sees: false, warns });
    refuse(s.svc);
    void s.send(input('听听这个', [voice('refused')]));
    expect(await eventually(() => s.model.requests.length === 1)).toBe(true);
    expect(userTurn(s.model.requests[0], '听听这个')).toBeDefined();
    expect(warns.filter(w => w.includes('识别被拒'))).toEqual([]);
  });
});

describe('插进来的输入不挡正在跑的一轮', () => {
  it('主模型不能看图、一轮在跑时插进带图的输入：识别没落定时下一次调用照常发出、不带它与排在它后面的；落定之后的那次按先后带上，正文带描述', async () => {
    const s = await boot({
      sees: false,
      decide: (_request, n) => (n <= 2 ? callTool('no_such_tool', {}, `call-${n}`) : { content: `回${n}` }),
    });
    const first = s.model.hold(1);
    const second = s.model.hold(2);
    void s.send(input('先说一句', []));
    await first.entered;
    void s.send(input('看看这个', [image('joined-1')]));
    void s.send(input('再补一句', []));
    expect(await eventually(() => s.recognition.images === 1)).toBe(true);
    first.release();

    expect(await eventually(() => s.model.requests.length === 2), '识别没落定也照常调模型').toBe(true);
    expect(userTurn(s.model.requests[1], '看看这个')).toBeUndefined();
    expect(userTurn(s.model.requests[1], '再补一句'), '排在没落定的后面的也不越过它').toBeUndefined();

    s.recognition.vision.resolve();
    await new Promise(r => setTimeout(r, 50));
    second.release();
    expect(await eventually(() => s.model.requests.length === 3)).toBe(true);
    const third = s.model.requests[2];
    expect(userTurn(third, '看看这个')?.content).toContain('一只橘猫');
    const order = third.messages.map(m => (typeof m.content === 'string' ? m.content : ''));
    expect(order.findIndex(c => c.includes('看看这个'))).toBeLessThan(order.findIndex(c => c.includes('再补一句')));
  });

  it('这一轮没有下一次调用就收尾：没落定的那一条开下一轮，开轮时等它的识别，正文带描述', async () => {
    const s = await boot({ sees: false });
    const first = s.model.hold(1);
    void s.send(input('先说一句', []));
    await first.entered;
    void s.send(input('看看这个', [image('joined-2')]));
    expect(await eventually(() => s.recognition.images === 1)).toBe(true);
    first.release();

    await new Promise(r => setTimeout(r, 50));
    expect(s.model.requests, '下一轮等识别落定才调模型').toHaveLength(1);
    s.recognition.vision.resolve();
    expect(await eventually(() => s.model.requests.length === 2)).toBe(true);
    expect(userTurn(s.model.requests[1], '看看这个')?.content).toContain('一只橘猫');
  });
});

describe('上文里的图不等', () => {
  it('本机会话：上一轮直通的图识别没落定，下一轮的上文里给它的图片引用；落定之后补成描述', async () => {
    const s = await boot({ sees: true });
    void s.send(input('看看这个', [image('ctx-local')]));
    expect(await eventually(() => s.model.requests.length === 1)).toBe(true);
    // 这一轮答完、收尾之后再说一句：上一轮那张图还在识别
    await new Promise(r => setTimeout(r, 50));
    void s.send(input('再说一句', []));
    expect(await eventually(() => s.model.requests.length === 2)).toBe(true);
    const earlier = userTurn(s.model.requests[1], '看看这个');
    expect(earlier?.content).toContain('[图片 | ref:data:/images/webui-local-1/ctx-local.jpg]');
    expect(earlier?.images ?? []).toEqual([]);

    s.recognition.vision.resolve();
    expect(await eventually(() => s.archived.some(m => m.content?.includes('一只橘猫')))).toBe(true);
    const [recorded] = (await s.history()).filter(m => m.role === 'user');
    expect(recorded.content).toContain('[图片: 一只橘猫 | ref:data:/images/webui-local-1/ctx-local.jpg]');
    expect(recorded.content).not.toContain('[图片 | ref:');
  });

  it('前面判定不回的图识别没落定：开轮不等它，上文里给它的图片引用；落定后那一条补上描述，下一轮的上文里看得到', async () => {
    const s = await boot({ sees: false });
    const archive = s.host.messageArchive.use;
    // 群里一张图到了、判定不回：一到就记下（开始识别），判完补成最终的样子
    const picture = roomSay('看图', [
      { kind: 'image', data: 'data:/images/onebot_10000_group_20001/onebot/ctx-1.jpg' },
    ]);
    await s.host.agent.use.arrive(picture);
    await archive.archiveIncoming(picture);
    expect(await eventually(() => s.recognition.images === 1)).toBe(true);

    const first = roomSay('在吗');
    await s.host.agent.use.arrive(first);
    void s.send(first);
    expect(await eventually(() => s.model.requests.length === 1), '上文里的图识别没落定也开轮').toBe(true);
    const context = JSON.stringify(s.model.requests[0].messages);
    const pointer = '[图片 | ref:data:/images/onebot_10000_group_20001/onebot/ctx-1.jpg]';
    const mentions = s.model.requests[0].messages
      .map(m => (typeof m.content === 'string' ? m.content : ''))
      .filter(content => content.includes('ctx-1.jpg'));
    expect(mentions.length).toBeGreaterThan(0);
    for (const content of mentions) expect(content.split(pointer), '正文里已有的引用不重复').toHaveLength(2);
    expect(context).not.toContain('一只橘猫');

    s.recognition.vision.resolve();
    expect(await eventually(() => s.archived.some(m => m.content?.includes('一只橘猫')))).toBe(true);
    const second = roomSay('再看看');
    await s.host.agent.use.arrive(second);
    void s.send(second);
    expect(await eventually(() => s.model.requests.length === 2)).toBe(true);
    expect(JSON.stringify(s.model.requests[1].messages)).toContain('一只橘猫');
  });
});
