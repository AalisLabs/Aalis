import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agent as agentService } from '../../packages/api-agent/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway, INBOUND_PHASE } from '../../packages/api-gateway/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { network } from '../../packages/api-network/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, hostRestart, provide, services } from '../../packages/core/src/index.js';
import onebotPlugin from '../../packages/plugin-adapter-onebot/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import triggerPolicyPlugin from '../../packages/plugin-trigger-policy/src/index.js';
import { type IncomingMessage, type Message, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { drain, type Frame, ok, push, wire, wires } from '../fixtures/onebot-wire.js';
import { StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { wrapMemory } from '../fixtures/wrap-memory.js';
import { deferred } from '../helpers/deferred.js';
import { within } from '../helpers/settling.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 重启、重载、断线与账号离线之后补漏收：每个房间落盘记着收到到哪，取到它或清空的时刻就停。执行过的指令、回滚与清空掉的话不会当成漏收
// 补进历史，离线时漏收的照补。
//
// 网关、指令、权限、代理、存档、会话管理与适配器都是真的，模型是替身；实现端是进程内的替身，存着这个群从早到晚的消息，按消息号往前
// 翻页。几次运行共用同一份记忆，等于重启。
// ════════════════════════════════════════════════════════════

/** 实现端怎么答取历史的请求；没给、交回 undefined 时照存着的翻页 */
let onHistory: ((params: Frame) => Frame | undefined) | undefined;
/** 取历史的请求各问的是哪个群、哪个人 */
let asked: number[];
/** 实现端收到这些动作不回；最后一次问的记在 pending 里，用例可以之后再答 */
let unanswered: Set<string>;
let pending: Map<string, string>;
/** 实现端隔几拍才答取历史的请求 */
let lag: number;
/** 实现端此刻登录着的账号 */
let account: number;
/** 账号没登录：取账号信息时实现端回失败，get_status 说不在线 */
let loggedOut: boolean;
/** 实现端给的陌生人昵称，没有的给空串 */
let strangerName: string;
/** 实现端怎么答 get_status；没给时照 loggedOut 说在不在线 */
let onStatus: (() => Frame) | undefined;
/** 连接的配置里写没写账号 */
let selfId: string | undefined;
/** 实现端存着的各条，从早到晚 */
let platformHistory: Frame[];
let replies = 0;
const NOT_LOGGED_IN = { status: 'failed', retcode: 100, message: 'QQ 未登录', data: null };
const statusOf = (online: boolean | null) => ok({ online, good: online === true });
vi.mock('../../packages/plugin-adapter-onebot/node_modules/ws/wrapper.mjs', async () => {
  const { onebotWire } = await import('../fixtures/onebot-wire.js');
  return onebotWire(({ action, params, echo }) => {
    if (action.endsWith('_msg_history')) asked.push(Number(params.group_id ?? params.user_id));
    if (unanswered.has(action)) {
      pending.set(action, echo);
      return undefined;
    }
    if (action === 'get_login_info') {
      return loggedOut ? NOT_LOGGED_IN : ok({ user_id: account, nickname: '她' });
    }
    if (action === 'get_stranger_info') return ok({ user_id: params.user_id, nickname: strangerName });
    if (action === 'get_status') return onStatus?.() ?? statusOf(!loggedOut);
    if (action === 'get_group_msg_history' || action === 'get_friend_msg_history') {
      const answer = onHistory?.(params);
      if (answer) return answer;
      const list = platformHistory.filter(m =>
        action === 'get_group_msg_history'
          ? m.group_id === params.group_id
          : m.message_type === 'private' && m.user_id === params.user_id,
      );
      const end =
        params.message_id === undefined ? list.length : list.findIndex(m => m.message_id === params.message_id) + 1;
      // 历史里的收件账号是此刻登录着的账号
      const page = ok({
        messages: list.slice(Math.max(0, end - Number(params.count)), end).map(m => ({ ...m, self_id: account })),
      });
      if (!lag) return page;
      void (async () => {
        for (let i = 0; i < lag; i++) await drain();
        push({ ...page, echo });
      })();
      return undefined;
    }
    return ok({ message_id: 900000 + ++replies });
  });
});

const OWNER = 30009;
const GROUP = 20001;
/** 命名空间与各房间的键：每个房间收到过哪些记在这里 */
const NS = 'onebot:received';

const stops: Array<() => unknown> = [];
let store: MemoryService;
let nextId: number;
/** 本机的钟由用例拨（见 post）；timeouts 为真时定时器也由用例拨 */
function clock(timeouts = false) {
  const now = Date.now();
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: timeouts ? ['Date', 'setTimeout', 'clearTimeout'] : ['Date'], now });
}
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1_700_001_000_500 });
  platformHistory = [];
  onHistory = undefined;
  asked = [];
  unanswered = new Set();
  pending = new Map();
  lag = 0;
  account = 10000;
  loggedOut = false;
  strangerName = '';
  onStatus = undefined;
  selfId = '10000';
  nextId = 1000;
  // 记忆比各次运行活得久
  const disk = new App({ logger: silentLogger() });
  stops.push(() => disk.stop());
  await disk.plugins.register(memoryInMemoryPlugin);
  store = disk.bind({ services }).services.use.get(memory) as MemoryService;
});
afterEach(async () => {
  vi.useRealTimers();
  for (const stop of stops.splice(0).reverse()) await stop();
});

/** 走完在途的各步：替身都在进程内，不经定时器 */
const settle = async () => {
  for (let i = 0; i < 60; i++) await drain();
};

/**
 * 群里的一条：实现端存下它；isPrivate 为真时是发送者与她的私聊；sameSecond 为真时与上一条同一秒，否则晚一秒。平台的发送时间只到秒，
 * 本机的钟停在这一秒的一半：清空记下的时刻落在它前后两条之间
 */
function post(text: string, { user = 30001, group = GROUP, isPrivate = false, sameSecond = false } = {}): Frame {
  const id = ++nextId;
  if (!sameSecond) vi.setSystemTime(Date.now() + 1000);
  const frame: Frame = {
    post_type: 'message',
    message_type: isPrivate ? 'private' : 'group',
    ...(isPrivate ? {} : { group_id: group }),
    message_id: id,
    self_id: account,
    user_id: user,
    time: Math.floor(Date.now() / 1000),
    sender: { user_id: user, nickname: `昵称${user}` },
    message: [{ type: 'text', data: { text } }],
  };
  platformHistory.push(frame);
  return frame;
}
/** 实现端存下一条并推给她 */
async function say(text: string, where: Parameters<typeof post>[1] = {}) {
  push(post(text, where));
  await settle();
}
/** 到下一次写（在假定时器下） */
async function flush() {
  await vi.advanceTimersByTimeAsync(5_000);
  await settle();
}
/** 账号上线或离线，连接不断 */
const online = (now: boolean) =>
  push({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: 10000, status: { online: now, good: now } });
/** 实现端的账号下线再上线：同一条连接上重新补一遍存档 */
async function relogin() {
  for (const now of [false, true]) {
    online(now);
    await settle();
  }
}

/**
 * 装上全套并连上。agent 为假时不装代理（没有它，消息记不进历史）；hold 给了时，正文是它的那条在指令相位停住、放开之后吞掉；
 * policy 为真时装上触发策略：群里没叫她的话判下来不回；download 给了时，下附件由它答
 */
async function boot({
  agent = true,
  hold,
  policy = false,
  memory: wrap,
  download,
}: {
  agent?: boolean;
  hold?: string;
  policy?: boolean;
  memory?: (inner: MemoryService) => Partial<Record<keyof MemoryService, unknown>>;
  download?: () => Promise<Response>;
} = {}) {
  const lines: string[] = [];
  const record = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
  const logger = { ...silentLogger(), warn: record, error: record };
  logger.child = () => logger;
  const { app, store: doc } = hostedApp(
    {
      owners: [{ platform: 'onebot', userId: String(OWNER) }],
      plugins: { [triggerPolicyPlugin.name]: { intervalMode: 'fixed', fixedInterval: 1000 } },
    },
    { logger },
  );
  let stopped: Promise<unknown> | undefined;
  const stop = () => (stopped ??= app.stop());
  stops.push(stop);
  await registerHubs(app);
  if (!download) await registerNetwork(app);
  const host = app.bind({ provide, events, hooks, sessionManager, gateway, agent: agentService, contributions });
  if (download) host.provide.use(network, { fetchUntrusted: download, agentFor: () => undefined } as never);
  host.provide.use(storage, memoryStorage(new Map()));
  host.provide.use(processService, {} as never);
  host.provide.use(hostRestart, { restart: () => void stop() } as never, { exclusive: true });
  const retractMemory = host.provide.use(memory, wrap ? wrapMemory(store, wrap(store)) : store);
  const released = deferred<void>();
  if (hold)
    host.hooks.use.middleware(INBOUND_PHASE.COMMAND, async ({ message }, next) => {
      if (message.content !== hold) return next();
      await released.promise;
    });
  await app.plugins.register(stepModelPlugin(new StepModel(() => ({ content: '好' }))));
  await app.plugins.register(sessionManagerPlugin);
  await app.plugins.register(sessionSettingsPlugin);
  await app.plugins.register(toolsPlugin);
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  if (agent) await app.plugins.register(agentPlugin, { systemPrompt: 'test' });
  await app.plugins.register(gatewayPlugin);
  await registerFromDoc(app, doc, authorityPlugin);
  if (policy) await registerFromDoc(app, doc, triggerPolicyPlugin);
  await app.plugins.register(commandsPlugin);
  const install = () =>
    app.plugins.register(onebotPlugin, {
      connections: [{ url: 'ws://example.invalid', protocol: 'v11', selfId }],
    });
  await install();
  const connect = async () => {
    wire.emit('open');
    await settle();
  };
  await connect();
  for (const { instanceId, state } of app.plugins.getStatus())
    if (state !== 'active') throw new Error(`${instanceId}: ${state}`);
  const inbound: IncomingMessage[] = [];
  host.events.use.on('inbound:message', m => void inbound.push(m));
  return { app, host, stop, install, connect, inbound, lines, retractMemory, release: () => released.resolve() };
}
/** 重载适配器，重新连上 */
async function reload({ app, install, connect }: Awaited<ReturnType<typeof boot>>) {
  await app.plugins.unload(onebotPlugin.name);
  await install();
  await connect();
}

