import { afterEach, describe, expect, it } from 'vitest';
import { authority, type Judgment, type Threshold, type TurnPeople } from '../../packages/api-authority/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { sessionDirName } from '../../packages/api-media/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { reach } from '../../packages/api-reach/src/index.js';
import { type AccessVerdict, sessionManager } from '../../packages/api-session-manager/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { type RegisteredTool, type ToolCallContext, tools } from '../../packages/api-tools/src/index.js';
import { type App, definePlugin, provide } from '../../packages/core/src/index.js';
import imageSenderPlugin from '../../packages/plugin-image-sender/src/index.js';
import { setMediaRuntime } from '../../packages/plugin-media/src/runtime.js';
import { type MediaConfigResolved, MediaServiceImpl } from '../../packages/plugin-media/src/service.js';
import { registerMediaTools } from '../../packages/plugin-media/src/tools.js';
import type { IncomingMessage, OutgoingMessage } from '../../packages/schema-message/src/index.js';
import { silentLogger } from '../fixtures/authority.js';
import { png } from '../fixtures/file-heads.js';
import { storedRoom } from '../fixtures/rooms.js';
import { emptyMediaCaps } from '../fixtures/service-ref.js';
import { ONEBOT_TYPES, SAME_PLATFORM_CONFIG, startSettings } from '../fixtures/session-settings.js';
import { toolContext } from '../fixtures/tool-call.js';

// ════════════════════════════════════════════════════════════
// 发媒体、看图的工具与回复里的媒体标记接上会话管理的取用规则（真的会话管理，读范围设成同平台）：
// - send_attachment 的 ref 与 analyze_image 的 image 按这次调用过 api-media 的 attachmentScopeOf：别的会话的经契约的包装函数换成取用
//   判定，不看是谁要取，范围按取的一方，交给工具调用上下文的 approveFor、照它的结论（门槛与出卡由守卫判）；不在会话附件目录下的
//   存储地址谁都取不了、不交；网址与 data URI 不取别的会话的东西，交空的判定。逐行的表跑 send_attachment，analyze_image 只核接线；
// - 她回复里存储地址的标记过同一份判据，范围外的不转，范围按出站的目标会话判。
// 本机文件（真实路径）的那一半见 media-local-files。存储、权限与工具服务是替身。
// ════════════════════════════════════════════════════════════

const SELF = '10000';
const G1 = `onebot:${SELF}:group:20001`;
const G2 = `onebot:${SELF}:group:20002`;
/** 群成员 B 与她的私聊，owner 与她的私聊 */
const PB = `onebot:${SELF}:private:30002`;
const PO = `onebot:${SELF}:private:39999`;
/** 别的平台的群 */
const X1 = 'chat2:777:group:40001';
const SM = '@aalis/plugin-session-manager';
const A = { platform: 'onebot', userId: '30001' };
const OWNER = { platform: 'onebot', userId: '39999' };
const OWNER_WEBUI = { platform: 'webui', userId: 'console' };

const PNG = png();
/** 一个会话附件目录里的图 */
const imageOf = (sessionId: string) => `attachments:/${sessionDirName(sessionId)}/image.0123456789abcdef.png`;
/** 不在任何会话附件目录下的存储地址 */
const LOCAL = 'data:/downloads/zz-placeholder.png';
const FILES = new Map<string, Uint8Array>([...[G2, PB, X1].map(imageOf), LOCAL].map(uri => [uri, PNG]));

const SEND_OUT_OF_SCOPE =
  '这个引用不在这一轮能取的范围里：只认会话里的附件引用（工具结果或历史里的 ref），认不出是哪个会话的也不能取；本机文件用 path';
const VIEW_OUT_OF_SCOPE =
  '这张图不在这一轮能看的范围里：只认会话里的附件引用（工具结果或历史里的 ref），认不出是哪个会话的也不能看；本机文件用 path';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 只有读文件与列目录（会话附件服务取元信息时列目录，这里的附件都没有元信息） */
