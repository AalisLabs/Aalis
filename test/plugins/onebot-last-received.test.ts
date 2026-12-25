import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agent as agentService } from '../../packages/api-agent/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway, INBOUND_PHASE } from '../../packages/api-gateway/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { hostRestart } from '../../packages/api-host-restart/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { type MessageArchiveService, messageArchive } from '../../packages/api-message-archive/src/index.js';
import { network } from '../../packages/api-network/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { type SessionManagerService, sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, definePlugin, provide, services } from '../../packages/core/src/index.js';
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
import { roomAddress } from '../fixtures/rooms.js';
import { StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { wrapMemory } from '../fixtures/wrap-memory.js';
import { deferred } from '../helpers/deferred.js';
import { within } from '../helpers/settling.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 重启（或适配器重载）之后补存档认得出哪些有了着落（进过历史，或在指令相位里处理掉了）：每个房间落盘记着一个点，比它早的都有了着落，取到它就
// 停；点那一秒起有了着落的逐条记着，取到就跳过。执行过的指令、回滚掉的话不会当成漏收补进历史；离线时漏收的、收到了却没能记下的（代理不在、
// 没来得及记）照补。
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
/** 实现端怎么答 get_status；没给时照 loggedOut 说在不在线 */
let onStatus: (() => Frame) | undefined;
/** 问过几次 get_status */
let statuses: number;
/** 取过几次账号信息 */
let logins: number;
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
      logins++;
      return loggedOut ? NOT_LOGGED_IN : ok({ user_id: account, nickname: '她' });
    }
    if (action === 'get_status') {
      statuses++;
      return onStatus?.() ?? statusOf(!loggedOut);
    }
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
  onStatus = undefined;
  statuses = 0;
  logins = 0;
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