/** 机器人账号 selfId 在平台上这个窗口的会话 id */
async function roomId(targetId = String(GROUP), selfId = '10000'): Promise<string> {
  const rows = await store.listMetadata('sessions');
  const row = rows.find(r => {
    const chat = r.data.originChat as { targetId?: string; selfId?: string } | undefined;
    return chat?.targetId === targetId && chat.selfId === selfId;
  });
  if (!row) throw new Error(`没有房间 ${targetId}`);
  return row.key;
}
/** 历史里别人说的各条（去掉发送者前缀） */
async function heard(sessionId: string): Promise<string[]> {
  const rows = await store.getFullHistory(sessionId, Infinity);
  return rows
    .filter(m => m.role === 'user')
    .map(m => String(m.metadata?.[WellKnownMetadataKeys.SpokenContent] ?? m.content));
}
/** 会话里早就有过的一条入站：一条都没有的认不出从哪接，不补 */
const seed = (sessionId: string) =>
  store.saveMessage(sessionId, {
    role: 'user',
    content: '早',
    timestamp: 1_600_000_000_000,
    metadata: { [WellKnownMetadataKeys.MessageId]: '1' },
  });
/** 像回滚那样删掉历史里正文含 text 的那条起的全部 */
async function rollback(sessionId: string, text: string) {
  const rows = await store.getFullHistory(sessionId, Infinity);
  const from = rows.findIndex(m => String(m.content).includes(text));
  await store.deleteMessagesByTimestamps(
    sessionId,
    rows.slice(from).map(m => m.timestamp!),
  );
}

describe('重启之后补存档不把收到过的当成漏收', () => {
  it('敲过的指令不补，离线时漏收的照补', async () => {
    const first = await boot();
    await say('早');
    await say('/help');
    await first.stop();
    post('离线时说的');
    await boot();
    expect(await heard(await roomId())).toEqual(['早', '离线时说的']);
  });

  it('只敲过指令、没说过话的群：离线时漏收的照补', async () => {
    const first = await boot();
    await say('/help');
    await first.stop();
    post('离线时说的');
    await boot();
    expect(await heard(await roomId())).toEqual(['离线时说的']);
  });

  it('补完之后敲的指令：再重启也不补', async () => {
    const first = await boot();
    await say('早');
    await first.stop();
    const second = await boot();
    await say('/help');
    await second.stop();
    await boot();
    expect(await heard(await roomId())).toEqual(['早']);
  });

  it('让她重启的那条 /restart 不补', async () => {
    await boot();
    await say('早');
    await say('/restart', { user: OWNER });
    await settle();
    post('离线时说的');
    await boot();
    expect(await heard(await roomId())).toEqual(['早', '离线时说的']);
  });

  it('回滚掉的话不补', async () => {
    const first = await boot();
    await say('早');
    await say('画一张');
    await rollback(await roomId(), '画一张');
    await first.stop();
    post('离线时说的');
    await boot();
    expect(await heard(await roomId())).toEqual(['早', '离线时说的']);
  });

  it('从历史里认下点之后没人说话：再重启，更早回滚掉的话也不补', async () => {
    const first = await boot();
    await say('回滚掉的');
    await rollback(await roomId(), '回滚掉的');
    await say('早');
    await first.stop();
    await store.deleteMetadata(NS, await roomId());
    for (let i = 0; i < 2; i++) {
      const next = await boot();
      expect(await heard(await roomId())).toEqual(['早']);
      await next.stop();
      expect(next.lines).toEqual([]);
    }
  });

  it('补进来的话回滚掉之后，再重启也不补', async () => {
    const first = await boot();
    await say('早');
    await first.stop();
    post('漏掉的');
    const second = await boot();
    const room = await roomId();
    expect(await heard(room)).toEqual(['早', '漏掉的']);
    await rollback(room, '漏掉的');
    await second.stop();
    post('离线时说的');
    await boot();
    expect(await heard(room)).toEqual(['早', '离线时说的']);
  });

  it('最后说的那条在平台上撤回了：按发送时间认，再早的指令也不补', async () => {
    const first = await boot();
    for (const text of ['早', '/status', '撤回的']) await say(text);
    await first.stop();
    platformHistory = platformHistory.filter(m => m.message_id !== nextId);
    post('离线时说的');
    await boot();
    expect(await heard(await roomId())).toEqual(['早', '撤回的', '离线时说的']);
  });

  it.each(['/help', '画一张'])('同一秒里的几条取后收到的（后一条是 %s，说的随后回滚掉）', async text => {
    const first = await boot();
    await say('早');
    await say(text, { sameSecond: true });
    const room = await roomId();
    if (text === '画一张') await rollback(room, text);
    await first.stop();
    post('离线时说的');
    await boot();
    expect(await heard(room)).toEqual(['早', '离线时说的']);
  });

  it.each([
    ['落盘记着的', true],
    ['没有记过、从历史里认的', false],
  ])('漏收的与最后收到的那条在同一秒（%s）：照补', async (_what, recorded) => {
    const first = await boot();
    await say('早');
    await say('最后一句');
    await first.stop();
    if (!recorded) await store.deleteMetadata(NS, await roomId());
    post('漏掉的', { sameSecond: true });
    await boot();
    expect(await heard(await roomId())).toEqual(['早', '最后一句', '漏掉的']);
  });

  it.each([
    ['比之后补进来的早', false],
    ['与之后补进来的在同一秒', true],
  ])('断线之前敲的指令%s：算的是补进来的那条', async (_when, sameSecond) => {
    const first = await boot();
    await say('早');
    await say('/help');
    post('漏掉的', { sameSecond });
    await relogin();
    const room = await roomId();
    expect(await heard(room)).toEqual(['早', '漏掉的']);
    await rollback(room, '漏掉的');
    await first.stop();
    await boot();
    expect(await heard(room)).toEqual(['早']);
  });

  it('换过账号：同一个群里两个账号各记各的，换回来时不在线期间说的照补', async () => {
    const first = await boot();
    await say('早');
    await say('/help');
    await first.stop();
    account = 20000;
    const second = await boot();
    await say('另一个账号在时说的');
    await say('/status');
    await second.stop();
    account = 10000;
    platformHistory = platformHistory.filter(m => m.message_id !== nextId);
    post('离线时说的');
    await boot();
    expect(await heard(await roomId())).toEqual(['早', '另一个账号在时说的', '离线时说的']);
    expect(await heard(await roomId(String(GROUP), '20000'))).toEqual(['另一个账号在时说的']);
  });

  it('适配器重载之后也一样', async () => {
    const { app, install, connect } = await boot();
    await say('早');
    await say('/help');
    await app.plugins.unload(onebotPlugin.name);
    post('重载时说的');
    await install();
    await connect();
    expect(await heard(await roomId())).toEqual(['早', '重载时说的']);
  });

  it('私聊同样', async () => {
    const first = await boot();
    await say('在吗', { isPrivate: true });
    await say('/help', { isPrivate: true });
    await first.stop();
    post('离线时说的', { isPrivate: true });
    await boot();
    expect(await heard(await roomId('30001'))).toEqual(['在吗', '离线时说的']);
  });
});

it('停用时还在取资料、之后才交出的一条指令：执行过，重载之后不补', async () => {
  const first = await boot();
  await say('早');
  unanswered.add('get_group_info');
  await say('/help', { group: GROUP + 1 });
  unanswered.clear();
  const room = await roomId(String(GROUP + 1));
  await seed(room);
  await reload(first);
  expect(await heard(room)).toEqual(['早']);
});