const fileStorage = {
  readFile: async (uri: string) => read(uri),
  readFileRange: async (uri: string, start: number, end: number) => read(uri).subarray(start, end),
  list: async () => ({ entries: [] }),
} as unknown as StorageService;

function read(uri: string): Uint8Array {
  const data = FILES.get(uri);
  if (!data) throw Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
  return data;
}

/** sessionScoped 里的会话本会话层的读范围与自动带进来的会话设成一项不勾 */
async function setup(sessionScoped: string[] = []) {
  const handlers = new Map<string, RegisteredTool['handler']>();
  const isOwner = (platform: string, userId?: string) =>
    (platform === OWNER.platform && userId === OWNER.userId) ||
    (platform === OWNER_WEBUI.platform && userId === OWNER_WEBUI.userId);
  const started = await startSettings({
    doc: { sessionConfig: SAME_PLATFORM_CONFIG },
    adapters: [{ platform: 'onebot', sessionTypes: ONEBOT_TYPES }],
    stored: Object.fromEntries([G1, G2, PB, PO, X1].map(id => [id, storedRoom(id)])),
    first: [
      definePlugin({
        name: 'zz-tools',
        uses: { provide },
        apply: ({ provide }) => {
          provide.use(tools, {
            register(tool: Omit<RegisteredTool, 'pluginName'>) {
              handlers.set(tool.definition.function.name, tool.handler);
              return () => void handlers.delete(tool.definition.function.name);
            },
            registerGroup: () => () => {},
          } as never);
        },
      }),
      definePlugin({
        name: 'zz-storage',
        uses: { provide },
        apply: ({ provide }) => void provide.use(storage, fileStorage),
      }),
      definePlugin({
        name: 'zz-authority',
        uses: { provide },
        apply: ({ provide }) =>
          void provide.use(authority, {
            isOwner,
            meetsLevel: (people: TurnPeople, threshold: Threshold) =>
              threshold === 'owner' && people.length > 0 && people.every(p => isOwner(p.platform, p.userId)),
          } as never),
      }),
    ],
    plugins: [imageSenderPlugin],
  });
  const { app } = started;
  apps.push(app);
  for (const sessionId of sessionScoped) {
    for (const key of ['readScope', 'passiveScope']) {
      await started.admin.update({ sessionId }, { plugin: SM, key, value: [] });
    }
  }
  started.host.events.use.on('outbound:message', message => {
    message.delivery = Promise.resolve({ ok: true });
  });
  setMediaRuntime({ proc: {} as never, storage: fileStorage, network: {} as never });
  const config = {
    vision: { recognizeOnArrival: false, delivery: 'passthrough', maxTokens: 300 },
    audio: { mode: 'disabled' },
    video: { mode: 'disabled' },
    animatedImage: { maxFrames: 4 },
    contextHistory: { enabled: false, maxMessages: 0 },
  } as unknown as MediaConfigResolved;
  registerMediaTools(
    app.bind({ tools, memory, events, sessionManager, storage, reach }),
    new MediaServiceImpl(emptyMediaCaps(silentLogger()), config),
  );
  const call = async (name: string, args: Record<string, unknown>, ctx: ToolCallContext) => {
    const handler = handlers.get(name);
    if (!handler) throw new Error(`工具 ${name} 未注册`);
    return handler(args, ctx);
  };
  const host = app.bind({ hooks });
  const dispatch = (message: OutgoingMessage) =>
    host.hooks.use.run('outbound:dispatch', { message, metadata: {} }, async () => {});
  let turns = 0;
  /** 一轮里她的回复经网关派发：先跑 agent:turn:before（输入是 inputs），回复带这一轮的回合 id、发往 to（缺省是这一轮的会话） */
  const replyIn = async (inputs: IncomingMessage[], content: string, to?: string) => {
    const turnId = `t${++turns}`;
    const sessionId = inputs[0].sessionId;
    const message: OutgoingMessage = { sessionId: to ?? sessionId, source: 'agent', markup: true, content, turnId };
    const data = { turnId, sessionId, inputs: inputs.map(m => ({ message: m })) };
    await host.hooks.use.run('agent:turn:before', data, async () => {
      await dispatch(message);
    });
    return message.attachments?.map(att => att.data) ?? [];
  };
  return { call, dispatch, replyIn };
}