describe('收到了却没记进历史的照补', () => {
  it.each([
    ['群里', {}],
    ['owner 的私聊（不经判定）', { isPrivate: true, user: OWNER }],
  ])('代理不在时说的，装上代理重启后补进来；之后敲的指令不让它丢：%s', async (_what, where) => {
    clock(true);
    const first = await boot({ agent: false });
    await say('有人吗', where);
    await flush();
    await say('/help', where);
    await flush();
    clock();
    await first.stop();
    const room = await roomId('user' in where ? String(OWNER) : undefined);
    await seed(room);
    await boot();
    expect(await heard(room)).toEqual(['早', '有人吗']);
  });

  it('没能写进历史、判定又不回的：重启后补进来，之后敲的指令不让它丢', async () => {
    const first = await boot({
      policy: true,
      memory: inner => ({
        saveMessage: async (sessionId: string, message: Message) => {
          if (message.content?.includes('没写成')) throw new Error('盘满了');
          return inner.saveMessage(sessionId, message);
        },
      }),
    });
    await say('早');
    await say('没写成');
    await say('/help');
    await first.stop();
    const room = await roomId();
    expect(await heard(room)).toEqual(['早']);
    await boot();
    expect(await heard(room)).toEqual(['早', '没写成']);
  });

  it('代理不在时说过话、之后代理回来又说了一句：没记下的那句照补，后一句不让它丢', async () => {
    const first = await boot({ agent: false });
    await say('有人吗');
    await first.app.plugins.register(agentPlugin, { systemPrompt: 'test' });
    await say('在了');
    await say('/help');
    await first.stop();
    post('离线时说的');
    await boot();
    expect(await heard(await roomId())).toEqual(['有人吗', '在了', '离线时说的']);
  });

  it('同上，回来之后说的那一句等着指令，过了 5 秒才记进历史', async () => {
    clock(true);
    const first = await boot({ agent: false, hold: '/慢指令' });
    await say('有人吗');
    await first.app.plugins.register(agentPlugin, { systemPrompt: 'test' });
    await say('/慢指令');
    await say('在了');
    await flush();
    first.release();
    await settle();
    await say('/help');
    await flush();
    clock();
    await first.stop();
    post('离线时说的');
    await boot();
    expect(await heard(await roomId())).toEqual(['有人吗', '在了', '离线时说的']);
  });

  it('前一条还在处理时停机，后一条敲的指令不让它丢，自己也不当成漏收', async () => {
    const first = await boot({ hold: '慢' });
    await say('早');
    await say('慢');
    await say('/stop');
    await first.stop();
    first.release();
    await boot();
    expect(await heard(await roomId())).toEqual(['早', '慢']);
  });

  it('停用时还在取资料、之后才交出的，没记进历史就照补', async () => {
    const first = await boot({ agent: false });
    await say('/help');
    // 取群名的请求没回之前这一条交不出去，停用时按中止算、接着交出
    unanswered.add('get_group_info');
    await say('刚好这时说的', { group: GROUP + 1 });
    expect(first.inbound.map(m => m.content)).toEqual(['/help']);
    await first.stop();
    expect(first.inbound.map(m => m.content)).toEqual(['/help', '刚好这时说的']);
    unanswered.clear();
    const room = await roomId(String(GROUP + 1));
    await seed(room);
    await boot();
    expect(await heard(room)).toEqual(['早', '刚好这时说的']);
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

  it('读它落盘记着的要一阵，这时掉线漏收一条、又连上、没补成时收到一句：点不越过缺口', async () => {
    const read = deferred<void>();
    const t = await boot({
      memory: inner => ({
        getMetadata: async (ns: string, key: string) => {
          if (ns === NS) await read.promise;
          return inner.getMetadata(ns, key);
        },
      }),
    });
    clock(true);
    await say('头一句');
    await flush();
    onHistory = () => ({ status: 'failed', retcode: 200, data: null });
    await miss('漏掉的');
    await say('又一句');
    read.resolve();
    await settle();
    await t.stop();
    onHistory = undefined;
    await boot();
    expect(await heard(await roomId())).toEqual(['头一句', '漏掉的', '又一句']);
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

  it.each([
    ['一条指令', '/help', []],
    ['一句话（它回来时补进来）', '头一句', ['头一句']],
  ])('消息存档停着时的%s', async (_what, text, left) => {
    const t = await boot();
    await t.app.plugins.disable(messageArchivePlugin.name);
    await say(text);
    await t.app.plugins.enable(messageArchivePlugin.name);
    await settle();
    expect(await heard(await roomId())).toEqual(left);
    await miss('漏掉的');
    expect(await heard(await roomId())).toEqual([...left, '漏掉的']);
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
});

describe('有了着落的，之后回滚掉也不当成漏收', () => {
  it('没能记下、下次连上时补进来的一句：重启之后也不补回来', async () => {
    const t = await boot();
    await say('早');
    await t.app.plugins.disable(agentPlugin.name);
    await say('说了一句');
    await relogin();
    const room = await roomId();
    expect(await heard(room)).toEqual(['早', '说了一句']);
    await rollback(room, '说了一句');
    await t.stop();
    await boot();
    expect(await heard(room)).toEqual(['早']);
  });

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

describe('准备交出时出错、没交给网关的一句', () => {
  async function failed() {
    const t = await boot();
    await say('早');
    const sessions = t.app.bind({ services }).services.use.get(sessionManager) as SessionManagerService;
    vi.spyOn(sessions, 'roomSettled').mockRejectedValueOnce(new Error('出错了'));
    await say('没交出去的');
    expect(t.lines.some(line => line.includes('OneBot 消息处理异常'))).toBe(true);
  }

  it('下次连上时补进来，之后说的不让它丢', async () => {
    await failed();
    await say('之后说的');
    expect(await heard(await roomId())).toEqual(['早', '之后说的']);
    await relogin();
    expect(await heard(await roomId())).toEqual(['早', '没交出去的', '之后说的']);
  });

  it('补存档途中收到、还在准备，补完之后才出的错：不当成有了着落，下次连上时补进来', async () => {
    let reading: Promise<unknown> | undefined;
    const t = await boot({
      memory: inner => ({
        getFullHistory: async (sessionId: string, limit?: number) => {
          await reading;
          return inner.getFullHistory(sessionId, limit);
        },
      }),
    });
    await say('早');
    const [read, prepared] = [deferred<void>(), deferred<boolean>()];
    reading = read.promise;
    await relogin();
    const sessions = t.app.bind({ services }).services.use.get(sessionManager) as SessionManagerService;
    vi.spyOn(sessions, 'roomSettled').mockReturnValueOnce(prepared.promise);
    await say('没交出去的');
    read.resolve();
    await settle();
    prepared.reject(new Error('出错了'));
    await settle();
    expect(await heard(await roomId())).toEqual(['早']);
    await relogin();
    expect(await heard(await roomId())).toEqual(['早', '没交出去的']);
  });

  it('点停在它那一秒，补它的途中又收到同一秒里的一句：它在前', async () => {
    clock(true);
    await failed();
    await say('之后说的', { sameSecond: true });
    lag = 150;
    await flush();
    vi.setSystemTime(Number(platformHistory.at(-1)!.time) * 1000 + 950);
    await say('连上之后说的', { sameSecond: true });
    for (let i = 0; i < 8; i++) await settle();
    expect(await heard(await roomId())).toEqual(['早', '没交出去的', '之后说的', '连上之后说的']);
  });
});

describe('补记没写成', () => {
  /** 下一次补记写失败 */
  const breakBackfill = ({ app }: Awaited<ReturnType<typeof boot>>) => {
    const archive = app.bind({ services }).services.use.get(messageArchive) as Required<MessageArchiveService>;
    return vi.spyOn(archive, 'backfillIncoming').mockRejectedValueOnce(new Error('盘满了'));
  };

  it('漏收的一句，实现端之后才推来：照常交给网关', async () => {
    const t = await boot();
    await say('早');
    const write = breakBackfill(t);
    await miss('漏掉的');
    expect(write).toHaveBeenCalledTimes(1);
    push(platformHistory.at(-1)!);
    await settle();
    expect(await heard(await roomId())).toEqual(['早', '漏掉的']);
  });

  it('收到过、没能记下的一句，实现端又推来：不再交一次', async () => {
    const t = await boot();
    await say('早');
    await t.app.plugins.disable(agentPlugin.name);
    await say('没记下的');
    const write = breakBackfill(t);
    await relogin();
    expect(write).toHaveBeenCalledTimes(1);
    push(platformHistory.at(-1)!);
    await settle();
    expect(t.inbound.map(m => m.content)).toEqual(['早', '没记下的']);
  });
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

describe('缺口没补完时不往后记', () => {
  /** 实现端在同一条连接上换了账号 */
  function switchTo(selfId: number) {
    account = selfId;
    push({
      post_type: 'meta_event',
      meta_event_type: 'heartbeat',
      self_id: selfId,
      status: { online: true, good: true },
    });
  }
  /** 一直取不成平台的历史的一次运行里敲 count 条指令，再重启：历史里有的 */
  async function commandsInGap(count: number) {
    onHistory = () => ({ status: 'failed', retcode: 200, data: null });
    const t = await boot();
    for (let i = 0; i < count; i++) await say('/help');
    await t.stop();
    onHistory = undefined;
    await boot();
    return heard(await roomId());
  }

  it('敲的指令超过了 100 条：重启之后缺口照补，指令不补', async () => {
    const first = await boot();
    await say('早');
    await first.stop();
    post('漏掉的');
    expect(await commandsInGap(101)).toEqual(['早', '漏掉的']);
  });

  it('历史里有话、还没记过收到过哪些的群：同样', async () => {
    const first = await boot();
    await say('早');
    await first.stop();
    await store.deleteMetadata(NS, await roomId());
    post('漏掉的');
    expect(await commandsInGap(1)).toEqual(['早', '漏掉的']);
  });

  it('取历史一直失败的这次运行里敲的指令：重启之后缺口照补', async () => {
    const first = await boot();
    await say('早');
    await first.stop();
    post('漏掉的');
    onHistory = () => ({ status: 'failed', retcode: 200, data: null });
    const second = await boot();
    await say('/help');
    await second.stop();
    onHistory = undefined;
    await boot();
    expect(await heard(await roomId())).toContain('漏掉的');
  });

  it.each([
    ['一直没取回历史', true],
    ['取历史失败', false],
  ])('%s的一次运行里收到一句平常的话，再重启两次：离线时漏收的照补，只补一份', async (_what, silent) => {
    const first = await boot();
    await say('早');
    await first.stop();
    post('漏掉的');
    if (silent) unanswered.add('get_group_msg_history');
    else onHistory = () => ({ status: 'failed', retcode: 200, data: null });
    const second = await boot();
    await say('说了一句');
    await second.stop();
    unanswered.clear();
    onHistory = undefined;
    for (let i = 0; i < 2; i++) {
      const next = await boot();
      expect(await heard(await roomId())).toEqual(['早', '漏掉的', '说了一句']);
      await next.stop();
    }
  });

  it.each([
    ['离线', () => online(false)],
    ['换了账号', () => switchTo(10001)],
  ])('取历史失败、又收到一句，这时%s：写下的点不越过缺口', async (_what, leave) => {
    const first = await boot();
    await say('早');
    await first.stop();
    post('漏掉的');
    onHistory = () => ({ status: 'failed', retcode: 200, data: null });
    clock(true);
    const second = await boot();
    await say('说了一句');
    leave();
    await settle();
    await flush();
    await second.stop();
    onHistory = undefined;
    account = 10000;
    await boot();
    expect(await heard(await roomId())).toEqual(['早', '漏掉的', '说了一句']);
  });

  it('起来时会话表读不出、连上之后才读出来：这时说的不当成补完了，再连上时补', async () => {
    const first = await boot();
    await say('早');
    await first.stop();
    post('漏掉的');
    clock(true);
    let broken = true;
    const booting = boot({
      memory: inner => ({
        listMetadata: async (ns: string) => {
          if (broken && ns === 'sessions') throw new Error('连不上');
          return inner.listMetadata(ns);
        },
      }),
    });
    // 读表重试用尽，先以空表起来；之后每 10 秒再读一次
    for (let i = 0; i < 4; i++) await flush();
    const second = await booting;
    expect(second.host.sessionManager.use.listSessions()).toEqual([]);
    broken = false;
    for (let i = 0; i < 3; i++) await flush();
    await say('说了一句');
    await flush();
    await relogin();
    expect(await heard(await roomId())).toEqual(['早', '漏掉的', '说了一句']);
  });

  it.each([
    ['前面有漏收的', ['漏掉的']],
    ['没有漏收的', []],
  ])('收到的一句还没写下就异常退出，%s：历史里已有，不当停止点，也不再补一份', async (_what, missed) => {
    const first = await boot();
    await say('早');
    await first.stop();
    for (const text of missed) post(text);
    unanswered.add('get_group_msg_history');
    // 没有停用，直接起下一次
    await boot();
    await say('说了一句');
    unanswered.clear();
    const third = await boot();
    const room = await roomId();
    expect(await heard(room)).toEqual(['早', ...missed, '说了一句']);
    await rollback(room, '说了一句');
    await third.stop();
    await boot();
    expect(await heard(room)).toEqual(['早', ...missed]);
  });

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
  const received = (id: number) => ({
    id: String(id),
    at: Number(platformHistory.find(m => m.message_id === id)!.time) * 1000,
  });
  /** 点在第 id 号消息上，那一秒里只有它 */
  const markAt = (id: number) => ({ ...received(id), landed: [received(id)] });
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

  it('建档没能落盘的房间：不写，它的会话 id 重启之后找不回', async () => {
    const { lines } = await boot({
      memory: inner => ({
        commitMetadata: async (ops: Parameters<MemoryService['commitMetadata']>[0]) => {
          if (ops.some(op => op.namespace === 'sessions')) throw new Error('盘满了');
          await inner.commitMetadata(ops);
        },
      }),
    });
    clock(true);
    await say('早');
    await flush();
    expect(await store.listMetadata(NS)).toEqual([]);
    expect(lines.filter(line => line.includes('没能写下'))).toEqual([]);
  });

  it('会话表里有、没收到过也没有历史的房间：不为它写，不挡别的房间写；之后收到的点照样跟着走', async () => {
    const { host, lines } = await boot();
    const other = { group: GROUP + 1 };
    host.sessionManager.use.openRoom(roomAddress(`onebot:10000:group:${other.group}`));
    await settle();
    clock(true);
    await relogin();
    await say('早');
    await flush();
    expect((await store.listMetadata(NS)).map(row => row.key)).toEqual([await roomId()]);
    for (const text of ['头一句', '又一句']) await say(text, other);
    await flush();
    expect(await store.getMetadata(NS, await roomId(String(other.group)))).toEqual(markAt(1003));
    expect(lines).toEqual([]);
  });

  it('历史再长，也只往前读到点之前有入站为止', async () => {
    const first = await boot();
    await say('早');
    await first.stop();
    const room = await roomId();
    for (let i = 0; i < 600; i++)
      await store.saveMessage(room, {
        role: 'user',
        content: `旧${i}`,
        timestamp: 1_600_000_000_000 + i,
        metadata: { [WellKnownMetadataKeys.MessageId]: `旧${i}` },
      });
    const reads: unknown[] = [];
    await boot({
      memory: inner => ({
        getFullHistory: async (sessionId: string, limit?: number) => {
          reads.push(limit);
          return inner.getFullHistory(sessionId, limit);
        },
      }),
    });
    expect(reads).toEqual([500]);
  });

  it('几条连接里只要这个账号的那条补完了，点就跟着走', async () => {
    const t = await boot();
    await t.app.plugins.unload(onebotPlugin.name);
    const connection = (selfId: string) => ({ url: 'ws://example.invalid', protocol: 'v11', selfId });
    // 后一条连上了，前一条一直没连上
    await t.app.plugins.register(onebotPlugin, { connections: [connection('10001'), connection('10000')] });
    clock(true);
    await t.connect();
    for (const text of ['早', '又一句']) await say(text);
    await flush();
    expect(await store.getMetadata(NS, await roomId())).toEqual(markAt(1002));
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

  it('接上了的群：敲多少条指令点都跟着走，不逐条留着；一条还没跑完的，点停在它前面', async () => {
    const first = await boot({ hold: '/慢指令' });
    clock(true);
    await say('早');
    for (let i = 0; i < 20; i++) await say('/help');
    await flush();
    expect(await store.getMetadata(NS, await roomId())).toEqual(markAt(1021));
    await say('/慢指令');
    await say('/stop');
    await flush();
    expect(await store.getMetadata(NS, await roomId())).toEqual({ at: received(1022).at, landed: [received(1023)] });
    first.release();
    await settle();
    await flush();
    expect(await store.getMetadata(NS, await roomId())).toEqual(markAt(1023));
  });

  it.each(['实现端不支持取历史', '存档不能补记'])('%s，没有谁会来补：点照样跟着走', async what => {
    const { app, lines } = await boot();
    clock(true);
    await say('早');
    if (what === '存档不能补记') delete app.bind({ services }).services.use.get(messageArchive)!.backfillIncoming;
    else onHistory = () => ({ status: 'failed', retcode: 1404, data: null });
    await miss('漏掉的');
    await say('/help');
    await flush();
    expect(await store.getMetadata(NS, await roomId())).toEqual(markAt(1003));
    // 再上线一次：已知不支持的不再取
    await relogin();
    await say('/help');
    await flush();
    expect(await store.getMetadata(NS, await roomId())).toEqual(markAt(1004));
    expect(lines.filter(line => line.includes('补存档'))).toEqual([]);
  });

  it('没能记下、又在平台上撤回了的：补过一遍之后不再挡着点', async () => {
    const t = await boot();
    clock(true);
    await say('早');
    await t.app.plugins.disable(agentPlugin.name);
    await say('没记下的');
    platformHistory.pop();
    await relogin();
    await say('/help');
    await flush();
    expect(await store.getMetadata(NS, await roomId())).toEqual(markAt(1003));
  });

  it('读不出时这个群先不补、记一条告警；读得出了再补', async () => {
    const first = await boot();
    await say('早');
    await say('/help');
    await first.stop();
    post('离线时说的');
    let broken = true;
    const second = await boot({
      memory: inner => ({
        getMetadata: async (ns: string, key: string) => {
          if (broken && ns === NS) throw new Error('库连不上');
          return inner.getMetadata(ns, key);
        },
      }),
    });
    const room = await roomId();
    expect(await heard(room)).toEqual(['早']);
    expect(second.lines.some(line => line.includes(`跳过会话 ${room}`))).toBe(true);
    broken = false;
    await relogin();
    expect(await heard(room)).toEqual(['早', '离线时说的']);
  });

  it('一个群存着的读不出来：记一条告警、跳过它，别的群照写', async () => {
    let broken = '';
    const t = await boot({
      memory: inner => ({
        getMetadata: async (ns: string, key: string) => {
          if (ns === NS && key === broken) throw new Error('这一条坏了');
          return inner.getMetadata(ns, key);
        },
      }),
    });
    clock(true);
    await say('早');
    broken = await roomId();
    await say('早', { group: GROUP + 1 });
    await say('/help', { group: GROUP + 1 });
    await flush();
    expect(t.lines.filter(line => line.includes('这一条坏了'))).toEqual([expect.stringContaining(broken)]);
    expect(await store.getMetadata(NS, await roomId(String(GROUP + 1)))).toMatchObject({ id: String(nextId) });
    broken = '';
    await t.stop();
    expect(await store.listMetadataKeys(NS)).toHaveLength(2);
  });

  it('写不进时告警，之后没人说话，停用时照写', async () => {
    let full = true;
    const first = await boot({
      memory: inner => ({
        commitMetadata: async (ops: Parameters<MemoryService['commitMetadata']>[0]) => {
          if (full && ops.some(op => op.namespace === NS)) throw new Error('盘满了');
          await inner.commitMetadata(ops);
        },
      }),
    });
    clock(true);
    await say('早');
    await flush();
    expect(first.lines.filter(line => line.includes('盘满了'))).toHaveLength(1);
    full = false;
    await first.stop();
    expect(await store.getMetadata(NS, await roomId())).toMatchObject({ landed: [received(1001)] });
  });
});

describe('逐条记着的满了 1000 条，点挪过更早的', () => {
  const notices = async () =>
    (await store.getFullHistory(await roomId(), Infinity)).filter(m => m.role === 'notice').map(m => m.content);
  /** 说过一句，之后逐条记下的已有 count 条，发送时间从此刻往后数 ahead 秒起，每条晚一秒 */
  async function filled(count: number, ahead = 0) {
    const first = await boot();
    await say('早');
    await first.stop();
    const from = Math.floor(Date.now() / 1000 + ahead) * 1000;
    const landed = Array.from({ length: count }, (_, i) => ({ id: `x${i}`, at: from + i * 1000 }));
    await store.saveMetadata(NS, await roomId(), { at: from, landed });
    return landed;
  }

  it('没接上时又收到一条：丢最旧的一条，点挪到剩下的最旧一条', async () => {
    const landed = await filled(1000);
    unanswered.add('get_group_msg_history');
    vi.setSystemTime(Date.now() + 1_000_000);
    const t = await boot();
    await say('/help');
    await t.stop();
    const { at, landed: left } = (await store.getMetadata(NS, await roomId())) as { at: number; landed: unknown[] };
    expect({ at, count: left.length, first: left[0] }).toEqual({ at: landed[1].at, count: 1000, first: landed[1] });
  });

  it.each([
    ['有漏收的', ['漏掉的']],
    ['没有要补的', []],
  ])('补的时候%s：给一条通知，不说条数也不说是离线期间，只给一次', async (_what, missed) => {
    await filled(1000);
    for (const text of missed) post(text);
    await boot();
    expect(await heard(await roomId())).toEqual(['早', ...missed]);
    const notice = '[notice/backfill/truncated] 这里更早的消息可能有漏收的，没有补上';
    expect(await notices()).toEqual([notice]);
    await relogin();
    expect(await notices()).toEqual([notice]);
  });

  it.each([
    '重新登录',
    '重启',
    '一直连着，隔一分钟又收到十几条',
  ])('漏收两句，后一句头几次写不进，再补几次（%s）：通知在补进的最早一句前面，只有一条', async how => {
    await filled(1000);
    post('漏掉的一');
    vi.setSystemTime(Date.now() + 60_000);
    post('漏掉的二');
    vi.setSystemTime(Date.now() + 1_000_000);
    clock(true);
    let failing = true;
    const start = () =>
      boot({
        memory: inner => ({
          saveMessage: async (...args: Parameters<MemoryService['saveMessage']>) => {
            if (failing && args[1].content?.includes('漏掉的二')) throw new Error('盘满了');
            return inner.saveMessage(...args);
          },
        }),
      });
    let t = await start();
    const again = async () => {
      if (how === '重新登录') return relogin();
      if (how === '重启') {
        await t.stop();
        t = await start();
        return;
      }
      await vi.advanceTimersByTimeAsync(60_000);
      for (let i = 0; i < 12; i++) await say('/help');
      await flush();
    };
    for (let i = 0; i < 3; i++) await again();
    failing = false;
    await again();
    const rows = (await store.getFullHistory(await roomId(), Infinity)).filter(
      m => m.role === 'user' || m.kind === 'backfill',
    );
    expect(rows.map(m => m.metadata?.[WellKnownMetadataKeys.SpokenContent] ?? '通知')).toEqual([
      '早',
      '通知',
      '漏掉的一',
      '漏掉的二',
    ]);
  });

  it('没满时写到一半的不算说过，之后满了照给一条；补完之后又满了，另给一条', async () => {
    await filled(0);
    let broken: string | undefined;
    const run = async () => {
      const t = await boot({
        memory: inner => ({
          saveMessage: async (...args: Parameters<MemoryService['saveMessage']>) => {
            if (broken && args[1].content?.includes(broken)) throw new Error('盘满了');
            return inner.saveMessage(...args);
          },
        }),
      });
      await t.stop();
      return (await notices()).length;
    };
    const fill = async () => {
      vi.setSystemTime(Date.now() + 2_000_000);
      const saved = (await store.getMetadata(NS, await roomId())) as { landed: unknown[] };
      const from = Math.floor(Date.now() / 1000) * 1000;
      const more = Array.from({ length: 1000 - saved.landed.length }, (_, i) => ({
        id: `${from}-${i}`,
        at: from + i * 1000,
      }));
      await store.saveMetadata(NS, await roomId(), { ...saved, landed: [...saved.landed, ...more] });
    };
    post('漏掉的一');
    post('漏掉的二');
    broken = '漏掉的二';
    expect(await run()).toBe(0);
    post('漏掉的三');
    await fill();
    broken = '漏掉的三';
    expect(await run()).toBe(1);
    broken = undefined;
    expect(await run()).toBe(1);
    await fill();
    expect(await run()).toBe(2);
    expect(await heard(await roomId())).toEqual(['早', '漏掉的一', '漏掉的二', '漏掉的三']);
  });

  it('取历史途中晚到的一句没能记下，后面的又只写进一条：再补时晚到的那句照补', async () => {
    await filled(1000);
    const late = post('晚到的');
    post('漏掉的一');
    post('漏掉的二');
    let failing = true;
    const written = deferred<void>();
    onHistory = () => {
      if (failing) push(late);
      onHistory = undefined;
      return undefined;
    };
    lag = 5;
    await boot({
      memory: inner => ({
        saveMessage: async (...args: Parameters<MemoryService['saveMessage']>) => {
          if (failing && args[1].content?.includes('漏掉的二')) throw new Error('盘满了');
          if (failing && args[1].content?.includes('晚到的')) {
            await written.promise;
            throw new Error('盘满了');
          }
          return inner.saveMessage(...args);
        },
      }),
    });
    await settle();
    written.resolve();
    await settle();
    expect(await heard(await roomId())).toEqual(['早', '漏掉的一']);
    failing = false;
    await relogin();
    await settle();
    expect(await heard(await roomId())).toEqual(['早', '晚到的', '漏掉的一', '漏掉的二']);
    expect(await notices()).toHaveLength(1);
  });

  it('满了，漏收的又超过 100 条：只给写着条数的那一条', async () => {
    await filled(1000);
    for (let i = 0; i < 101; i++) post(`漏掉的${i}`);
    await boot();
    expect(await heard(await roomId())).toHaveLength(101);
    expect(await notices()).toEqual(['[notice/backfill/truncated] 这里漏收的消息超过 100 条，更早的没有补上']);
  });

  it.each(['没满', '满了，之后清空过历史'])('%s：不给', async what => {
    await filled(what === '没满' ? 999 : 1000);
    if (what !== '没满') {
      const [key, row] = [await roomId(), (await store.getMetadata('sessions', await roomId())) as object];
      await store.saveMetadata('sessions', key, { ...row, historyClearedAt: Date.now() + 2_000_000 });
    }
    await boot();
    expect(await notices()).toEqual([]);
  });

  it('一条一直没跑完的指令挡在前面：点越过它，异常退出之后不把它补成记录', async () => {
    await filled(1000, 100);
    await store.saveMetadata(NS, await roomId(), {
      ...(await store.getMetadata(NS, await roomId())),
      at: Date.now() - 1000,
    });
    await boot({ hold: '/慢指令' });
    clock(true);
    await say('/慢指令');
    await flush();
    clock();
    await boot();
    expect(await heard(await roomId())).toEqual(['早']);
  });
});

describe('还有缺口的房间又有一条有了着落：不等重新连上，补一次', () => {
  const failed = () => ({ status: 'failed', retcode: 200, data: null });
  /** 说过「早」，停着时漏收一条，连上时取历史失败 */
  async function gap() {
    const first = await boot();
    clock(true);
    await say('早');
    await first.stop();
    post('漏掉的');
    onHistory = failed;
    return boot();
  }
  /** 过一分钟，离下一次写还远 */
  const minute = async () => {
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
  };

  it.each(['说了一句', '/help'])('连上时取历史失败，之后又收到「%s」：漏收的补在它前面', async text => {
    await gap();
    onHistory = undefined;
    await minute();
    await say(text);
    await flush();
    expect(await heard(await roomId())).toEqual(['早', '漏掉的', ...(text === '/help' ? [] : [text])]);
  });

  it('一直连着，有一句没能记下，之后敲了一条指令：补进来', async () => {
    const t = await boot();
    clock(true);
    await say('早');
    await flush();
    await t.app.plugins.disable(agentPlugin.name);
    await say('没记下的');
    await flush();
    await t.app.plugins.enable(agentPlugin.name);
    expect(await heard(await roomId())).toEqual(['早']);
    await say('/help');
    await flush();
    expect(await heard(await roomId())).toEqual(['早', '没记下的']);
  });

  it('一直取不出：每来一条也至多一分钟取一次', async () => {
    await gap();
    expect(asked).toHaveLength(1);
    for (let i = 0; i < 11; i++) {
      await say('/help');
      await flush();
    }
    expect(asked).toHaveLength(2);
  });

  it('没能记下的一句，补它时取历史失败：隔一分钟再来一条，补进来', async () => {
    const t = await boot();
    clock(true);
    await say('早');
    await t.app.plugins.disable(agentPlugin.name);
    await say('没记下的');
    await t.app.plugins.enable(agentPlugin.name);
    onHistory = failed;
    await flush();
    onHistory = undefined;
    expect(asked).toHaveLength(1);
    await minute();
    await say('/help');
    await flush();
    expect(await heard(await roomId())).toEqual(['早', '没记下的']);
  });

  it('补记一直写不成：同样至多一分钟试一次', async () => {
    const t = await gap();
    onHistory = undefined;
    const archive = t.app.bind({ services }).services.use.get(messageArchive) as Required<MessageArchiveService>;
    const write = vi.spyOn(archive, 'backfillIncoming').mockRejectedValue(new Error('盘满了'));
    await minute();
    for (let i = 0; i < 11; i++) {
      await say('/help');
      await flush();
    }
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('排着还没轮到补时收到、还在准备，补完之后才出的错：再来一条，补进来', async () => {
    const t = await boot();
    clock(true);
    for (const group of [GROUP, GROUP + 1]) await say('早', { group });
    await flush();
    lag = 100;
    online(false);
    online(true);
    for (let i = 0; i < 20; i++) await drain();
    const second = asked[0] === GROUP ? GROUP + 1 : GROUP;
    const sessions = t.app.bind({ services }).services.use.get(sessionManager) as SessionManagerService;
    const prepared = deferred<boolean>();
    vi.spyOn(sessions, 'roomSettled').mockReturnValueOnce(prepared.promise);
    await say('没交出去的', { group: second });
    expect(asked).not.toContain(second);
    for (let i = 0; i < 6; i++) await settle();
    expect(asked).toContain(second);
    lag = 0;
    prepared.reject(new Error('出错了'));
    await settle();
    await say('/help', { group: second });
    await flush();
    expect(await heard(await roomId(String(second)))).toEqual(['早', '没交出去的']);
  });

  it('在补着时又来了几条：不重复排', async () => {
    unanswered.add('get_group_msg_history');
    await gap();
    for (let i = 0; i < 3; i++) {
      await say('/help');
      await flush();
    }
    // 没回的那一次到了时限，算没补成
    await minute();
    expect(asked).toHaveLength(1);
  });

  it('补着时又没能记下一条：补完当场接着补', async () => {
    const t = await gap();
    onHistory = undefined;
    lag = 200;
    await minute();
    await say('/help');
    await flush();
    await t.app.plugins.disable(agentPlugin.name);
    await say('没记下的');
    await t.app.plugins.enable(agentPlugin.name);
    expect(await heard(await roomId())).toEqual(['早']);
    for (let i = 0; i < 10; i++) await settle();
    expect(await heard(await roomId())).toEqual(['早', '漏掉的', '没记下的']);
  });

  it('补着时清空过，重来的一遍还在等清完：又来的不重复排', async () => {
    const t = await gap();
    onHistory = undefined;
    await minute();
    const cleared = deferred<void>();
    t.host.hooks.use.middleware('memory:clear', async (_data, next) => {
      await next();
      await cleared.promise;
    });
    lag = 100;
    await say('/help');
    await flush();
    const room = await roomId();
    void t.host.gateway.use.ingressMessage({
      platform: 'webui',
      userId: 'console',
      sessionId: room,
      content: '/clear',
    });
    await settle();
    void t.host.gateway.use.ingressMessage({ platform: 'webui', userId: 'console', sessionId: room, content: 'y' });
    for (let i = 0; i < 3; i++) await settle();
    lag = 0;
    const before = asked.length;
    for (let i = 0; i < 3; i++) {
      await minute();
      await say('/help');
      await flush();
    }
    expect(asked).toHaveLength(before);
    cleared.resolve();
    await settle();
    await flush();
    expect(asked).toHaveLength(before + 1);
    expect(await heard(room)).toEqual([]);
  });

  it('没能记下、又在平台上撤回了的：补过一遍就过去了，之后每来一条不再取', async () => {
    const t = await boot();
    clock(true);
    await say('早');
    await t.app.plugins.disable(agentPlugin.name);
    await say('没记下的');
    await t.app.plugins.enable(agentPlugin.name);
    platformHistory.pop();
    for (let i = 0; i < 3; i++) {
      await say('/help');
      await flush();
      await minute();
    }
    expect(asked).toHaveLength(1);
    expect(await store.getMetadata(NS, await roomId())).toMatchObject({ id: '1005' });
  });

  it.each(['实现端不支持取历史', '存档不能补记'])('%s：没能记下的不挡着点，也不去取', async what => {
    const t = await boot();
    clock(true);
    await say('早');
    if (what === '存档不能补记') delete t.app.bind({ services }).services.use.get(messageArchive)!.backfillIncoming;
    else onHistory = () => ({ status: 'failed', retcode: 1404, data: null });
    await relogin();
    const before = asked.length;
    await t.app.plugins.disable(agentPlugin.name);
    await say('没记下的');
    await t.app.plugins.enable(agentPlugin.name);
    for (let i = 0; i < 2; i++) {
      await say('/help');
      await flush();
    }
    expect(asked).toHaveLength(before);
    expect(await store.getMetadata(NS, await roomId())).toMatchObject({ id: '1004' });
  });

  it.each(['没能记下一句', '取历史失败过一次'])('%s，之后敲了一千多条指令：漏的补进来，不说有没补上的', async what => {
    const t = what === '没能记下一句' ? await boot() : await gap();
    clock(true);
    if (what === '没能记下一句') {
      await say('早');
      await t.app.plugins.disable(agentPlugin.name);
      await say('漏掉的');
      await t.app.plugins.enable(agentPlugin.name);
    }
    onHistory = undefined;
    await minute();
    for (let i = 0; i < 1010; i++) {
      push(post('/help'));
      if (i % 20 === 19) await flush();
    }
    await flush();
    const room = await roomId();
    expect(await heard(room)).toEqual(['早', '漏掉的']);
    expect((await store.getFullHistory(room, Infinity)).filter(m => m.role === 'notice')).toEqual([]);
  });
});

describe('一遍补到一半，账号掉线了', () => {
  /**
   * 两个群都说过「早」。连上之后先补完一个群，轮到另一个时取不到、实现端说账号不在线；掉着时补完的那个群漏收一句。再登录上，补到它之前它又收到一句，
   * 过了 5 秒写盘的时候，这时才停机、重新连上
   */
  it.each([
    ['没有离线的心跳', false, false],
    ['没有离线的心跳，重新列过之后才收到', false, true],
    ['有离线的心跳', true, false],
  ])('先补完的群里，掉着时漏收的一句之后照补（%s）', async (_what, offline, later) => {
    const first = await boot();
    for (const group of [GROUP, GROUP + 1]) await say('早', { group });
    await first.stop();
    clock(true);
    asked = [];
    onHistory = ({ group_id }) => (group_id === asked[0] ? undefined : NOT_LOGGED_IN);
    onStatus = () => statusOf(false);
    const t = await boot();
    const [group] = asked;
    expect(new Set(asked).size).toBe(2);
    if (offline) online(false);
    onHistory = undefined;
    post('漏掉的', { group });
    unanswered.add('get_group_msg_history');
    online(true);
    if (later) await settle();
    await say('上线后说的', { group });
    await flush();
    await t.stop();
    unanswered.clear();
    await boot();
    expect(await heard(await roomId(String(group)))).toEqual(['早', '漏掉的', '上线后说的']);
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
  onStatus = () => statusOf(false);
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

it.each<[string, () => Frame]>([
  ['在线', () => statusOf(true)],
  ['查不出来', () => statusOf(null)],
  ['不清楚：没有写在不在线', () => ok({})],
  ['不出：这个动作也失败', () => NOT_LOGGED_IN],
  ['不出：不支持这个动作', () => ({ status: 'failed', retcode: 1404, message: '不支持的API', data: null })],
])('取历史回未登录，问实现端账号在不在线，说%s：只跳过这个房间，别的房间照取，一直在线的心跳不引起重取', async (_what, status) => {
  const { lines } = await boot();
  for (const group of [GROUP, GROUP + 1]) await say('早', { group });
  asked = [];
  onHistory = () => NOT_LOGGED_IN;
  onStatus = status;
  await relogin();
  online(true);
  await settle();
  expect(asked.sort()).toEqual([GROUP, GROUP + 1]);
  expect(lines).toEqual([]);
  // 回过不支持的不再问
  expect(statuses).toBe(status().retcode === 1404 ? 1 : 2);
});

it('取自己的账号信息、取历史回「不支持」：不问账号在不在线', async () => {
  const first = await boot();
  await say('早');
  await first.stop();
  const unsupported = { status: 'failed', retcode: 1404, message: '不支持的API', data: null };
  onHistory = () => unsupported;
  unanswered.add('get_login_info');
  asked = [];
  await boot();
  push({ post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'connect', self_id: account });
  push({ ...unsupported, echo: pending.get('get_login_info') });
  await settle();
  expect(asked).toEqual([GROUP]);
  expect(statuses).toBe(0);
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

describe('取账号信息失败，实现端说账号不在线', () => {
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

  it.each([
    ['取账号信息', NOT_LOGGED_IN, 'get_login_info'],
    ['问在不在线', statusOf(false), 'get_status'],
  ])('%s的还没回时换了号，之后才回：新号照补', async (_what, reply, action) => {
    const first = await boot();
    account = 10001;
    await say('早');
    const room = await roomId(String(GROUP), '10001');
    await first.stop();
    account = 10000;
    loggedOut = true;
    unanswered.add(action);
    await boot();
    unanswered.clear();
    loggedOut = false;
    account = 10001;
    post('漏掉的');
    const status = { online: true, good: true };
    push({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: account, status });
    push({ ...reply, echo: pending.get(action) });
    await settle();
    expect(await heard(room)).toEqual(['早', '漏掉的']);
    expect(statuses).toBe(0);
  });

  it('在线的心跳起的那一次仍取不到、说不在线：一直报在线的不反复取，离线之后再上线才取', async () => {
    const first = await boot();
    await say('早');
    await first.stop();
    loggedOut = true;
    await boot();
    online(true);
    await settle();
    const once = logins;
    online(true);
    await settle();
    expect(logins).toBe(once);
    await relogin();
    expect(logins).toBe(once + 1);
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
    expect(asked).toEqual([]);
    post('掉着时漏掉的');
    loggedOut = false;
    online(true);
    await settle();
    expect(await heard(await roomId())).toEqual(['早', '掉着时漏掉的']);
  });
});

describe('连上之后实现端标识还没问回来时，账号报了离线', () => {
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
    // 实现端离线着也答得出历史：头一个群的取得回来，另一个群的一直等着
    onHistory = ({ group_id }) => {
      lag = group_id === asked[0] ? 0 : Infinity;
      return undefined;
    };
    const t = await offlineOnConnect();
    const group = asked[0] ?? GROUP;
    post('离线时漏掉的', { group });
    online(true);
    await say('上线后说的', { group });
    await flush();
    await t.stop();
    onHistory = undefined;
    lag = 0;
    await settle();
    await boot();
    expect(await heard(await roomId(String(group)))).toEqual(['早', '离线时漏掉的', '上线后说的']);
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
    unanswered.add('get_version_info');
    asked = [];
    clock(true);
    await boot();
    online(false);
    await settle();
    // 问标识的到了时限，之后取到账号
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    expect(asked).toEqual([]);
    post('离线时漏掉的');
    online(true);
    await settle();
    expect(await heard(await roomId())).toEqual(['早', '离线时漏掉的']);
  });

  it.each([
    ['实现端标识', 'get_version_info'],
    ['账号信息', 'get_guild_service_profile'],
  ])('还在取%s时就上线了：取完之后不再取一遍历史', async (_what, action) => {
    unanswered.add(action);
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

describe('一批补到一半，后面一句写不进历史', () => {
  /** 离线时漏收两句，上线后写到第二句出错；之后写得进了 */
  async function halfWritten() {
    let failing = true;
    const t = await boot({
      memory: inner => ({
        saveMessage: async (...args: Parameters<MemoryService['saveMessage']>) => {
          if (failing && args[1].content?.includes('漏掉的二')) throw new Error('盘满了');
          return inner.saveMessage(...args);
        },
      }),
    });
    clock(true);
    await say('早');
    await flush();
    online(false);
    await settle();
    const one = post('漏掉的一');
    post('漏掉的二');
    online(true);
    await settle();
    failing = false;
    const room = await roomId();
    expect(await heard(room)).toEqual(['早', '漏掉的一']);
    return { t, room, one };
  }

  it('写进去了的随后回滚掉：再补时只补没写进的，不写回来', async () => {
    const { room } = await halfWritten();
    await rollback(room, '漏掉的一');
    await vi.advanceTimersByTimeAsync(60_000);
    await say('/help');
    await flush();
    expect(await heard(room)).toEqual(['早', '漏掉的二']);
  });

  it('写进去了的随后回滚掉，过一会儿异常退出：重启之后不写回来', async () => {
    const { room } = await halfWritten();
    await rollback(room, '漏掉的一');
    await flush();
    clock();
    await boot();
    expect(await heard(room)).toEqual(['早', '漏掉的二']);
  });

  it('写进去了的实现端又推来：不再交给网关；没写进的推来照交', async () => {
    const { t, room, one } = await halfWritten();
    push(one);
    await settle();
    push({
      ...one,
      message_id: nextId,
      message: [{ type: 'text', data: { text: '漏掉的二' } }],
      raw_message: '漏掉的二',
    });
    await settle();
    expect(t.inbound.map(m => m.content)).toEqual(['早', '漏掉的二']);
    expect(await heard(room)).toEqual(['早', '漏掉的一', '漏掉的二']);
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

  it.each([
    ['头一条之后', '漏掉的4。', ['漏掉的3。']],
    ['头一条', '漏掉的3。', []],
  ])('%s写不进：再补时不越过说过没补上的，没写进的照补，不再给一条', async (_where, stuck, written) => {
    failing = stuck;
    await bootFailing();
    await say('早');
    // 没补上的最后一条与补进的头一条在同一秒
    await miss(1, 102, 3);
    online(true);
    await settle();
    const room = await roomId();
    expect(await told(room)).toEqual(['早', TRUNCATED, ...written]);
    failing = undefined;
    await relogin();
    expect(await told(room)).toEqual(['早', TRUNCATED, ...missed(3, 102)]);
  });

  it.each([
    '重新登录',
    '一直连着，隔一分钟又收到一条',
    '重启',
  ])('头一条一直写不进，再补几次（%s）：通知仍只有一条', async how => {
    failing = '漏掉的3。';
    clock(true);
    let t = await bootFailing();
    await say('早');
    await flush();
    await miss(1, 102);
    online(true);
    await settle();
    const pages = asked.length;
    for (let i = 0; i < 3; i++) {
      if (how === '重新登录') await relogin();
      else if (how === '重启') {
        await t.stop();
        t = await bootFailing();
      } else {
        await vi.advanceTimersByTimeAsync(60_000);
        await say('又说了');
        await flush();
      }
      expect(asked.length).toBeGreaterThan(pages * (i + 1));
    }
    expect((await told(await roomId())).filter(text => text !== '又说了')).toEqual(['早', TRUNCATED]);
  });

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
    expect(await store.getMetadata(NS, await roomId())).toMatchObject({ id: String(nextId) });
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

  it('正在写的时候删会话：写完再去掉，不留', async () => {
    const written = deferred<void>();
    let writing = false;
    const t = await boot({
      memory: inner => ({
        commitMetadata: async (ops: Parameters<MemoryService['commitMetadata']>[0]) => {
          if (ops.some(op => op.namespace === NS && op.op === 'put')) {
            writing = true;
            await written.promise;
          }
          await inner.commitMetadata(ops);
        },
      }),
    });
    clock(true);
    await say('早');
    await flush();
    expect(writing).toBe(true);
    const deleted = t.host.sessionManager.use.deleteSession(await roomId());
    await settle();
    written.resolve();
    await deleted;
    expect(await marks()).toEqual([]);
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

  it('没有代理、没能记进历史，也补不成的：不为它一直隔 5 秒再看', async () => {
    onHistory = () => ({ status: 'failed', retcode: 200, data: null });
    await boot({ agent: false });
    clock(true);
    await say('没人收的');
    await flush();
    const left = vi.getTimerCount();
    await flush();
    expect([left, vi.getTimerCount()]).toEqual([0, 0]);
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
   * read 是读完停止点、还没向实现端取历史；write 是正要把漏收的写进历史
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
        getMetadata: async (ns: string, key: string) => {
          const value = await inner.getMetadata(ns, key);
          if (step === 'read' && ns === NS) await pause();
          return value;
        },
        saveMessage: async (sessionId: string, message: Message) => {
          if (step === 'write' && String(message.content).includes('漏掉的')) await pause();
          return inner.saveMessage(sessionId, message);
        },
      }),
    });
    await reached.promise;
    const room = await roomId();
    /** 像 /clear 那样跑一遍清理链，只清别的类型时不经会话管理的 clearing；cleared 为假时消息历史没清成 */
    const clear = (data: { scope: 'session' | 'all'; sessionId?: string; types?: string[] }, cleared = true) => {
      const results: HookContextMap['memory:clear']['results'] = [];
      const run = () =>
        second.host.hooks.use.run('memory:clear', { ...data, results }, async () => {
          if (cleared) await store.clearSession(room);
          results.push({ source: 'memory', type: 'context', success: cleared, message: '' });
        });
      return data.types ? run() : second.host.sessionManager.use.clearing(data.sessionId, run);
    };
    return { ...second, room, clear, go: () => go.resolve() };
  }

  it.each(['read', 'write'] as const)('清掉之前漏收的不写回来（停在 %s）：清这个会话、清全部', async step => {
    for (const scope of ['session', 'all'] as const) {
      const t = await backfilling(step);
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
   * 清一次，历史清掉（wiped 为假时没清）之后停在链上；交回的函数放开它（broken 时链抛错），落定才返回。viaAgent 为真时像 /clear
   * 那样经代理按住会话
   */
  async function clearing(
    t: Boot,
    data: { scope: 'session' | 'all'; sessionId?: string },
    { wiped = true, broken = !wiped, viaAgent = false }: { wiped?: boolean; broken?: boolean; viaAgent?: boolean } = {},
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
        if (broken) throw new Error('清理链断了');
      });
    const { agent, sessionManager } = t.host;
    const chain = sessionManager.use
      .clearing<unknown>(data.sessionId, () =>
        viaAgent ? agent.use.clearing(data.sessionId ? [data.sessionId] : undefined, run) : run(),
      )
      .then(
        () => '清完',
        () => '断了',
      );
    await reached.promise;
    return async () => {
      held.resolve();
      expect(await chain).toBe(broken ? '断了' : '清完');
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
        getMetadata: async (ns: string, key: string) => {
          const value = await inner.getMetadata(ns, key);
          if (ns === NS && armed) {
            armed = false;
            reached.resolve(key);
            await go.promise;
          }
          return value;
        },
      }),
    });
    const busy = await reached.promise;
    const rooms = [await roomId(), await roomId(String(GROUP + 1))];
    return { t, busy, waiting: rooms.find(id => id !== busy)!, go: () => go.resolve() };
  }

  it('清这个会话：清掉之前漏收的不写回来，别的房间照补', async () => {
    const { t, busy, waiting, go } = await queued();
    const finish = await clearing(t, { scope: 'session', sessionId: waiting });
    go();
    await settle();
    await finish();
    expect([await heard(busy), await heard(waiting)]).toEqual([['早', '漏掉的'], []]);
  });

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

  it('清的正是补到一半的这个，清空要等很久：别的房间照补，停用适配器不等它', async () => {
    const { t, busy, waiting, go } = await queued();
    const finish = await clearing(t, { scope: 'session', sessionId: busy });
    go();
    await settle();
    const others = await heard(waiting);
    let stopped = false;
    const closing = Promise.resolve(t.app.plugins.unload(onebotPlugin.name)).then(() => (stopped = true));
    await settle();
    const inTime = stopped;
    await finish();
    await closing;
    expect({ others, inTime }).toEqual({ others: ['早', '漏掉的'], inTime: true });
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

  it('历史清掉之后清理链才断（如删子会话出错）：清掉之前漏收的不写回来', async () => {
    const { t, busy, waiting, go } = await queued();
    const finish = await clearing(t, { scope: 'all' }, { broken: true });
    go();
    await settle();
    await finish();
    expect([await heard(busy), await heard(waiting)]).toEqual([[], []]);
  });

  it('两次清理叠着，先起的那次断了：等后一次清完', async () => {
    const { t, waiting, go } = await queued();
    const data = { scope: 'session', sessionId: waiting } as const;
    const finishBroken = await clearing(t, data, { wiped: false });
    const finish = await clearing(t, data);
    go();
    await settle();
    await finishBroken();
    await finish();
    expect(await heard(waiting)).toEqual([]);
  });

  it('清全部时才连上（账号重新上线）：不写回来', async () => {
    const first = await boot();
    await say('早');
    await first.stop();
    const t = await boot();
    online(false);
    await settle();
    post('漏掉的');
    const finish = await clearing(t, { scope: 'all' });
    online(true);
    await settle();
    await finish();
    expect(await heard(await roomId())).toEqual([]);
  });

  it('没清成，清着时收到（代理按住）、随后又漏收：放开后先记收到的，漏收的补在它后面', async () => {
    const t = await boot();
    await say('早');
    const room = await roomId();
    lag = 20;
    const finish = await clearing(t, { scope: 'session', sessionId: room }, { wiped: false, viaAgent: true });
    await say('按住的');
    online(false);
    await settle();
    post('漏掉的');
    online(true);
    await settle();
    await finish();
    await settle();
    expect(await heard(room)).toEqual(['早', '按住的', '漏掉的']);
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

  it('清着时重载适配器：重载之后不写回来', async () => {
    const t = await boot();
    await say('早');
    post('漏掉的');
    const finish = await clearing(t, { scope: 'all' });
    const again = reload(t);
    await settle();
    await finish();
    await again;
    expect(await heard(await roomId())).toEqual([]);
  });

  it('清全部还没清完时连上，有漏收的：停用适配器不等它', async () => {
    const first = await boot();
    await say('早');
    await first.stop();
    post('漏掉的');
    const t = await boot();
    online(false);
    await settle();
    post('又漏掉的');
    const finish = await clearing(t, { scope: 'all' });
    online(true);
    await settle();
    let done = false;
    const closing = Promise.resolve(t.app.plugins.unload(onebotPlugin.name)).then(() => (done = true));
    await settle();
    const inTime = done;
    await finish();
    await closing;
    expect(inTime).toBe(true);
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

  it('清理链走到一半才开始往历史里写的一笔：清空等它写完，不留在清空的历史里', async () => {
    const first = await boot();
    await say('早');
    await first.stop();
    post('漏掉的');
    const at = { read: deferred<void>(), write: deferred<void>(), chain: deferred<void>() };
    const go = { read: deferred<void>(), write: deferred<void>(), chain: deferred<void>() };
    let armed = true;
    const stop = async (step: keyof typeof at) => {
      at[step].resolve();
      await go[step].promise;
    };
    const t = await boot({
      memory: inner => ({
        getMetadata: async (ns: string, key: string) => {
          if (ns === NS && armed) {
            armed = false;
            await stop('read');
          }
          return inner.getMetadata(ns, key);
        },
        saveMessage: async (sessionId: string, message: Message) => {
          if (String(message.content).includes('漏掉的')) await stop('write');
          return inner.saveMessage(sessionId, message);
        },
      }),
    });
    // 清理链上排在适配器之后、会话管理之前的一家，要跑一阵
    await t.app.plugins.register(
      definePlugin({
        name: '@aalis/plugin-middle',
        uses: { hooks },
        apply: ({ hooks }) => {
          hooks.use.middleware('memory:clear', async (_data, next) => {
            await stop('chain');
            await next();
          });
        },
      }),
    );
    await at.read.promise;
    const room = await roomId();
    const results: HookContextMap['memory:clear']['results'] = [];
    const cleared = t.host.sessionManager.use.clearing(room, () =>
      t.host.hooks.use.run('memory:clear', { scope: 'session', sessionId: room, results }, async () => {
        await store.clearSession(room);
        results.push({ source: 'memory', type: 'context', success: true, message: '' });
      }),
    );
    await at.chain.promise;
    go.read.resolve();
    await settle();
    go.chain.resolve();
    await settle();
    go.write.resolve();
    await cleared;
    await settle();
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
    return { t, download, go };
  }

  it('补存档在下附件时清空：清空不等它；下完重来一遍，清掉之前漏收的不写回来，之后的照补', async () => {
    const { t, download, go } = await downloading();
    const room = await roomId();
    const finish = await clearing(t, { scope: 'session', sessionId: room });
    await finish();
    post('清空之后漏收的');
    go.resolve();
    await settle();
    expect(await heard(room)).toEqual(['清空之后漏收的']);
    expect(download).toHaveBeenCalledTimes(1);
  });

  it('漏收的取好了、等清空做完才写，这时会话删了：删掉的会话不留最后收到的一条', async () => {
    const { t, go } = await downloading();
    const room = await roomId();
    const finish = await clearing(t, { scope: 'session', sessionId: room });
    go.resolve();
    await settle();
    const deleted = t.host.sessionManager.use.deleteSession(room);
    await finish();
    await deleted;
    await settle();
    await t.stop();
    expect(await store.listMetadataKeys(NS)).toEqual([]);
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

  it('这时收到一条，随后掉线漏收一条、又连上：先后不乱', async () => {
    const { before, release } = await start();
    await say('先说的');
    online(false);
    await settle();
    post('后说的');
    online(true);
    await settle();
    release();
    await settle();
    expect(await heard(await roomId())).toEqual([...before, '先说的', '后说的']);
  });

  it('这时收到一条，随后掉线漏收一条、又连上，再收到一条：漏收的夹在中间', async () => {
    const { before, release } = await start();
    await say('先说的');
    online(false);
    await settle();
    post('漏掉的');
    online(true);
    await settle();
    await say('后说的');
    release();
    await settle();
    expect(await heard(await roomId())).toEqual([...before, '先说的', '漏掉的', '后说的']);
  });

  it('这时重载适配器、又收到一条（与清空同一秒），随后掉线漏收一条、又连上：先后不乱', async () => {
    const { t, before, release } = await start();
    await reload(t);
    await say('先说的', { sameSecond: true });
    online(false);
    await settle();
    post('后说的');
    online(true);
    await settle();
    vi.setSystemTime(Date.now() + 1000);
    release();
    await settle();
    expect(await heard(await roomId())).toEqual([...before, '先说的', '后说的']);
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

  it('等着它的时候：别的群照补，再掉线一次也照补；停用适配器不等它', async () => {
    const { t, release } = await start();
    const group = GROUP + 1;
    await say('早', { group });
    for (const missed of ['漏掉的', '又漏掉的']) {
      online(false);
      await settle();
      post(missed, { group });
      online(true);
      await settle();
    }
    expect(await heard(await roomId(String(group)))).toEqual(['早', '漏掉的', '又漏掉的']);
    let done = false;
    const closing = Promise.resolve(t.app.plugins.unload(onebotPlugin.name)).then(() => (done = true));
    await settle();
    expect(done).toBe(true);
    const touched = vi.spyOn(store, 'getMetadata');
    release();
    await closing;
    await settle();
    expect(touched.mock.calls.filter(([ns]) => ns === NS)).toEqual([]);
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

it('等着指令时别处清了全部；清着时又说一句再掉线，清着时、清完后各漏收一条，指令跑完又连上：清着时说的在前，清之前说的与清着时漏收的不回来', async () => {
  const t = await boot({ hold: '/慢指令' });
  await say('早');
  await say('/慢指令');
  await relogin();
  await say('先说的');
  const results: HookContextMap['memory:clear']['results'] = [];
  const held = deferred<void>();
  const cleared = t.host.gateway.use.clearing(undefined, async () => {
    await t.host.hooks.use.run('memory:clear', { scope: 'all', results }, async () => {
      await store.clearAll();
      results.push({ source: 'memory', type: 'context', success: true, message: '' });
      await held.promise;
    });
    return true;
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
  expect(await heard(await roomId())).toEqual(['清着时说的', '清完漏的']);
});

describe('平台的钟比本机慢几秒', () => {
  it('盘上没有记录的群：最后一句之后一秒漏收的照补，更早回滚掉的不补', async () => {
    const first = await boot();
    push(slow(post('回滚掉的')));
    await settle();
    await rollback(await roomId(), '回滚掉的');
    push(slow(post('最后一句')));
    await settle();
    await first.stop();
    await store.deleteMetadata(NS, await roomId());
    slow(post('漏掉的'));
    vi.setSystemTime(Date.now() + 60_000);
    await boot();
    expect(await heard(await roomId())).toEqual(['最后一句', '漏掉的']);
  });

  /** 群里清过历史，之后历史一直取不成；平台给每条的发送时间早 3 秒 */
  async function cleared() {
    const t = await boot();
    await say('早');
    await clearFromWebui(t, await roomId());
    onHistory = () => ({ status: 'failed', retcode: 200, data: null });
    await relogin();
    return t;
  }
  const slow = (frame: Frame) => {
    frame.time = Number(frame.time) - 3;
    return frame;
  };

  it.each([
    ['它自己', false],
    ['它后面又漏收的一条', true],
  ])('清完之后收到的一句，停在%s上（发送时间早于清空）：之后漏收的排在它后面', async (_what, between) => {
    await cleared();
    vi.setSystemTime(Date.now() + (between ? 0 : 2000));
    push(slow(post('先说的')));
    await settle();
    online(false);
    await settle();
    if (between) {
      slow(post('也早于清空的'));
      vi.setSystemTime(Date.now() + 500);
    }
    slow(post('后说的'));
    onHistory = undefined;
    online(true);
    await settle();
    expect(await heard(await roomId())).toEqual(['先说的', '后说的']);
  });

  it('清完之后先漏收一条、连上又收到一条：漏收的在前', async () => {
    await cleared();
    online(false);
    await settle();
    post('漏掉的');
    online(true);
    await say('连上之后说的');
    onHistory = undefined;
    await relogin();
    expect(await heard(await roomId())).toEqual(['漏掉的', '连上之后说的']);
  });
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

it('清过历史、没记过收到过哪些的群：清空之后漏收的照补', async () => {
  const t = await boot();
  await say('早');
  const room = await roomId();
  await clearFromWebui(t, room);
  await t.stop();
  await store.deleteMetadata(NS, room);
  post('离线时说的');
  await boot();
  expect(await heard(room)).toEqual(['离线时说的']);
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
  /** 推来一句 */
  async function sayEarly(text: string) {
    const frame = post(text);
    early(frame);
    push(frame);
    await settle();
  }
  /** 说过「早」，之后代理不在时有一句没能记下 */
  async function missedOne() {
    const t = await boot();
    clock(true);
    await say('早');
    await flush();
    await t.app.plugins.disable(agentPlugin.name);
    await sayEarly('没记下的');
    return { t, room: await roomId() };
  }
  /** 清一次这个群的历史，清理链末尾跑 clear（交给它的 wipe 清掉历史），链抛错的不管；代理回来，再上线一次 */
  async function clearing(
    { app, host }: Awaited<ReturnType<typeof boot>>,
    sessionId: string,
    clear: (wipe: () => Promise<void>) => Promise<void>,
  ) {
    const results: HookContextMap['memory:clear']['results'] = [];
    const wipe = async () => {
      await store.clearSession(sessionId);
      results.push({ source: 'memory', type: 'context', success: true, message: '' });
    };
    await host.sessionManager.use
      .clearing(sessionId, () =>
        host.hooks.use.run('memory:clear', { scope: 'session', sessionId, results }, () => clear(wipe)),
      )
      .catch(() => {});
    await app.plugins.enable(agentPlugin.name);
    await relogin();
  }

  it.each([
    ['/clear', '这个群', GROUP],
    ['/clear all', '别的群', GROUP + 1],
  ])('没能记下的一句之后敲 %s（从%s敲）：再连上时不写回来，点也不停在它前面', async (command, _from, group) => {
    const { t, room } = await missedOne();
    await say('/help', { group: GROUP + 1 });
    await clearFromWebui(t, await roomId(String(group)), command);
    await t.app.plugins.enable(agentPlugin.name);
    await relogin();
    expect(await heard(room)).toEqual([]);
    vi.setSystemTime(Date.now() + 60_000);
    await say('/help');
    await flush();
    expect(await store.getMetadata(NS, room)).toMatchObject({ id: String(nextId) });
  });

  it('没能记下的一句之后清空，历史清掉之后清理链才断：同样不写回来', async () => {
    const { t, room } = await missedOne();
    await clearing(t, room, async wipe => {
      await wipe();
      throw new Error('清理链断了');
    });
    expect(await heard(room)).toEqual([]);
  });

  it('没能记下的一句之后清空没清成：照补', async () => {
    const { t, room } = await missedOne();
    await clearing(t, room, () => Promise.reject(new Error('库连不上')));
    expect(await heard(room)).toEqual(['早', '没记下的']);
  });

  it('没能记下的一句之后清的是别的群：照补', async () => {
    const { t, room } = await missedOne();
    await say('/help', { group: GROUP + 1 });
    await clearFromWebui(t, await roomId(String(GROUP + 1)));
    await relogin();
    expect(await heard(room)).toEqual(['早', '没记下的']);
  });

  it('清着时收到、没能记下的一句：照补，清空之前的那句不补', async () => {
    const { t, room } = await missedOne();
    await clearing(t, room, async wipe => {
      await wipe();
      await sayEarly('清着时说的');
    });
    expect(await heard(room)).toEqual(['清着时说的']);
  });

  it('漏收的照补，记下的时刻不晚于此刻', async () => {
    await ahead();
    online(true);
    await settle();
    const room = await roomId();
    expect(await heard(room)).toEqual(['早', '漏掉的']);
    expect((await store.getHistory(room, 1))[0].timestamp).toBeLessThanOrEqual(Date.now());
  });

  it('补到它之前又收到一条，补的时候已经过了那个发送时间：漏收的不排到后面去', async () => {
    await ahead();
    lag = 150;
    online(true);
    await say('连上之后说的');
    vi.setSystemTime(Date.now() + 4000);
    for (let i = 0; i < 8; i++) await settle();
    expect(await heard(await roomId())).toEqual(['早', '漏掉的', '连上之后说的']);
  });

  it('取回历史之后、写进去之前又收到一条，它不在取回的里面：漏收的仍排在它前面', async () => {
    await ahead();
    lag = 150;
    online(true);
    await settle();
    await say('连上之后说的');
    vi.setSystemTime(Date.now() + 4000);
    for (let i = 0; i < 8; i++) await settle();
    expect(await heard(await roomId())).toEqual(['早', '漏掉的', '连上之后说的']);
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

  it('等着前面的指令时又收到一句，读完历史、写进去之前它才记下：漏收的仍排在它前面', async () => {
    const [slow, read, go] = [deferred<void>(), deferred<void>(), deferred<void>()];
    let armed = false;
    const t = await boot({
      hold: '/慢指令',
      memory: inner => ({
        getFullHistory: async (sessionId: string, limit?: number) => {
          const rows = await inner.getFullHistory(sessionId, limit);
          if (armed) {
            armed = false;
            read.resolve();
            await go.promise;
          }
          return rows;
        },
      }),
    });
    t.host.hooks.use.middleware(INBOUND_PHASE.COMMAND, ({ message }, next) =>
      message.content === '/又一条' ? slow.promise : next(),
    );
    await say('早');
    await say('/慢指令');
    online(false);
    await settle();
    early(post('漏掉的'));
    online(true);
    await settle();
    await say('/又一条', { sameSecond: true });
    await say('接着说的');
    vi.setSystemTime(Date.now() + 1500);
    onHistory = () => {
      armed = true;
      return ok({ messages: [...platformHistory] });
    };
    t.release();
    await read.promise;
    slow.resolve();
    await settle();
    go.resolve();
    await settle();
    expect(await heard(await roomId())).toEqual(['早', '漏掉的', '接着说的']);
  });

  it('清空还没做完时收到一句，掉线又漏收一句：清完记下的在前，漏收的在后', async () => {
    const t = await boot();
    await say('早');
    const go = deferred<void>();
    t.host.hooks.use.middleware('memory:clear', async (_data, next) => {
      await go.promise;
      await next();
    });
    const sessionId = await roomId();
    for (const content of ['/clear', 'y']) {
      void t.host.gateway.use.ingressMessage({ platform: 'webui', userId: 'console', sessionId, content });
      await settle();
    }
    const kept = post('先收到的');
    early(kept);
    push(kept);
    await settle();
    online(false);
    await settle();
    early(post('漏掉的'));
    online(true);
    await settle();
    // 清完的时刻落在平台给这两条的发送时间之间
    vi.setSystemTime(Date.now() + 2000);
    go.resolve();
    await settle();
    expect(await heard(sessionId)).toEqual(['先收到的', '漏掉的']);
  });

  it('漏收的超过 100 条，说没补上的那一条通知不占掉最早一条的位置：仍排在之后收到的前面', async () => {
    await boot();
    await say('早');
    online(false);
    await settle();
    for (const text of ['更早的', '最早补的']) early(post(text));
    onHistory = () => ({ status: 'failed', retcode: 200, data: null });
    await sayEarly('连上之后说的');
    for (let i = 0; i < 99; i++) early(post(`其余${i}`));
    onHistory = undefined;
    await relogin();
    expect((await heard(await roomId())).slice(0, 4)).toEqual(['早', '最早补的', '连上之后说的', '其余0']);
  });

  it('漏收的要排的那一毫秒上已有她的话：往前让一毫秒，不错到后一条的后面去', async () => {
    await ahead();
    const room = await roomId();
    await store.saveMessage(room, { role: 'assistant', content: '她说的', timestamp: Date.now() - 1 });
    lag = 150;
    online(true);
    await say('连上之后说的', { sameSecond: true });
    for (let i = 0; i < 8; i++) await settle();
    expect(await heard(room)).toEqual(['早', '漏掉的', '连上之后说的']);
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

  it('缺口没补完时停用，停用时才交出、记进了历史的一句随后清掉：重载之后不写回来', async () => {
    const first = await boot();
    await say('早');
    await first.stop();
    onHistory = () => ({ status: 'failed', retcode: 200, data: null });
    const t = await boot();
    early(stuck('接着说的'));
    await settle();
    await t.app.plugins.unload(onebotPlugin.name);
    const room = await roomId();
    expect(await heard(room)).toEqual(['早', '接着说的']);
    await clearFromWebui(t, room);
    onHistory = undefined;
    await t.install();
    await t.connect();
    expect(await heard(room)).toEqual([]);
  });
});

it('收到一条带图的、还在下图时掉线漏收一条、又连上：先后不乱', async () => {
  const image = deferred<Response>();
  await boot({ download: () => image.promise });
  await say('早');
  const frame = post('先说的');
  (frame.message as unknown[]).push({ type: 'image', data: { url: 'https://example.invalid/a.png' } });
  push(frame);
  post('后说的');
  await relogin();
  image.resolve(new Response('<图>', { headers: { 'content-type': 'image/png' } }));
  await settle();
  expect(await heard(await roomId())).toEqual(['早', expect.stringContaining('先说的'), '后说的']);
});

describe('重载适配器与没重载一样', () => {
  it('还没补完的缺口，重载之后照补；这期间收到的不重复', async () => {
    const first = await boot();
    await say('早');
    await first.stop();
    post('漏掉的');
    onHistory = () => ({ status: 'failed', retcode: 200, data: null });
    const t = await boot();
    await say('说了一句');
    onHistory = undefined;
    await reload(t);
    expect(await heard(await roomId())).toEqual(['早', '漏掉的', '说了一句']);
  });

  it('重载之前补进来的，实现端之后才把它推来：不再交一次', async () => {
    const first = await boot();
    await say('早');
    await first.stop();
    const late = post('漏掉的');
    const t = await boot();
    await reload(t);
    push(late);
    await settle();
    expect(await heard(await roomId())).toEqual(['早', '漏掉的']);
  });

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

  it('代理不在时说的、之后重载过又敲了一条指令：重启之后照补', async () => {
    const first = await boot({ agent: false });
    await say('有人吗');
    await reload(first);
    await say('/help');
    await first.stop();
    const room = await roomId();
    await seed(room);
    await boot();
    expect(await heard(room)).toEqual(['早', '有人吗']);
  });

  it.each<[string, boolean]>([
    ['排在一条指令后面，停着时才判完', false],
    ['还在判定里，重载之后才判完', true],
  ])('停用时%s的一句，代理不在、没记进历史：之后敲过指令，重启之后照补', async (_what, judging) => {
    const first = await boot({ agent: false, hold: '/慢指令' });
    const judged = deferred<void>();
    // 判下来不回、也没归档
    if (judging) first.host.hooks.use.middleware(INBOUND_PHASE.FLOW, () => judged.promise);
    else await say('/慢指令');
    await say('有人吗');
    await first.app.plugins.unload(onebotPlugin.name);
    first.release();
    await settle();
    await first.install();
    await first.connect();
    judged.resolve();
    await say('/help');
    await first.stop();
    const room = await roomId();
    await seed(room);
    await boot();
    expect(await heard(room)).toEqual(['早', '有人吗']);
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

  it('换了一家记忆、里面是早些时候拷过去的：拷过去之后收到的照补', async () => {
    const t = await boot();
    await say('早');
    const room = await roomId();
    const disk = new App({ logger: silentLogger() });
    stops.push(() => disk.stop());
    await disk.plugins.register(memoryInMemoryPlugin);
    const copy = disk.bind({ services }).services.use.get(memory) as MemoryService;
    for (const { key, data } of await store.listMetadata('sessions')) await copy.saveMetadata('sessions', key, data);
    for (const message of await store.getFullHistory(room, Infinity)) await copy.saveMessage(room, message);
    await say('拷了之后说的');
    store = copy;
    t.retractMemory();
    await settle();
    await t.app.plugins.register(
      definePlugin({ name: 'zz-copy', uses: { provide }, apply: ({ provide }) => void provide.use(memory, copy) }),
    );
    await settle();
    await t.connect();
    expect(await heard(room)).toEqual(['早', '拷了之后说的']);
  });
});

describe('消息存档停着的那一刻到的：它回来时补进来', () => {
  type Booted = Awaited<ReturnType<typeof boot>>;
  const away = ({ app }: Booted) => app.plugins.unload(messageArchivePlugin.name);
  async function back({ app }: Booted) {
    await app.plugins.register(messageArchivePlugin, { debugLogs: false });
    await settle();
  }

  it('没叫她的话、叫她的话都在，排在之后说的前面；敲过的指令不补', async () => {
    const t = await boot({ policy: true });
    await say('早');
    await away(t);
    await say('没叫她');
    await say('/help');
    await say('有人吗', { user: OWNER });
    await back(t);
    await say('之后说的');
    expect(await heard(await roomId())).toEqual(['早', '没叫她', '有人吗', '之后说的']);
    expect(t.lines.filter(line => line.includes('补存档'))).toEqual([]);
  });

  it('一个群补到一半时它停了：不再去补下一个，也不为它们记告警', async () => {
    const t = await boot();
    for (const group of [GROUP, GROUP + 1]) await say('早', { group });
    lag = 100;
    await relogin();
    expect(asked).toHaveLength(1);
    await away(t);
    for (let i = 0; i < 4; i++) await settle();
    expect(asked).toHaveLength(1);
    expect(t.lines).toEqual([]);
  });

  it('它刚回来、还没补完时又说了一句：先后不乱，各一份', async () => {
    const t = await boot({ policy: true });
    await say('早');
    await away(t);
    await say('没叫她');
    lag = 100;
    await t.app.plugins.register(messageArchivePlugin, { debugLogs: false });
    await say('之后说的');
    lag = 0;
    await settle();
    await settle();
    expect(await heard(await roomId())).toEqual(['早', '没叫她', '之后说的']);
  });

  it('到的时候它在，等前面的指令时它停了', async () => {
    const t = await boot({ policy: true, hold: '/慢指令' });
    await say('早');
    await say('/慢指令');
    await say('没叫她');
    await away(t);
    t.release();
    await settle();
    await back(t);
    expect(await heard(await roomId())).toEqual(['早', '没叫她']);
  });

  it('停着时又说了一句，排在指令后面、它回来之后才记下：先后不乱', async () => {
    const t = await boot({ policy: true, hold: '/慢指令' });
    await say('早');
    await away(t);
    await say('没叫她');
    await say('/慢指令');
    await say('再说一句');
    await back(t);
    t.release();
    await settle();
    expect(await heard(await roomId())).toEqual(['早', '没叫她', '再说一句']);
  });

  it('两句都在它停之前收到，前一句判完时它停着、没记下，后一句等到它回来才记下：前一句补在前面', async () => {
    const t = await boot({ hold: '/慢指令' });
    const judged = deferred<void>();
    // 判下来不回、也没归档
    t.host.hooks.use.middleware(INBOUND_PHASE.FLOW, ({ message }, next) =>
      message.content === '前一句' ? judged.promise : next(),
    );
    for (const text of ['早', '/慢指令', '前一句', '后一句']) await say(text);
    await away(t);
    t.release();
    await settle();
    await back(t);
    judged.resolve();
    await settle();
    expect(await heard(await roomId())).toEqual(['早', '前一句', '后一句']);
  });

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

  it('漏收的还没补完、收到过一句，这时它停着又收到一句：回来之后从漏收的补起', async () => {
    const first = await boot();
    await say('早');
    await first.stop();
    post('漏掉的');
    onHistory = () => ({ status: 'failed', retcode: 200, data: null });
    const t = await boot({ policy: true });
    await say('说了一句');
    await away(t);
    await say('没人记的');
    onHistory = undefined;
    await back(t);
    expect(await heard(await roomId())).toEqual(['早', '漏掉的', '说了一句', '没人记的']);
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

  it('owner 的私聊（不经触发判定）里说的', async () => {
    const t = await boot({ policy: true });
    const where = { user: OWNER, isPrivate: true };
    await say('早', where);
    await away(t);
    await say('停着时说的', where);
    await back(t);
    await say('之后说的', where);
    expect(await heard(await roomId(String(OWNER)))).toEqual(['早', '停着时说的', '之后说的']);
  });

  it('它停着时适配器也重载过', async () => {
    const t = await boot({ policy: true });
    await say('早');
    await away(t);
    await say('没叫她');
    await reload(t);
    await back(t);
    expect(await heard(await roomId())).toEqual(['早', '没叫她']);
  });

  it('它停着时说的，适配器也停着的那一刻才判完', async () => {
    const t = await boot({ hold: '/慢指令' });
    await say('早');
    await away(t);
    await say('/慢指令');
    await say('排在指令后面');
    await t.app.plugins.unload(onebotPlugin.name);
    t.release();
    await settle();
    await t.install();
    await t.connect();
    await say('装回之后说的');
    await back(t);
    expect(await heard(await roomId())).toEqual(['早', '排在指令后面', '装回之后说的']);
  });
});