describe('补进来的与补完前后收到的，点取平台上晚的那条', () => {
  it('缺口里说的一句，补完之后回滚掉：再重启也不补', async () => {
    const first = await boot();
    await say('早');
    await first.stop();
    post('漏掉的');
    onHistory = () => ({ status: 'failed', retcode: 200, data: null });
    const second = await boot();
    await say('说了一句', { sameSecond: true });
    onHistory = undefined;
    await relogin();
    const room = await roomId();
    expect(await heard(room)).toEqual(['早', '漏掉的', '说了一句']);
    await rollback(room, '说了一句');
    await second.stop();
    await boot();
    expect(await heard(room)).toEqual(['早', '漏掉的']);
  });

  it('缺口里先说了一句、之后又漏收一条，补进来的那条回滚掉：再重启也不补', async () => {
    const first = await boot();
    await say('早');
    await first.stop();
    onHistory = () => ({ status: 'failed', retcode: 200, data: null });
    const second = await boot();
    await say('说了一句');
    online(false);
    await settle();
    post('漏掉的');
    onHistory = undefined;
    online(true);
    await settle();
    const room = await roomId();
    expect(await heard(room)).toEqual(['早', '说了一句', '漏掉的']);
    await rollback(room, '漏掉的');
    await second.stop();
    await boot();
    expect(await heard(room)).toEqual(['早', '说了一句']);
  });

  it.each([
    ['随即', false],
    ['写下过一次之后', true],
  ])('补完%s又收到一句（与补进来的同一秒），回滚掉：再重启也不补', async (_when, written) => {
    const first = await boot();
    await say('早');
    await first.stop();
    const missed = post('漏掉的');
    clock(true);
    const second = await boot();
    if (written) await flush();
    push({ ...post('又说了一句'), time: missed.time });
    platformHistory.at(-1)!.time = missed.time;
    await settle();
    if (written) await flush();
    const room = await roomId();
    expect(await heard(room)).toEqual(['早', '漏掉的', '又说了一句']);
    await rollback(room, '又说了一句');
    await second.stop();
    await boot();
    expect(await heard(room)).toEqual(['早', '漏掉的']);
  });
});

/** 一条引用着别的消息的，查那条的请求没回之前交不出去；停用时按中止算、接着交出 */
function stuck(text: string): Frame {
  unanswered.add('get_msg');
  const frame = post(text);
  (frame.message as unknown[]).unshift({ type: 'reply', data: { id: '1' } });
  push(frame);
  return frame;
}

it('停用时才交出的一条指令，前面还有没执行完的：重载之后不补', async () => {
  const t = await boot({ hold: '/慢指令' });
  await say('早');
  await say('/慢指令');
  stuck('/help');
  await settle();
  await reload(t);
  t.release();
  await settle();
  expect(await heard(await roomId())).toEqual(['早']);
});

/** 一条带图的：图由 boot 的 download 答 */
function picture(text: string): Frame {
  const frame = post(text);
  (frame.message as unknown[]).push({ type: 'image', data: { url: 'https://example.invalid/a.png' } });
  return frame;
}
/** 下图时等着，go 放开 */
function download() {
  const go = deferred<void>();
  const download = async () => {
    await go.promise;
    return new Response('<图>', { headers: { 'content-type': 'image/png' } });
  };
  return { download, go: go.resolve };
}
/** 账号离线，漏收 text，再上线 */
async function miss(text: string) {
  online(false);
  await settle();
  post(text);
  online(true);
  await settle();
}