/** 在 G1 里亲手发来的一轮的工具调用：approveFor 记下交来的判定，给了 refuse 时按它拒，否则照 toolContext 的 */
function inG1(who: { platform: string; userId: string }, refuse?: string) {
  const judged: Array<readonly Judgment[]> = [];
  const base = toolContext({
    sessionId: G1,
    platform: who.platform,
    userId: who.userId,
    inbound: {},
    acceptsImages: true,
  });
  const ctx: ToolCallContext = {
    ...base,
    approveFor: async take => {
      judged.push(take);
      return refuse === undefined ? base.approveFor(take) : { ok: false, reason: refuse };
    },
  };
  return { ctx, judged };
}

const IN: AccessVerdict = { ok: true, inRange: true, passive: true };
const OUT: AccessVerdict = { ok: true, inRange: false, passive: false };
const PNG_URI = `data:image/png;base64,${Buffer.from(PNG).toString('base64')}`;

/** judgment：交给 approveFor 的判定，没有的是取不了、不交；sessionScoped：本会话层的读范围与自动带进来的会话设成一项不勾的会话 */
const ROWS: Array<
  [label: string, who: typeof A, target: string, judgment: AccessVerdict[] | undefined, sessionScoped?: string[]]
> = [
  ['群成员取同平台别的群的', A, imageOf(G2), [IN]],
  ['群的本会话层设成本会话时，群成员取同平台别的群的', A, imageOf(G2), [OUT], [G1]],
  ['只把别的群设成本会话时，群成员取它的', A, imageOf(G2), [IN], [G2]],
  [
    '群成员取同平台别人与她的私聊里的',
    A,
    imageOf(PB),
    [{ ok: true, inRange: true, passive: true, holder: { platform: 'onebot', userId: '30002' } }],
  ],
  ['群成员取别的平台的会话里的', A, imageOf(X1), [OUT]],
  ['群成员取不在会话附件目录下的存储地址', A, LOCAL, undefined],
  ['owner 在群里亲手取不在会话附件目录下的存储地址', OWNER, LOCAL, undefined],
];

describe('send_attachment 与 analyze_image 按会话管理的取用规则', () => {
  it.each(ROWS)('send_attachment：%s', async (_label, who, target, judgment, sessionScoped) => {
    const { call } = await setup(sessionScoped);
    const { ctx, judged } = inG1(who);
    const result = JSON.parse(String(await call('send_attachment', { kind: 'image', ref: target }, ctx)));
    expect(result).toEqual(
      judgment ? { ok: true, sent: { kind: 'image', via: 'ref', ref: target } } : { error: SEND_OUT_OF_SCOPE },
    );
    expect(judged).toEqual(judgment ? [judgment] : []);
  });

  it('analyze_image 带这次调用判：同平台别的群的交取用判定、能看；不在会话附件目录下的谁都看不了、不交', async () => {
    const { call } = await setup();
    const member = inG1(A);
    expect(await call('analyze_image', { image: imageOf(G2) }, member.ctx)).toMatchObject({
      images: [expect.stringMatching(/^data:image\/png;base64,/)],
    });
    expect(member.judged).toEqual([[IN]]);
    for (const who of [A, OWNER]) {
      const viewer = inG1(who);
      expect(JSON.parse(String(await call('analyze_image', { image: LOCAL }, viewer.ctx)))).toEqual({
        error: VIEW_OUT_OF_SCOPE,
      });
      expect(viewer.judged).toEqual([]);
    }
  });

  it('网址与 data URI 不取别的会话的东西：交空的判定', async () => {
    const { call } = await setup();
    const sender = inG1(A);
    const url = 'https://example.invalid/a.png';
    expect(JSON.parse(String(await call('send_attachment', { kind: 'image', url }, sender.ctx)))).toEqual({
      ok: true,
      sent: { kind: 'image', via: 'url', ref: url },
    });
    expect(sender.judged).toEqual([[]]);
    const viewer = inG1(A);
    expect(await call('analyze_image', { image: PNG_URI }, viewer.ctx)).toMatchObject({
      images: [expect.stringMatching(/^data:image\/png;base64,/)],
    });
    expect(viewer.judged).toEqual([[]]);
  });

  it('取用判定拒绝时 send_attachment 与 analyze_image 照它拒绝，回它给的原因', async () => {
    const { call } = await setup();
    const refusing = inG1(A, '<取用判定给的原因>').ctx;
    for (const args of [{ ref: imageOf(G2) }, { url: 'https://example.invalid/a.png' }]) {
      const sent = await call('send_attachment', { kind: 'image', ...args }, refusing);
      expect(JSON.parse(String(sent))).toEqual({ error: '<取用判定给的原因>' });
    }
    for (const image of [imageOf(G2), PNG_URI]) {
      const viewed = await call('analyze_image', { image }, refusing);
      expect(JSON.parse(String(viewed))).toEqual({ error: '<取用判定给的原因>' });
    }
  });
});

