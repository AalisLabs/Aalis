import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { type ChatResponse, TransientError } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { sessionProtocol } from '../../packages/api-session-protocol/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type App, provide } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import authorityPlugin from '../../packages/plugin-authority/src/index.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionServerPlugin from '../../packages/plugin-session-server/src/index.js';
import type { IncomingMessage, OutgoingMessage } from '../../packages/schema-message/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { provideHome } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { seedRooms } from '../fixtures/rooms.js';
import { client } from '../fixtures/session-client.js';
import { StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { macrotask, pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// /continue（plugin-session-server 登记）：接着做本会话里被打断的最近一轮，做法同界面的「继续」（会话协议的 turn/resume）：续的
// 那一轮的人、平台与类别随被打断的那一轮，不随敲指令的人；指令本身不进这一轮。那一轮里说过话的人与 owner 能用，不看等级；发出者
// 要是恰好一个人。不排队、当场执行。同一份实现，群里、私聊与客户端的会话一样；不新建、不切换会话。
// 经真的网关、指令、权限、agent、会话管理与会话服务，模型是替身：第一次调用断网，这一轮被打断。
// ════════════════════════════════════════════════════════════

const STARTED = '这就接着做';
const DENIED = '只有那一轮里说过话的人和 owner 能接着做';
const NOT_INTERRUPTED = '没有可以接着做的：最近一轮没有被打断，或被打断之后清过消息历史';
const BUSY = '这个会话正在跑，或上一次接着做还没结束';

const SELF = '10000';
const OWNER_QQ = { platform: 'onebot', userId: '99999' };
const A = { platform: 'onebot', userId: '30001' };
const B = { platform: 'onebot', userId: '30002' };
const GROUP = { sessionId: `onebot:${SELF}:group:20001`, sessionType: 'group', groupId: '20001', selfId: SELF };

type Where = Pick<IncomingMessage, 'sessionId' | 'platform' | 'userId' | 'sessionType' | 'groupId' | 'selfId'>;

const apps: App[] = [];
const homes: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** 模型第 n 次调用（从 1 数）断网的有 cuts 里的那几次，别的照常回一句 */
async function boot(cuts: readonly number[] = [1]) {
  const { app } = hostedApp({ owners: [OWNER_QQ] });
  apps.push(app);
  const home = provideHome(app, homes);
  await registerHubs(app);
  const model = new StepModel((_request, n): ChatResponse => {
    if (cuts.includes(n)) throw new TransientError({ i18n: 'test', key: 'k', source: '<断网>' });
    return { content: `回${n}` };
  });
  await app.plugins.register(stepModelPlugin(model));
  await app.plugins.register(memoryInMemoryPlugin);
  await app.plugins.register(messageArchivePlugin, { debugLogs: false });
  await app.plugins.register(gatewayPlugin);
  await app.plugins.register(commandsPlugin);
  app.bind({ provide }).provide.use(storage, memoryStorage(new Map(), home));
  await app.plugins.register(authorityPlugin);
  await app.plugins.register(agentPlugin, { systemPrompt: 'test' });
  const host = app.bind({ agent, events, hooks, gateway, memory, sessionManager, sessionProtocol });
  await seedRooms(host.memory.use, { [GROUP.sessionId]: '群' });
  await app.plugins.register(sessionManagerPlugin, {});
  await app.plugins.register(sessionServerPlugin, {});
  await pluginsSettled(app);
  for (const { name } of [gatewayPlugin, commandsPlugin, authorityPlugin, agentPlugin, sessionServerPlugin])
    expect(app.plugins.getPlugin(name)?.state, `${name} 未激活`).toBe('active');
  const turns: Array<{ turnId: string; inputs: readonly IncomingMessage[]; outcome?: string }> = [];
  host.hooks.use.middleware('agent:turn:before', async (data, next) => {
    turns.push({ turnId: data.turnId, inputs: data.inputs.map(input => input.message) });
    await next();
  });
  host.hooks.use.middleware('agent:turn:after', async (data, next) => {
    const turn = turns.find(t => t.turnId === data.turnId);
    if (turn) turn.outcome = data.outcome;
    await next();
  });
  const outbound: OutgoingMessage[] = [];
  host.events.use.on('outbound:message', message => void outbound.push(message));
  /** 经网关入站一条，等它落定：指令执行完并回了话，或它所在的一轮结束 */
  const say = (where: Where, content: string, extra: Partial<IncomingMessage> = {}) =>
    host.gateway.use.ingressMessage({ content, triggerType: 'immediate', ...where, ...extra });
  const replies = () => outbound.filter(m => m.source === 'command').map(m => m.content);
  return {
    app,
    host,
    model,
    say,
    turns,
    /** owner 在群里敲 /clear，等到问他确认；交回的函数回确认，等这条 /clear 落定、她也空下来 */
    askClear: async () => {
      const before = replies().length;
      const clear = say({ ...GROUP, ...OWNER_QQ }, '/clear');
      await vi.waitFor(() => expect(replies()).toHaveLength(before + 1));
      return async (word: 'y' | 'n') => {
        await say({ ...GROUP, ...OWNER_QQ }, word);
        await clear;
        await host.agent.use.idle(GROUP.sessionId);
        await macrotask();
      };
    },
    sessions: () => host.sessionManager.use.listSessions().map(session => session.id),
    lastTurn: (sessionId: string) => host.sessionManager.use.getSession(sessionId)?.lastTurn,
    replies,
    outcomes: () => turns.map(turn => turn.outcome),
    /** 续的那一轮开出并结束：总共 count 轮都有了结局 */
    untilTurns: (count: number) =>
      vi.waitFor(() => {
        expect(turns).toHaveLength(count);
        expect(turns.every(turn => turn.outcome)).toBe(true);
      }),
  };
}

describe('/continue：群里', () => {
  it('那一轮里说过话的人敲：回一句，续的那一轮随被打断的那一轮的人与平台，指令本身不进这一轮，不新建会话', async () => {
    const s = await boot();
    await s.say({ ...GROUP, ...A }, '<帮我查>');
    expect(s.outcomes()).toEqual(['interrupted']);
    const origin = s.lastTurn(GROUP.sessionId)?.origin;
    expect(origin?.people).toEqual([A]);
    const sessions = s.sessions();

    await s.say({ ...GROUP, ...A }, '/continue');
    expect(s.replies()).toEqual([STARTED]);
    await s.untilTurns(2);
    expect(s.outcomes()).toEqual(['interrupted', 'replied']);
    expect(s.turns[1].inputs).toMatchObject([
      { sessionId: GROUP.sessionId, platform: 'onebot', fromTurn: origin, hostNotice: { kind: 'turn-resume' } },
    ]);
    expect(s.sessions()).toEqual(sessions);
  });

  it('没在那一轮里说过话的人敲：不接着做，说明谁能用；owner 没说过话也能，续的仍算原来那个人的', async () => {
    const s = await boot();
    await s.say({ ...GROUP, ...A }, '<帮我查>');
    await s.say({ ...GROUP, ...B }, '/continue');
    // 别的平台上同号的是另一个人
    await s.say({ ...GROUP, platform: 'webui', userId: A.userId }, '/continue');
    expect(s.replies()).toEqual([DENIED, DENIED]);
    expect(s.lastTurn(GROUP.sessionId)?.outcome).toBe('interrupted');

    await s.say({ ...GROUP, ...OWNER_QQ }, '/continue');
    expect(s.replies()).toEqual([DENIED, DENIED, STARTED]);
    await s.untilTurns(2);
    expect(s.turns[1].inputs[0].fromTurn?.people).toEqual([A]);
  });

  it('注入的 /continue 按它带的名单认：恰好是他一个人的能用，几个人的、没有人的不算任何人', async () => {
    const s = await boot();
    await s.say({ ...GROUP, ...A }, '<帮我查>');
    const injected = { ...GROUP, platform: 'onebot', userId: undefined };
    for (const people of [[A, B], []])
      await s.say(injected, '/continue', { source: 'scheduler', ownerApproved: true, people });
    await s.say({ ...GROUP, ...A }, '/help');
    expect(s.turns).toHaveLength(1);
    await s.say(injected, '/continue', { source: 'scheduler', ownerApproved: true, people: [A] });
    await s.untilTurns(2);
  });
});

describe('/continue：客户端的会话', () => {
  it('客户端照普通的一行发来：回一句、接着做，时间线上写着这一轮是接着做的', async () => {
    const s = await boot();
    const c = client(s.host.sessionProtocol.use);
    await c.init();
    const { id } = await s.host.sessionManager.use.createSession({ name: 'S' });
    const sub = await c.subscribe(id);
    await c.call('turn/send', { sessionId: id, content: '<帮我查>' });
    await s.untilTurns(1);
    await c.call('turn/send', { sessionId: id, content: '/continue' });
    await s.untilTurns(2);
    expect(s.outcomes()).toEqual(['interrupted', 'replied']);
    const notices = () => c.timeline(id, sub).flatMap(item => (item.kind === 'notice' ? [item.text] : []));
    await vi.waitFor(() => expect(notices()).toContain('接着做被打断的那一轮'));
    expect(s.replies()).toEqual([STARTED]);
  });
});

describe('/continue：接不上时说明原因，不开轮', () => {
  it('最近一轮没有被打断', async () => {
    const s = await boot([]);
    await s.say({ ...GROUP, ...A }, '/continue');
    await s.say({ ...GROUP, ...A }, '<帮我查>');
    await s.say({ ...GROUP, ...A }, '/continue');
    expect(s.replies()).toEqual([NOT_INTERRUPTED, NOT_INTERRUPTED]);
    expect(s.outcomes()).toEqual(['replied']);
  });

  it('消息历史清掉了的：没有可以接着做的，会话也不再标着被打断；之后又被打断的一轮照常', async () => {
    const s = await boot([1, 2]);
    const c = client(s.host.sessionProtocol.use);
    await c.init();
    await c.call('sessions/watch', {});
    const pushed = () =>
      c
        .notifications('sessions/changed')
        .flatMap(({ upserts }) => upserts)
        .findLast(({ id }) => id === GROUP.sessionId)?.interrupted;
    /** 现取的列表与推给正看着列表的人的，两处一样 */
    const interrupted = async () => {
      const { sessions } = await c.call('sessions/list', { section: 'rooms' });
      const listed = sessions.find(({ id }) => id === GROUP.sessionId)?.interrupted;
      expect(pushed()).toBe(listed);
      return listed;
    };
    await s.say({ ...GROUP, ...A }, '<帮我查>');
    expect(await interrupted()).toBe(true);
    await (await s.askClear())('y');
    expect(await interrupted()).toBe(false);
    await s.say({ ...GROUP, ...A }, '/continue');
    expect(s.replies().at(-1)).toBe(NOT_INTERRUPTED);
    expect(s.turns).toHaveLength(1);
    await s.say({ ...GROUP, ...A }, '<再查一次>');
    expect(await interrupted()).toBe(true);
    await s.say({ ...GROUP, ...A }, '/continue');
    await s.untilTurns(3);
    expect(s.outcomes()).toEqual(['interrupted', 'interrupted', 'replied']);
  });

  it('不排队：别的一轮在跑时敲，当场回在跑', async () => {
    const s = await boot([]);
    const held = s.model.hold(1);
    const first = s.say({ ...GROUP, ...A }, '<帮我查>');
    await held.entered;
    await s.say({ ...GROUP, ...A }, '/continue');
    expect(s.replies()).toEqual([BUSY]);
    held.release();
    await first;
  });

  it('上一次接着做还在排队时又敲：回正在接着做，只接着做一次', async () => {
    const s = await boot();
    await s.say({ ...GROUP, ...A }, '<帮我查>');
    // 排在它前面的 /clear 等着确认
    const answer = await s.askClear();
    await s.say({ ...GROUP, ...A }, '/continue');
    await s.say({ ...GROUP, ...A }, '/continue');
    expect(s.replies().slice(-2)).toEqual([STARTED, BUSY]);
    await answer('n');
    expect(s.outcomes()).toEqual(['interrupted', 'replied']);
  });
});