describe('新群里的头一条，收到时还没补过一遍：点从它算起，之后漏收的照补', () => {
  /** 重载适配器，刚连上、还没列出待补的会话，新群里就来了一条 */
  async function onConnect(text: string, options?: Parameters<typeof boot>[0]) {
    const t = await boot(options);
    await t.app.plugins.unload(onebotPlugin.name);
    await t.install();
    wire.emit('open');
    push(post(text));
    await settle();
    return t;
  }

  it.each([
    ['一条指令', '/help', []],
    ['一句话', '头一句', ['头一句']],
  ])('%s，随后掉线；随后重启', async (_what, text, left) => {
    const t = await onConnect(text);
    await miss('漏掉的');
    expect(await heard(await roomId())).toEqual([...left, '漏掉的']);
    await t.stop();
    post('离线时说的');
    await boot();
    expect(await heard(await roomId())).toEqual([...left, '漏掉的', '离线时说的']);
  });

  it('房间的记录落盘慢一点，列待补的会话时还没有它', async () => {
    let slow = false;
    await onConnect('头一句', {
      memory: inner => ({
        commitMetadata: async (ops: Parameters<MemoryService['commitMetadata']>[0]) => {
          if (ops.some(op => op.namespace === 'sessions')) {
            slow = true;
            for (let i = 0; i < 40; i++) await drain();
          }
          await inner.commitMetadata(ops);
        },
      }),
    });
    expect(slow).toBe(true);
    await miss('漏掉的');
    expect(await heard(await roomId())).toEqual(['头一句', '漏掉的']);
  });

  it('消息存档停着时的一条指令', async () => {
    const t = await boot();
    await t.app.plugins.disable(messageArchivePlugin.name);
    await say('/help');
    await t.app.plugins.enable(messageArchivePlugin.name);
    await settle();
    expect(await heard(await roomId())).toEqual([]);
    await miss('漏掉的');
    expect(await heard(await roomId())).toEqual(['漏掉的']);
    expect(t.lines.filter(line => line.includes('补存档'))).toEqual([]);
  });

  it('带图、还在下图时掉线漏收一条，连上之后又收到一句', async () => {
    const { download: fetch, go } = download();
    await boot({ download: fetch });
    push(picture('带图的'));
    await miss('漏掉的');
    await say('又一句');
    go();
    await settle();
    const texts = await heard(await roomId());
    expect(texts.map(text => text.replace(/\[图片.*$/s, '')).sort()).toEqual(['又一句', '带图的', '漏掉的'].sort());
  });

  it('与列出要补的会话在同一毫秒建的群：没补成时点不越过缺口', async () => {
    clock(true);
    await onConnect('头一句');
    onHistory = () => ({ status: 'failed', retcode: 200, data: null });
    online(false);
    await settle();
    post('漏掉的', { sameSecond: true });
    online(true);
    await settle();
    await say('又一句');
    await flush();
    onHistory = undefined;
    await relogin();
    expect(await heard(await roomId())).toEqual(['头一句', '漏掉的', '又一句']);
  });
});

describe('有了着落的，之后回滚掉也不当成漏收', () => {
  it('没补完时收到的一句，随后重启', async () => {
    const first = await boot();
    await say('早');
    await first.stop();
    unanswered.add('get_group_msg_history');
    const second = await boot();
    await say('说了一句');
    const room = await roomId();
    await rollback(room, '说了一句');
    await second.stop();
    unanswered.clear();
    await boot();
    expect(await heard(room)).toEqual(['早']);
  });

  it.each([
    ['下一次连上', false],
    ['重启', true],
  ])('代理不在，由触发策略归档的一句：%s', async (_when, restart) => {
    const first = await boot({ agent: false, policy: true });
    await say('早');
    await say('说了一句');
    const room = await roomId();
    expect(await heard(room)).toEqual(['早', '说了一句']);
    await rollback(room, '说了一句');
    if (restart) {
      await first.stop();
      await boot();
    } else await relogin();
    expect(await heard(room)).toEqual(['早']);
  });

  it('一到就记没写成、开轮时才记下的一句：重启之后也不补回来', async () => {
    let broken = true;
    const first = await boot({
      memory: inner => ({
        saveMessage: async (sessionId: string, message: Message) => {
          if (broken && message.content?.includes('说了一句')) {
            broken = false;
            throw new Error('盘满了');
          }
          return inner.saveMessage(sessionId, message);
        },
      }),
    });
    await say('早');
    await say('说了一句');
    const room = await roomId();
    expect(await heard(room)).toEqual(['早', '说了一句']);
    await rollback(room, '说了一句');
    await first.stop();
    await boot();
    expect(await heard(room)).toEqual(['早']);
  });
});

it('一到就记没写成、排在一轮后面的一句，这时重新连上：开轮时才记下，只有一份', async () => {
  const turn = deferred<void>();
  let broken = true;
  const t = await boot({
    memory: inner => ({
      saveMessage: async (sessionId: string, message: Message) => {
        if (broken && message.content?.includes('排着的')) {
          broken = false;
          throw new Error('盘满了');
        }
        return inner.saveMessage(sessionId, message);
      },
    }),
  });
  t.host.hooks.use.middleware('agent:turn:before', async (_data, next) => {
    await turn.promise;
    await next();
  });
  await say('在跑的');
  await say('排着的');
  await relogin();
  turn.resolve();
  await settle();
  expect(await heard(await roomId())).toEqual(['在跑的', '排着的']);
});

it('上一遍补存档还没落定、又重新上线时停机：不留没人接的报错', async () => {
  const t = await boot();
  await say('早');
  unanswered.add('get_group_msg_history');
  await relogin();
  await relogin();
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  try {
    await t.stop();
    await settle();
    expect(unhandled).not.toHaveBeenCalled();
    expect(t.lines).toEqual([]);
  } finally {
    process.off('unhandledRejection', unhandled);
  }
});

describe('取历史失败、之后重新上线才补成', () => {
  it('补存档期间敲的指令：补完之后算收到，再重启不补', async () => {
    const first = await boot();
    await say('早');
    await first.stop();
    post('漏掉的');
    const missed = [...platformHistory];
    onHistory = () => ({ status: 'failed', retcode: 200, data: null });
    const second = await boot();
    await say('/help');
    onHistory = () => ok({ messages: missed });
    await relogin();
    const room = await roomId();
    expect(await heard(room)).toEqual(['早', '漏掉的']);
    await second.stop();
    onHistory = undefined;
    post('离线时说的');
    await boot();
    expect(await heard(room)).toEqual(['早', '漏掉的', '离线时说的']);
  });

  it('连上之后敲的指令与漏收的那条在同一秒：补完之后再重启，指令不补', async () => {
    const first = await boot();
    await say('早');
    await first.stop();
    post('漏掉的');
    onHistory = () => ({ status: 'failed', retcode: 200, data: null });
    const second = await boot();
    await say('/help', { sameSecond: true });
    onHistory = undefined;
    await relogin();
    await second.stop();
    await boot();
    expect(await heard(await roomId())).toEqual(['早', '漏掉的']);
  });
});

describe('落盘', () => {
  /** 收到到第 id 号消息 */
  const markAt = (id: number) => ({
    at: Number(platformHistory.find(m => m.message_id === id)!.time) * 1000,
    ids: [String(id)],
  });
  const saves = () => {
    const commits: string[][] = [];
    return {
      commits,
      wrap: (inner: MemoryService) => ({
        commitMetadata: async (ops: Parameters<MemoryService['commitMetadata']>[0]) => {
          const keys = ops.filter(op => op.namespace === NS).map(op => op.key);
          if (keys.length || !ops.length) commits.push(keys);
          await inner.commitMetadata(ops);
        },
      }),
    };
  };

  it('几个群接连说话只写一次，没有新消息不写', async () => {
    const { commits, wrap } = saves();
    await boot({ memory: wrap });
    clock(true);
    for (let i = 0; i < 20; i++) await say(`话${i}`, { group: GROUP + (i % 2) });
    expect(commits).toEqual([]);
    await flush();
    expect(commits.map(keys => keys.length)).toEqual([2]);
    expect(await store.getMetadata(NS, await roomId())).toEqual(markAt(1019));
    expect(await store.getMetadata(NS, await roomId(String(GROUP + 1)))).toEqual(markAt(1020));
    // 之后只有一个群说话：只写它的
    await say('又一句');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(commits.slice(1)).toEqual([[await roomId()]]);
  });

  it('重启之后没有新消息：不写', async () => {
    const first = await boot();
    await say('早');
    await first.stop();
    const { commits, wrap } = saves();
    const second = await boot({ memory: wrap });
    await second.stop();
    expect(commits).toEqual([]);
  });

  it('两个账号各一条连接，先连上的那条不管另一个账号的新群：没补成时点不越过缺口', async () => {
    const t = await boot();
    await t.app.plugins.unload(onebotPlugin.name);
    const connection = (selfId: string) => ({ url: 'ws://example.invalid', protocol: 'v11', selfId });
    await t.app.plugins.register(onebotPlugin, { connections: [connection('10001'), connection('10000')] });
    clock(true);
    account = 10001;
    wires.at(-2)!.emit('open');
    await settle();
    account = 10000;
    onHistory = () => ({ status: 'failed', retcode: 200, data: null });
    wire.emit('open');
    await say('头一句');
    await miss('漏掉的');
    await say('又一句');
    await flush();
    onHistory = undefined;
    await relogin();
    expect(await heard(await roomId())).toEqual(['头一句', '漏掉的', '又一句']);
  });

  it('写下之后异常退出：指令不补', async () => {
    await boot();
    clock(true);
    await say('早');
    await say('/help');
    await flush();
    clock();
    post('离线时说的');
    // 前一次运行没有停：等于直接没了
    await boot();
    expect(await heard(await roomId())).toEqual(['早', '离线时说的']);
  });

  it('频道不补存档，不为它写', async () => {
    const { commits, wrap } = saves();
    const first = await boot({ memory: wrap });
    push({ ...post('频道里的'), message_type: 'guild', sub_type: 'channel', guild_id: 40001, channel_id: 50001 });
    await settle();
    expect(first.inbound.map(m => m.sessionType)).toEqual(['channel']);
    await first.stop();
    expect(commits).toEqual([]);
  });

  it('补完存档之后没有人再说话，也写下补进来的那条', async () => {
    const first = await boot();
    await say('早');
    await first.stop();
    post('漏掉的');
    clock(true);
    await boot();
    await flush();
    expect(await store.getMetadata(NS, await roomId())).toEqual(markAt(1002));
  });
});

it('还在等历史时账号离线又上线，等着的那一次才回失败：重新起的一遍照补', async () => {
  await boot();
  await say('早');
  unanswered.add('get_group_msg_history');
  await relogin();
  unanswered.clear();
  post('漏掉的');
  await relogin();
  push({ ...NOT_LOGGED_IN, echo: pending.get('get_group_msg_history') });
  await settle();
  expect(await heard(await roomId())).toEqual(['早', '漏掉的']);
});

it.each([
  '离线又上线',
  '换走又换回来',
  '断开又连上',
])('问在不在线的那一次还没回，账号%s，之后才回不在线：重新起的一遍照补，在线的心跳不引起重取', async what => {
  await boot();
  await say('早');
  clock(true);
  post('漏掉的');
  onHistory = () => NOT_LOGGED_IN;
  unanswered.add('get_status');
  await relogin();
  const [echo, old] = [pending.get('get_status'), wire];
  expect(echo).toBeDefined();
  unanswered.clear();
  onHistory = undefined;
  if (what === '离线又上线') await relogin();
  else if (what === '换走又换回来')
    for (const self_id of [10001, 10000]) {
      account = self_id;
      push({ post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'connect', self_id });
      await settle();
    }
  else {
    wire.emit('close');
    await vi.advanceTimersByTimeAsync(5_000);
    wire.emit('open');
  }
  old.emit('message', JSON.stringify({ ...statusOf(false), echo }));
  await settle();
  expect(await heard(await roomId())).toEqual(['早', '漏掉的']);
  online(true);
  await settle();
  const once = asked.length;
  online(true);
  await settle();
  expect(asked).toHaveLength(once);
});

it('问着账号在不在线：等它回了才取下一个房间；这时停用，不等它回', async () => {
  const first = await boot();
  for (const group of [GROUP, GROUP + 1]) await say('早', { group });
  await first.stop();
  onHistory = () => NOT_LOGGED_IN;
  unanswered.add('get_status');
  asked = [];
  const t = await boot();
  expect(asked).toHaveLength(1);
  await within(t.stop(), 5_000);
});

it('账号不在线、暂停着：没说清的、说在线又说不正常的心跳都不接着补；补完之后没说清的心跳不算离线', async () => {
  await boot();
  await say('早');
  onHistory = () => NOT_LOGGED_IN;
  onStatus = () => statusOf(false);
  await relogin();
  online(false);
  onHistory = onStatus = undefined;
  asked = [];
  const beat = (status?: Frame) =>
    push({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: account, status });
  for (const status of [undefined, { good: true }, { online: null, good: true }, { online: true, good: false }]) {
    beat(status);
    await settle();
  }
  expect(asked).toEqual([]);
  online(true);
  await settle();
  const once = asked.length;
  expect(once).toBeGreaterThan(0);
  beat();
  online(true);
  await settle();
  expect(asked).toHaveLength(once);
});

it.each([
  ['还没有会话', { message: 'QQ 会话不在' }],
  ['等结果时断了线', { message: "Cannot read properties of undefined (reading 'code')" }],
  ['返回码是别的', { retcode: 200, message: undefined }],
])('连上时取历史失败（%s）、实现端说账号不在线：不逐房间取，之后收到的头一次心跳就是在线的，接着补', async (_what, reply) => {
  const first = await boot();
  for (const group of [GROUP, GROUP + 1]) await say('早', { group });
  await first.stop();
  post('漏掉的');
  onHistory = () => ({ ...NOT_LOGGED_IN, ...reply });
  onStatus = () => statusOf(false);
  asked = [];
  await boot();
  expect(asked).toHaveLength(1);
  onHistory = onStatus = undefined;
  online(true);
  await settle();
  expect(await heard(await roomId())).toEqual(['早', '漏掉的']);
});

it('取历史没等到回执、实现端说账号不在线：同样暂停，上线之后接着补', async () => {
  const first = await boot();
  await say('早');
  await first.stop();
  post('漏掉的');
  clock(true);
  unanswered.add('get_group_msg_history');
  onStatus = () => statusOf(false);
  await boot();
  online(true);
  await settle();
  await vi.advanceTimersByTimeAsync(30_000);
  await settle();
  unanswered.clear();
  onStatus = undefined;
  expect(await heard(await roomId())).toEqual(['早']);
  online(true);
  await settle();
  expect(await heard(await roomId())).toEqual(['早', '漏掉的']);
});

describe('连上时账号没登录、取不到账号信息', () => {
  /** 说过「早」，重启时账号没登录，随后报了连接事件；掉着时漏收一句 */
  async function loggedOutOnConnect() {
    const first = await boot();
    await say('早');
    await first.stop();
    loggedOut = true;
    asked = [];
    await boot();
    push({ post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'connect', self_id: account });
    await settle();
    expect(asked).toEqual([]);
    post('掉着时漏掉的');
    loggedOut = false;
  }

  it('连接事件不算登录了，不去取历史；在线的心跳到了才取，漏收的照补', async () => {
    await loggedOutOnConnect();
    online(true);
    await settle();
    expect(await heard(await roomId())).toEqual(['早', '掉着时漏掉的']);
  });

  it('收到这个账号的话：登录了，漏收的补在它前面', async () => {
    await loggedOutOnConnect();
    await say('上线后说的');
    expect(await heard(await roomId())).toEqual(['早', '掉着时漏掉的', '上线后说的']);
  });

  it('取账号信息的还没回时换了号，之后才回：新号照补', async () => {
    const first = await boot();
    account = 10001;
    await say('早');
    const room = await roomId(String(GROUP), '10001');
    await first.stop();
    account = 10000;
    loggedOut = true;
    unanswered.add('get_login_info');
    await boot();
    unanswered.clear();
    loggedOut = false;
    account = 10001;
    post('漏掉的');
    const status = { online: true, good: true };
    push({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: account, status });
    push({ ...NOT_LOGGED_IN, echo: pending.get('get_login_info') });
    await settle();
    expect(await heard(room)).toEqual(['早', '漏掉的']);
  });

  it('还在取着时来过在线的心跳：之后的在线心跳照样起一遍', async () => {
    const first = await boot();
    await say('早');
    await first.stop();
    loggedOut = true;
    asked = [];
    unanswered.add('get_guild_service_profile');
    clock(true);
    await boot();
    online(true);
    await settle();
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    post('掉着时漏掉的');
    loggedOut = false;
    online(true);
    await settle();
    expect(await heard(await roomId())).toEqual(['早', '掉着时漏掉的']);
  });
});

describe('连上之后账号信息还没取回来时，账号报了离线', () => {
  /** 两个群都说过「早」，断开再连上，连上那一刻就来了离线的心跳 */
  async function offlineOnConnect() {
    const t = await boot();
    for (const group of [GROUP, GROUP + 1]) await say('早', { group });
    clock(true);
    await flush();
    wire.emit('close');
    await vi.advanceTimersByTimeAsync(5_000);
    asked = [];
    wire.emit('open');
    online(false);
    await settle();
    return t;
  }

  it('离线着不去取历史，上线之后才取', async () => {
    await offlineOnConnect();
    expect(asked).toEqual([]);
    online(true);
    await settle();
    expect(new Set(asked)).toEqual(new Set([GROUP, GROUP + 1]));
  });

  it('离线时漏收的一句，上线之后照补', async () => {
    await offlineOnConnect();
    post('离线时漏掉的');
    online(true);
    await say('上线后说的');
    expect(await heard(await roomId())).toEqual(['早', '离线时漏掉的', '上线后说的']);
  });

  it('别的账号报的离线不算', async () => {
    await boot();
    await say('早');
    asked = [];
    push({
      post_type: 'meta_event',
      meta_event_type: 'heartbeat',
      self_id: 10002,
      status: { online: false, good: false },
    });
    await say('午');
    expect(asked).toEqual([]);
  });

  it('配置里没写账号、还没取到账号：离线着同样不去取，上线之后照补', async () => {
    const first = await boot();
    await say('早');
    await first.stop();
    selfId = undefined;
    unanswered.add('get_guild_service_profile');
    asked = [];
    clock(true);
    await boot();
    online(false);
    await settle();
    // 频道成员 id 到了时限，之后取到账号
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    expect(asked).toEqual([]);
    post('离线时漏掉的');
    online(true);
    await settle();
    expect(await heard(await roomId())).toEqual(['早', '离线时漏掉的']);
  });

  it('还在取账号信息时就上线了：取完之后不再取一遍历史', async () => {
    unanswered.add('get_guild_service_profile');
    await offlineOnConnect();
    online(true);
    await settle();
    const once = asked.length;
    expect(once).toBeGreaterThan(0);
    // 没回的那一次到了时限
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    expect(asked).toHaveLength(once);
  });
});

describe('漏收的超过 100 条，写了通知、后面写不进', () => {
  const TRUNCATED = '[notice/backfill/truncated] 这里漏收的消息超过 100 条，更早的没有补上';
  let failing: string | undefined;
  /** 正文里有 failing 的那条写不进历史 */
  const bootFailing = () =>
    boot({
      memory: inner => ({
        saveMessage: async (...args: Parameters<MemoryService['saveMessage']>) => {
          if (failing && args[1].content?.includes(failing)) throw new Error('盘满了');
          return inner.saveMessage(...args);
        },
      }),
    });
  /** 历史里别人说的各条与通知，按先后 */
  async function told(room: string): Promise<string[]> {
    const rows = await store.getFullHistory(room, Infinity);
    return rows.flatMap(m =>
      m.role === 'notice'
        ? [m.content!]
        : m.role === 'user'
          ? [String(m.metadata?.[WellKnownMetadataKeys.SpokenContent] ?? m.content)]
          : [],
    );
  }
  const missed = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `漏掉的${i + from}。`);
  /** 离线着漏收第 from 到第 to 条 */
  async function miss(from: number, to: number, sameSecond?: number) {
    online(false);
    await settle();
    for (let i = from; i <= to; i++) post(`漏掉的${i}。`, { sameSecond: i === sameSecond });
  }

  it('没补完时又漏收一批、又超过 100 条：隔着收到的一句，两处没补上的各有一条', async () => {
    failing = '漏掉的3。';
    await bootFailing();
    await say('早');
    await miss(1, 102);
    online(true);
    await settle();
    await say('又说了');
    await miss(103, 204);
    failing = undefined;
    await relogin();
    expect(await told(await roomId())).toEqual(['早', TRUNCATED, '又说了', TRUNCATED, ...missed(105, 204)]);
  });

  it('补完之后又漏收一批、又超过 100 条：另给一条', async () => {
    failing = undefined;
    await bootFailing();
    await say('早');
    for (const from of [1, 103]) {
      await miss(from, from + 101);
      online(true);
      await settle();
    }
    expect(await told(await roomId())).toEqual(['早', TRUNCATED, ...missed(3, 102), TRUNCATED, ...missed(105, 204)]);
  });
});