describe('她回复里存储地址的标记', () => {
  const markup = `一<image url="${imageOf(G2)}"/>二<image url="${imageOf(PB)}"/>三<image url="${imageOf(X1)}"/>四<image url="${LOCAL}"/>`;

  it('群里没有人的一轮：同平台别的群的转成附件；私聊里的（主人是对端）、别的平台的与不在会话附件目录下的不转，留在正文里', async () => {
    const { dispatch } = await setup();
    const message: OutgoingMessage = { sessionId: G1, source: 'agent', markup: true, content: markup };
    await dispatch(message);
    expect(message.attachments).toEqual([{ kind: 'image', data: imageOf(G2) }]);
    expect(message.content).toBe(
      `一二<image url="${imageOf(PB)}"/>三<image url="${imageOf(X1)}"/>四<image url="${LOCAL}"/>`,
    );
  });

  it('受众只有 owner 的会话里空闲开话题那一轮（没有人的一轮）：同平台别的群的照转', async () => {
    const { replyIn } = await setup();
    const idle: IncomingMessage = { content: '<占位>', sessionId: PO, platform: 'onebot', source: 'idle-trigger' };
    expect(await replyIn([idle], `<image url="${imageOf(G2)}"/>`)).toEqual([imageOf(G2)]);
  });
});

describe('她回复里存储地址的标记：别的会话的按出站的目标会话', () => {
  /** sessionId 里 who 亲手说的一句 */
  const said = (sessionId: string, who: { platform: string; userId: string }): IncomingMessage => ({
    content: '<占位>',
    sessionId,
    platform: who.platform,
    userId: who.userId,
  });
  const tag = (uri: string) => `<image url="${uri}"/>`;

  it('按这一轮的人判：私聊里的只对私聊的对端本人转；owner 的一轮范围外的也转', async () => {
    const { replyIn } = await setup();
    const B = { platform: 'onebot', userId: '30002' };
    expect(await replyIn([said(G1, A)], tag(imageOf(PB)))).toEqual([]);
    expect(await replyIn([said(G1, B)], tag(imageOf(PB)))).toEqual([imageOf(PB)]);
    expect(await replyIn([said(G1, A)], tag(imageOf(X1)))).toEqual([]);
    expect(await replyIn([said(G1, OWNER)], tag(imageOf(X1)))).toEqual([imageOf(X1)]);
  });

  it('范围按出站的目标会话判：带着这一轮的回合 id 发往别的会话的，那个会话自己的媒体照转', async () => {
    const { replyIn } = await setup();
    expect(await replyIn([said(G1, A)], tag(imageOf(X1)), X1)).toEqual([imageOf(X1)]);
  });
});