describe('清空历史不去掉它，删会话才去掉', () => {
  const marks = () => store.listMetadataKeys(NS);

  it.each(['/clear', '/clear all'])('%s 之后照记着；重启之后清掉的话与指令都不补回来', async command => {
    const first = await boot();
    clock(true);
    await say('早');
    await say('/help');
    await flush();
    expect(await marks()).toHaveLength(1);
    await say('刚说的');
    await say(command, { user: OWNER });
    await say('y', { user: OWNER });
    expect(await heard(await roomId())).toEqual([]);
    await flush();
    const confirmed = Number(platformHistory.at(-1)!.time) * 1000;
    expect(await store.getMetadata(NS, await roomId())).toMatchObject({ at: confirmed });
    clock();
    await first.stop();
    await boot();
    expect(await heard(await roomId())).toEqual([]);
  });

  it.each([1, 3])('本机的钟比平台慢 %i 秒：清空的那条指令与确认都不补回来', async seconds => {
    const first = await boot();
    await say('早');
    for (const text of ['/clear', 'y']) {
      const frame = post(text, { user: OWNER });
      frame.time = Number(frame.time) + seconds;
      push(frame);
      await settle();
    }
    const room = await roomId();
    expect(await heard(room)).toEqual([]);
    await first.stop();
    vi.setSystemTime(Date.now() + 60_000);
    await boot();
    expect(await heard(room)).toEqual([]);
  });

  it('清过历史的群里，最后收到的那条在平台上撤回了：再早的指令也不补', async () => {
    const first = await boot();
    await say('早');
    await clearFromWebui(first, await roomId());
    await say('/status');
    await say('/help');
    await first.stop();
    platformHistory = platformHistory.filter(m => m.message_id !== nextId);
    post('离线时说的');
    await boot();
    expect(await heard(await roomId())).toEqual(['离线时说的']);
  });

  it('刚收到、还没写下就删会话：之后不写回来', async () => {
    const t = await boot();
    clock(true);
    await say('早');
    await t.host.sessionManager.use.deleteSession(await roomId());
    await flush();
    await say('别的群里说的', { group: GROUP + 1 });
    await flush();
    expect(await marks()).toEqual([await roomId(String(GROUP + 1))]);
  });

  it('要跑很久的指令：跑完就写下，之后没人说话、进程异常退出，也不当成漏收补进来', async () => {
    const first = await boot({ hold: '/慢指令' });
    clock(true);
    await say('早');
    await say('/慢指令');
    await flush();
    first.release();
    await settle();
    await flush();
    clock();
    // 没有停用，直接起下一次
    await boot();
    expect(await heard(await roomId())).toEqual(['早']);
  });

  it('跑着指令时停下：停下之后不再写', async () => {
    const writes: number[] = [];
    const first = await boot({
      hold: '/慢指令',
      memory: inner => ({
        commitMetadata: async (ops: Parameters<MemoryService['commitMetadata']>[0]) => {
          if (ops.some(op => op.namespace === NS)) writes.push(ops.length);
          await inner.commitMetadata(ops);
        },
      }),
    });
    clock(true);
    await say('/慢指令');
    await flush();
    await first.app.plugins.disable(onebotPlugin.name);
    writes.length = 0;
    first.release();
    await flush();
    await flush();
    expect(writes).toEqual([]);
  });

  it('删会话之后不留；同一个群再说话是新会话，删之前的话不补进去', async () => {
    const first = await boot();
    clock(true);
    await say('早');
    await say('/help');
    await flush();
    const old = await roomId();
    expect(await marks()).toEqual([old]);
    clock();
    await first.host.sessionManager.use.deleteSession(old);
    await settle();
    expect(await marks()).toEqual([]);
    await say('又来了');
    await first.stop();
    const room = await roomId();
    expect(room).not.toBe(old);
    expect(await marks()).toEqual([room]);
    await boot();
    expect(await heard(room)).toEqual(['又来了']);
  });
});

/** owner 在 WebUI 里打开这个房间敲 command，确认 */
async function clearFromWebui({ host }: Awaited<ReturnType<typeof boot>>, sessionId: string, command = '/clear') {
  for (const content of [command, 'y']) {
    void host.gateway.use.ingressMessage({ platform: 'webui', userId: 'console', sessionId, content });
    await settle();
  }
  expect(await heard(sessionId)).toEqual([]);
}

describe('适配器停用着时清空历史', () => {
  it.each(['/clear', '/clear all'])('在 WebUI 敲 %s，再启用：清掉之前漏收的不写回来，之后漏收的照补', async command => {
    const t = await boot();
    await say('早');
    const room = await roomId();
    await t.app.plugins.disable(onebotPlugin.name);
    post('清空之前漏收的');
    await clearFromWebui(t, room, command);
    post('清空之后漏收的');
    await t.app.plugins.enable(onebotPlugin.name);
    await t.connect();
    expect(await heard(room)).toEqual(['清空之后漏收的']);
  });

  it('清过之后重启宿主再启用：同样', async () => {
    const first = await boot();
    await say('早');
    const room = await roomId();
    await first.app.plugins.disable(onebotPlugin.name);
    post('清空之前漏收的');
    await clearFromWebui(first, room);
    await first.stop();
    post('清空之后漏收的');
    await boot();
    expect(await heard(room)).toEqual(['清空之后漏收的']);
  });
});

describe('清空之后只收到一条就又掉线', () => {
  /** 头一个群的历史取不回来，另一个群一直轮不到；断开重连之后都补 */
  async function reconnect(t: Awaited<ReturnType<typeof boot>>) {
    unanswered.clear();
    clock(true);
    wire.emit('close');
    post('清空之后漏收的', { group: GROUP + 1 });
    await flush();
    await t.connect();
  }

  it.each(['连上之前就清完了', '连上之后、还没轮到它时清'])('%s：再连上时，清空之后漏收的照补', async when => {
    const first = await boot();
    for (const group of [GROUP, GROUP + 1]) await say('早', { group });
    const waiting = await roomId(String(GROUP + 1));
    const before = when === '连上之前就清完了';
    if (before) await clearFromWebui(first, waiting);
    // 待补的按最近有动静的先后排：头一个群排在前面
    await say('又一句');
    await first.stop();
    post('漏收的');
    if (!before) post('清空之前漏收的', { group: GROUP + 1 });
    unanswered.add('get_group_msg_history');
    const t = await boot();
    if (!before) await clearFromWebui(t, waiting);
    await say('清空之后说的', { group: GROUP + 1 });
    expect(await heard(waiting)).toEqual(['清空之后说的']);
    await reconnect(t);
    expect(await heard(await roomId())).toEqual(['早', '又一句', '漏收的']);
    expect(await heard(waiting)).toEqual(['清空之后说的', '清空之后漏收的']);
  });
});

describe('补存档进行中清空历史', () => {
  /**
   * 群里说过「早」，离线时漏了一条「漏掉的」；再起来补存档时停在 step 那一步，等 go 放开。
   * read 是取回了平台的历史、正在认历史里已有哪些；write 是正要把漏收的写进历史
   */
  async function backfilling(step: 'read' | 'write') {
    const first = await boot();
    await say('早');
    await first.stop();
    post('漏掉的');
    const reached = deferred<void>();
    const go = deferred<void>();
    let armed = true;
    const pause = async () => {
      if (!armed) return;
      armed = false;
      reached.resolve();
      await go.promise;
    };
    const second = await boot({
      memory: inner => ({
        getFullHistory: async (...args: Parameters<MemoryService['getFullHistory']>) => {
          const rows = await inner.getFullHistory(...args);
          if (step === 'read') await pause();
          return rows;
        },
        saveMessage: async (sessionId: string, message: Message) => {
          if (step === 'write' && String(message.content).includes('漏掉的')) await pause();
          return inner.saveMessage(sessionId, message);
        },
      }),
    });
    await reached.promise;
    const room = await roomId();
    /** 像 /clear 那样跑一遍清理链；cleared 为假时消息历史没清成 */
    const clear = (data: { scope: 'session' | 'all'; sessionId?: string; types?: string[] }, cleared = true) => {
      const results: HookContextMap['memory:clear']['results'] = [];
      return second.host.hooks.use.run('memory:clear', { ...data, results }, async () => {
        if (cleared) await store.clearSession(room);
        results.push({ source: 'memory', type: 'context', success: cleared, message: '' });
      });
    };
    return { ...second, room, clear, go: () => go.resolve() };
  }

  it('清掉之前漏收的不写回来：清这个会话、清全部', async () => {
    for (const scope of ['session', 'all'] as const) {
      const t = await backfilling('read');
      const cleared = t.clear({ scope, ...(scope === 'session' && { sessionId: t.room }) });
      await settle();
      t.go();
      await cleared;
      await settle();
      expect(await heard(t.room)).toEqual([]);
      await say('清完说的');
      await t.stop();
      expect(await heard(t.room)).toEqual(['清完说的']);
      // 之后照常补
      post('又漏掉的');
      const next = await boot();
      expect(await heard(t.room)).toEqual(['清完说的', '又漏掉的']);
      await next.stop();
      await store.clearAll();
      await store.deleteMetadata(NS, t.room);
      platformHistory = [];
    }
  });

  it('清的是别的会话（如到期的子会话）：照补，不重来一遍，附件不必再下', async () => {
    const t = await backfilling('write');
    const page = vi.fn(() => ok({ messages: platformHistory }));
    onHistory = page;
    const clearing = t.clear({ scope: 'session', sessionId: 'webui:other' }, false);
    await settle();
    t.go();
    await clearing;
    await settle();
    expect(await heard(t.room)).toEqual(['早', '漏掉的']);
    expect(page).not.toHaveBeenCalled();
  });

  it.each([
    ['不清消息历史', ['summary']],
    ['消息历史没清成', undefined],
  ])('%s：照补', async (_what, types) => {
    const t = await backfilling('read');
    const clearing = t.clear({ scope: 'all', types }, false);
    await settle();
    t.go();
    await clearing;
    await settle();
    expect(await heard(t.room)).toEqual(['早', '漏掉的']);
  });
});

describe('清空历史还没做完时，补存档才轮到这个房间', () => {
  type Boot = Awaited<ReturnType<typeof boot>>;
  /**
   * 清一次，历史清掉（wiped 为假时没清）之后停在链上；交回的函数放开它（没清时链抛错），落定才返回。viaAgent 为真时像 /clear
   * 那样经代理按住会话
   */
  async function clearing(
    t: Boot,
    data: { scope: 'session' | 'all'; sessionId?: string },
    { wiped = true, viaAgent = false }: { wiped?: boolean; viaAgent?: boolean } = {},
  ) {
    const reached = deferred<void>();
    const held = deferred<void>();
    const results: HookContextMap['memory:clear']['results'] = [];
    const run = () =>
      t.host.hooks.use.run('memory:clear', { ...data, results }, async () => {
        if (wiped) {
          await (data.sessionId ? store.clearSession(data.sessionId) : store.clearAll());
          results.push({ source: 'memory', type: 'context', success: true, message: '' });
        }
        reached.resolve();
        await held.promise;
        if (!wiped) throw new Error('清理链断了');
      });
    const chain = (
      viaAgent ? t.host.agent.use.clearing(data.sessionId ? [data.sessionId] : undefined, run) : run()
    ).then(
      () => '清完',
      () => '断了',
    );
    await reached.promise;
    return async () => {
      held.resolve();
      expect(await chain).toBe(wiped ? '清完' : '断了');
      await settle();
    };
  }
  /** 两个群都说过「早」、离线时各漏了一条；再起来补存档时停在头一个群上，另一个群还没轮到 */
  async function queued() {
    const first = await boot();
    for (const group of [GROUP, GROUP + 1]) await say('早', { group });
    await first.stop();
    for (const group of [GROUP, GROUP + 1]) post('漏掉的', { group });
    const reached = deferred<string>();
    const go = deferred<void>();
    let armed = true;
    const t = await boot({
      memory: inner => ({
        getFullHistory: async (...args: Parameters<MemoryService['getFullHistory']>) => {
          const rows = await inner.getFullHistory(...args);
          if (armed) {
            armed = false;
            reached.resolve(args[0]);
            await go.promise;
          }
          return rows;
        },
      }),
    });
    const busy = await reached.promise;
    const rooms = [await roomId(), await roomId(String(GROUP + 1))];
    return { t, busy, waiting: rooms.find(id => id !== busy)!, go: () => go.resolve() };
  }

  it('清别的会话：不等它清完', async () => {
    const { t, busy, waiting, go } = await queued();
    const finish = await clearing(t, { scope: 'session', sessionId: 'webui:other' });
    go();
    await settle();
    const before = [await heard(busy), await heard(waiting)];
    await finish();
    expect(before).toEqual([
      ['早', '漏掉的'],
      ['早', '漏掉的'],
    ]);
  });

  it('清理链断在半路、历史没清成：照补', async () => {
    const { t, busy, waiting, go } = await queued();
    const finish = await clearing(t, { scope: 'all' }, { wiped: false });
    go();
    await settle();
    await finish();
    expect([await heard(busy), await heard(waiting)]).toEqual([
      ['早', '漏掉的'],
      ['早', '漏掉的'],
    ]);
  });

  it('取好了、等清空做完才写，这时实现端才把其中一条推来，随后没清成：只有一份', async () => {
    const t = await boot();
    await say('早');
    const room = await roomId();
    online(false);
    await settle();
    post('漏掉的');
    const late = post('刚发的');
    lag = 20;
    online(true);
    for (let i = 0; i < 10; i++) await drain();
    const finish = await clearing(t, { scope: 'session', sessionId: room }, { wiped: false });
    await settle();
    push(late);
    await settle();
    await finish();
    await settle();
    expect(await heard(room)).toEqual(['早', '漏掉的', '刚发的']);
  });

  it('清的是与 QQ 无关的会话、一直没清完：重载适配器不等它', async () => {
    const t = await boot();
    await say('早');
    const finish = await clearing(t, { scope: 'session', sessionId: 'webui:other' });
    let reloaded = false;
    const again = (async () => {
      await t.app.plugins.unload(onebotPlugin.name);
      await t.install();
      reloaded = true;
    })();
    await settle();
    const inTime = reloaded;
    await finish();
    await again;
    expect(inTime).toBe(true);
  });

  it('重载适配器时又清空了一次：清掉之前漏收的不写回来', async () => {
    const t = await boot();
    await say('早');
    const room = await roomId();
    const finishFirst = await clearing(t, { scope: 'session', sessionId: 'webui:other' });
    const again = reload(t);
    await settle();
    post('漏掉的');
    const finish = await clearing(t, { scope: 'session', sessionId: room });
    await finish();
    await finishFirst();
    await again;
    expect(await heard(room)).toEqual([]);
  });

  /** 离线时漏了一张带图的，再起来补存档时停在下那张图上 */
  async function downloading() {
    const first = await boot();
    await say('早');
    await first.stop();
    (post('带图的').message as unknown[]).push({ type: 'image', data: { url: 'https://example.invalid/a.png' } });
    const started = deferred<void>();
    const go = deferred<void>();
    const download = vi.fn(async () => {
      started.resolve();
      await go.promise;
      return new Response('<图>', { headers: { 'content-type': 'image/png' } });
    });
    const t = await boot({ download });
    await started.promise;
    return { t, go };
  }

  it('补存档在下附件时清空：清空不等它，清掉之前漏收的不写回来', async () => {
    const { t, go } = await downloading();
    const room = await roomId();
    const finish = await clearing(t, { scope: 'session', sessionId: room });
    await finish();
    go.resolve();
    await settle();
    expect(await heard(room)).toEqual([]);
  });

  it('补存档在下附件时停用：停下之后不往历史里写', async () => {
    const { t, go } = await downloading();
    const disabled = t.app.plugins.disable(onebotPlugin.name);
    go.resolve();
    await disabled;
    expect(await heard(await roomId())).toEqual(['早']);
  });

  it.each([
    ['存取都是当场的', 0, ''],
    ['每次写入隔 30 拍', 30, ''],
    ['第二句隔 300 拍才写完', 300, '第二句'],
  ])('清空期间收到两条（代理按住），这时重载适配器：历史里各只有一份（%s）', async (_how, slow, only) => {
    const t = await boot({
      memory: inner => ({
        saveMessage: async (...args: Parameters<MemoryService['saveMessage']>) => {
          if (String(args[1].content).includes(only)) for (let i = 0; i < slow; i++) await drain();
          return inner.saveMessage(...args);
        },
      }),
    });
    await say('早');
    await settle();
    const room = await roomId();
    const finish = await clearing(t, { scope: 'session', sessionId: room }, { viaAgent: true });
    await say('第一句');
    await say('第二句');
    const again = reload(t);
    await settle();
    await finish();
    await again;
    for (let i = 0; i < 10; i++) await settle();
    expect(await heard(room)).toEqual(['第一句', '第二句']);
  });
});

describe('只敲过一条指令、还没写下就掉线又上线：漏收的照补', () => {
  it.each([
    ['连上之后没人说话', false],
    ['连上之后、补到它之前又收到一条', true],
  ])('%s', async (_what, spoken) => {
    await boot();
    await say('/help');
    online(false);
    await settle();
    post('漏掉的');
    online(true);
    if (spoken) push(post('刚说的'));
    await settle();
    expect(await heard(await roomId())).toEqual(['漏掉的', ...(spoken ? ['刚说的'] : [])]);
  });
});

/** 群里有还没落定的时，之后收到的不会当场记进历史；release 放开 */
interface Unsettled {
  t: Awaited<ReturnType<typeof boot>>;
  /** 这时历史里有的 */
  before: string[];
  release(): void;
}
const unsettled: Array<[string, () => Promise<Unsettled>]> = [
  [
    '清掉了历史、还在等子会话停下',
    async () => {
      const t = await boot();
      const go = deferred<void>();
      await say('早');
      await t.host.sessionManager.use.createChildSession(await roomId());
      const holding = { id: 'slow', label: '慢', count: () => 0, stop: () => go.promise };
      t.host.contributions.use.contribute('session:holdings', holding);
      await say('/clear', { user: OWNER });
      await say('y', { user: OWNER });
      return { t, before: [], release: go.resolve };
    },
  ],
  [
    '清空跑了一阵没清成',
    async () => {
      const go = deferred<void>();
      const clearSession = () => go.promise.then(() => Promise.reject(new Error('库连不上')));
      const t = await boot({ memory: () => ({ clearSession }) });
      await say('早');
      await say('/clear', { user: OWNER });
      await say('y', { user: OWNER });
      return { t, before: ['早'], release: go.resolve };
    },
  ],
  [
    '前面一条指令在跑',
    async () => {
      const t = await boot({ hold: '/慢指令' });
      await say('早');
      await say('/慢指令');
      return { t, before: ['早'], release: t.release };
    },
  ],
];

describe.each(unsettled)('群里还有没落定的（%s）', (_what, start) => {
  it('这时收到一条、重载适配器：历史里只有一份', async () => {
    const { t, before, release } = await start();
    expect(await heard(await roomId())).toEqual(before);
    await say('接着说的');
    const again = reload(t);
    await settle();
    release();
    await again;
    await settle();
    expect(await heard(await roomId())).toEqual([...before, '接着说的']);
  });

  it('这时敲过一条指令：重启之后不当成漏收补进来', async () => {
    const { t, before, release } = await start();
    await say('/help');
    release();
    await settle();
    await t.stop();
    await boot();
    expect(await heard(await roomId())).toEqual(before);
  });

  it('等着它的时候停用会话管理：等到之后不再去用它', async () => {
    const { t, release } = await start();
    await relogin();
    // 没有人接的拒绝：真的宿主遇到就退出
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => void unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    stops.push(() => process.off('unhandledRejection', onUnhandled));
    const closing = t.app.plugins.unload(sessionManagerPlugin.name);
    await settle();
    release();
    await closing;
    await settle();
    expect(unhandled).toEqual([]);
  });
});

it('等着指令时别处清了全部；清着时又说一句再掉线，清着时、清完后各漏收一条，指令跑完又连上：还没记进历史的两句照先后记下，清着时漏收的不回来', async () => {
  const t = await boot({ hold: '/慢指令' });
  await say('早');
  await say('/慢指令');
  await relogin();
  await say('先说的');
  const results: HookContextMap['memory:clear']['results'] = [];
  const held = deferred<void>();
  const cleared = t.host.hooks.use.run('memory:clear', { scope: 'all', results }, async () => {
    await store.clearAll();
    results.push({ source: 'memory', type: 'context', success: true, message: '' });
    await held.promise;
  });
  await settle();
  await say('清着时说的');
  online(false);
  await settle();
  post('清着时漏的');
  held.resolve();
  await cleared;
  post('清完漏的');
  t.release();
  await settle();
  online(true);
  await settle();
  expect(await heard(await roomId())).toEqual(['先说的', '清着时说的', '清完漏的']);
});

it('清空之后先漏收一条、取历史又失败，连上再收到一条：下次上线补在它前面', async () => {
  const t = await boot();
  await say('早');
  await clearFromWebui(t, await roomId());
  onHistory = () => ({ status: 'failed', retcode: 200, data: null });
  await relogin();
  online(false);
  await settle();
  post('漏掉的');
  online(true);
  await say('连上之后说的');
  onHistory = undefined;
  await relogin();
  expect(await heard(await roomId())).toEqual(['漏掉的', '连上之后说的']);
});

it('平台历史里她自己说的，发送者只写在 sender 里：不当成别人说的补进来', async () => {
  await boot();
  await say('早');
  const own = post('她说的', { user: account });
  own.user_id = undefined;
  await relogin();
  expect(await heard(await roomId())).toEqual(['早']);
});

it('缺口里说的一句在平台上撤回了：漏收的仍排在它前面', async () => {
  const first = await boot();
  await say('早');
  await first.stop();
  post('漏掉的');
  onHistory = () => ({ status: 'failed', retcode: 200, data: null });
  await boot();
  await say('撤回的');
  platformHistory.pop();
  onHistory = undefined;
  await relogin();
  expect(await heard(await roomId())).toEqual(['早', '漏掉的', '撤回的']);
});

it('清空的时刻正好在整秒：同一秒里漏收的算清掉了，下一秒的照补', async () => {
  const t = await boot();
  await say('早');
  const room = await roomId();
  vi.setSystemTime(Math.ceil(Date.now() / 1000) * 1000);
  await clearFromWebui(t, room);
  expect(t.host.sessionManager.use.getSession(room)?.historyClearedAt).toBe(Date.now());
  post('同一秒漏掉的', { sameSecond: true });
  post('下一秒漏掉的');
  await relogin();
  expect(await heard(room)).toEqual(['下一秒漏掉的']);
});

it('历史里最后一条的时间比此刻晚（本机的钟拨回过）：补进的时间不晚于此刻', async () => {
  const first = await boot();
  await say('早');
  await first.stop();
  const room = await roomId();
  const metadata = { [WellKnownMetadataKeys.MessageId]: '2' };
  await store.saveMessage(room, { role: 'user', content: '晚', timestamp: Date.now() + 60_000, metadata });
  post('离线时说的');
  await boot();
  const missed = (await store.getFullHistory(room, Infinity)).find(m => m.content?.includes('离线时说的'));
  expect(missed?.timestamp).toBeLessThanOrEqual(Date.now());
});

describe('平台的钟比本机快几秒', () => {
  /** 平台给这一条的发送时间晚于此刻 */
  const early = (frame: Frame) => {
    frame.time = Number(frame.time) + 3;
  };
  /** 离线时漏收了一条 */
  async function ahead() {
    const t = await boot();
    await say('早');
    online(false);
    await settle();
    early(post('漏掉的'));
    return t;
  }

  it('漏收的照补，记下的时刻不晚于此刻', async () => {
    await ahead();
    online(true);
    await settle();
    const room = await roomId();
    expect(await heard(room)).toEqual(['早', '漏掉的']);
    expect((await store.getHistory(room, 1))[0].timestamp).toBeLessThanOrEqual(Date.now());
  });

  it('补进来的一句清掉了，随后掉线又上线、没补完又收到一条：不写回来', async () => {
    const t = await ahead();
    online(true);
    await settle();
    const room = await roomId();
    expect(await heard(room)).toEqual(['早', '漏掉的']);
    await clearFromWebui(t, room);
    online(false);
    await settle();
    online(true);
    await say('清完说的');
    expect(await heard(room)).toEqual(['清完说的']);
  });

  it('漏收一条，之后收到一句、敲了一条指令，等补的时候已经过了那个发送时间：漏收的仍排在它们前面', async () => {
    await ahead();
    onHistory = () => ({ status: 'failed', retcode: 200, data: null });
    online(true);
    await say('连上之后说的');
    await say('/help');
    vi.setSystemTime(Date.now() + 4000);
    onHistory = undefined;
    await relogin();
    expect(await heard(await roomId())).toEqual(['早', '漏掉的', '连上之后说的']);
  });
});

describe('重载适配器与没重载一样', () => {
  it('重载时还在跑的指令：不当成漏收补进来', async () => {
    const t = await boot({ hold: '/慢指令' });
    await say('早');
    await say('/慢指令');
    await reload(t);
    t.release();
    await settle();
    expect(await heard(await roomId())).toEqual(['早']);
  });

  it('重载之前敲的指令，重载之后才跑完：再重启宿主，不当成漏收补进来', async () => {
    const first = await boot({ hold: '/慢指令' });
    await say('早');
    await say('/慢指令');
    await reload(first);
    first.release();
    await settle();
    await first.stop();
    await boot();
    expect(await heard(await roomId())).toEqual(['早']);
  });

  it('一条指令还在跑、后一条当场执行完了，这时重载适配器：重启之后两条都不当成漏收', async () => {
    const first = await boot({ hold: '/慢指令' });
    await say('早');
    await say('/慢指令');
    await say('/stop');
    await reload(first);
    first.release();
    await settle();
    await first.stop();
    post('离线时说的');
    await boot();
    expect(await heard(await roomId())).toEqual(['早', '离线时说的']);
  });

  it('敲了 /clear、还在等子会话停下时重载过，清完又敲了一条指令：重启之后都不当成漏收', async () => {
    const start = unsettled[0][1];
    const { t, release } = await start();
    await reload(t);
    release();
    await settle();
    await say('/status', { user: OWNER });
    await t.stop();
    await boot();
    expect(await heard(await roomId())).toEqual([]);
  });

  it('收到了、还在取资料时会话管理重载，交出去没人记：重载之后补进来', async () => {
    const t = await boot();
    unanswered.add('get_group_info');
    await say('刚好这时说的');
    unanswered.clear();
    const room = await roomId();
    await seed(room);
    await t.app.plugins.reload(sessionManagerPlugin.name);
    await settle();
    await t.connect();
    expect(await heard(room)).toEqual(['早', '刚好这时说的']);
  });

  it('各实例各记各的：刚敲过指令时另一个实例起来，之后重启宿主，指令不补', async () => {
    const t = await boot();
    await say('早');
    await say('/help');
    const connections = [{ url: 'ws://example.invalid', protocol: 'v11', selfId: '10001' }];
    await t.app.plugins.register(onebotPlugin, { connections }, `${onebotPlugin.name}#b`);
    await t.stop();
    await boot();
    expect(await heard(await roomId())).toEqual(['早']);
  });
});

describe('消息存档停过又回来', () => {
  type Booted = Awaited<ReturnType<typeof boot>>;
  const away = ({ app }: Booted) => app.plugins.unload(messageArchivePlugin.name);
  async function back({ app }: Booted) {
    await app.plugins.register(messageArchivePlugin, { debugLogs: false });
    await settle();
  }

  it('它停着时判到一半、它回来之后才记下的一句：只有一份', async () => {
    const t = await boot();
    const judged = deferred<void>();
    t.host.hooks.use.middleware(INBOUND_PHASE.FLOW, (_data, next) => judged.promise.then(next));
    await say('早');
    await away(t);
    await say('在吗');
    await back(t);
    judged.resolve();
    await settle();
    expect((await heard(await roomId())).filter(text => text === '在吗')).toHaveLength(1);
  });

  it('它在、代理不在：平台又推来同一条，不再交一次', async () => {
    const t = await boot({ agent: false });
    clock(true);
    const frame = post('在吗');
    for (let i = 0; i < 2; i++) {
      push(frame);
      await flush();
    }
    expect(t.inbound).toHaveLength(1);
  });

  it('到的时候它在、记下了，判定途中它停了：平台又推来同一条，不再交一次', async () => {
    const t = await boot();
    const judged = deferred<void>();
    t.host.hooks.use.middleware(INBOUND_PHASE.FLOW, (_data, next) => judged.promise.then(next));
    const frame = post('没叫她');
    push(frame);
    await settle();
    await away(t);
    judged.resolve();
    await settle();
    push(frame);
    await settle();
    expect(t.inbound).toHaveLength(1);
  });

  it('账号离线时它停过又回来：不去取，上线之后才补', async () => {
    const t = await boot();
    clock(true);
    await say('早');
    await flush();
    online(false);
    await settle();
    post('漏掉的');
    await t.app.plugins.unload(messageArchivePlugin.name);
    await t.app.plugins.register(messageArchivePlugin, { debugLogs: false });
    await settle();
    expect(asked).toEqual([]);
    online(true);
    await settle();
    expect(await heard(await roomId())).toEqual(['早', '漏掉的']);
  });

  it('账号还没确认时它停过又回来：确认之后才补', async () => {
    const first = await boot();
    await say('早');
    await first.stop();
    post('离线时说的');
    unanswered.add('get_login_info');
    clock(true);
    const t = await boot();
    await away(t);
    await back(t);
    expect(await heard(await roomId())).toEqual(['早']);
    online(true);
    // 没有回音的那次取账号信息到了时限
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    expect(await heard(await roomId())).toEqual(['早', '离线时说的']);
  });
});

it('私聊先以没有昵称的消息建档，之后问来了昵称：会话名与窗口名都补成它', async () => {
  const { host } = await boot();
  const sayNameless = async (text: string) => {
    push({ ...post(text, { isPrivate: true }), sender: { user_id: 30001, nickname: '' } });
    await settle();
  };
  await sayNameless('早');
  const id = await roomId('30001');
  const manager = host.sessionManager.use;
  const names = () => [manager.getSession(id)?.name, manager.getPlace(manager.placeOf(id).key)?.name];
  expect(names()[0]).toBeUndefined();
  strangerName = '乙';
  await sayNameless('在吗');
  expect(names()).toEqual(['乙', '乙']);
});
