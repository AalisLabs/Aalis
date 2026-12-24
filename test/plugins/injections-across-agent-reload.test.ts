import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent as agentService } from '../../packages/api-agent/src/index.js';
import { commands } from '../../packages/api-commands/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import type { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import eventsPlugin from '../../packages/plugin-events/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import hooksPlugin from '../../packages/plugin-hooks/src/index.js';
import schedulerPlugin from '../../packages/plugin-scheduler/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerAgentStack } from '../fixtures/agent-stack.js';
import { hanging } from '../fixtures/clearing.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { pageHost } from '../fixtures/page-host.js';
import { adapterPlugin, roomAddress } from '../fixtures/rooms.js';
import { StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 真的定时任务、网关、agent 与存档：agent 重载（改它的配置）时已经发出的宿主注入与人说的话，不论在网关里还没交、还是交给了 agent 排在
// 一轮后面，回来之后照样答、历史里只有一条，网关在它前后也停下过的一样；整个停机时排着的照样留在历史里。被人连同排队一起停下的不再来。
// ════════════════════════════════════════════════════════════

const stops: Array<() => unknown> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

/** 任务到点的时刻离启动多久 */
const DUE_MS = 150;
const REMINDER = '<提醒大家开会>';

async function setup() {
  const app = new App({ logger: silentLogger() });
  const pages = pageHost();
  stops.push(
    () => app.stop(),
    () => pages.dispose(),
  );
  await registerHubs(app);
  const model = new StepModel(() => ({ content: '<回复>' }));
  const held = model.hold(1);
  await app.plugins.register(stepModelPlugin(model));
  await registerAgentStack(app);
  await app.plugins.register(gatewayPlugin);
  const host = app.bind({ provide, events, hooks, gateway, agent: agentService, services, sessionManager });
  host.provide.use(storage, memoryStorage().service as never);
  host.provide.use(webuiServer, pages.service);
  const { id: sessionId } = await host.sessionManager.use.createSession({ name: '<会话>' });
  /** 会话里结束了的各轮：开轮那句与结局 */
  const turns: string[] = [];
  // 钩子插件重载过的，接着登记在新的一份上
  host.hooks.follow(current => {
    current.middleware('agent:turn:after', async ({ inputs, outcome }, next) => {
      turns.push(`${inputs[0].message.content} ${outcome}`);
      await next();
    });
  });
  const said: string[] = [];
  host.events.use.on('outbound:message', ({ content }) => void said.push(content));
  // 指令相位卡住正文是 <等判定> 的那条，放行之后吞掉
  const judged = deferred();
  host.hooks.use.middleware('inbound:command', async ({ message }, next) => {
    if (message.content !== '<等判定>') return next();
    await judged.promise;
  });
  const send = (message: Partial<IncomingMessage> & { content: string }) =>
    host.gateway.use.ingressMessage({ sessionId, platform: 'webui', ...message });
  const say = (content: string) => void send({ content, userId: 'console' });
  /** 排一个一次性提醒，等到它发出 */
  const remind = async () => {
    const fired = deferred();
    host.events.use.on('scheduler:job:done', () => fired.resolve());
    await app.plugins.register(cronEnginePlugin);
    const runAt = new Date(Date.now() + DUE_MS).toISOString();
    const job = { name: '提醒', content: REMINDER, runAt, sessionId, platform: 'webui' };
    await app.plugins.register(schedulerPlugin, { jobs: [job] });
    await fired.promise;
  };
  // 实例本身：停机之后还读得出
  const store = host.services.use.get(memory)!;
  const history = async () => (await store.getHistory(sessionId, Infinity)).map(message => message.content);
  return { app, host, model, held, turns, said, judged, say, send, remind, sessionId, history };
}

/** 该发生的都发生完 */
const quiet = () => new Promise(resolve => setTimeout(resolve, 30));
const count = (lines: readonly unknown[], line: string) => lines.filter(each => each === line).length;

describe('agent 重载时已经发出的一次性提醒', () => {
  it('在网关里排在一条还在判要不要回的话后面：回来之后开一轮，不往会话里发「没有 agent 服务」', async () => {
    const h = await setup();
    h.held.release();
    h.say('<等判定>');
    await h.remind();
    await h.app.plugins.disable(agentPlugin.name);
    h.judged.resolve();
    await quiet();
    await h.app.plugins.enable(agentPlugin.name);
    await vi.waitFor(() => expect(h.turns).toEqual([`${REMINDER} replied`]));
    expect(h.said).toEqual(['<回复>']);
    expect(count(await h.history(), REMINDER)).toBe(1);
  });

  it('交给了 agent、排在一轮后面：在跑的一轮被打断，提醒回来之后开一轮，历史里只有一条', async () => {
    const h = await setup();
    h.say('<先说的>');
    await h.held.entered;
    await h.remind();
    await h.app.plugins.reload(agentPlugin.name);
    await vi.waitFor(() => expect(h.turns).toEqual(['<先说的> interrupted', `${REMINDER} replied`]));
    expect(count(await h.history(), REMINDER)).toBe(1);
  });
});

type Setup = Awaited<ReturnType<typeof setup>>;

/** 装上指令插件，交回在会话里敲一条指令的函数：从网关进，与人敲的一样 */
const typing = async ({ app, send }: Setup) => {
  await app.plugins.register(commandsPlugin, {});
  const registry = app.bind({ commands }).commands.use as unknown as CommandRegistry;
  registry.setExecutionGuard(async () => ({ ok: true }));
  return (content: string, sessionId?: string) => send({ content, userId: 'console', ...(sessionId && { sessionId }) });
};

/** 界面上清这个会话的消息历史：不经指令，不等前面的话 */
const clearHistory = ({ host, sessionId }: Setup) =>
  host.gateway.use.clearing(sessionId, async () => {
    const data: HookContextMap['memory:clear'] = { scope: 'session', sessionId, results: [] };
    await host.hooks.use.run('memory:clear', data, async () => {
      await host.services.use.get(memory)!.clearSession(sessionId);
      data.results.push({ source: 'memory', type: 'context', success: true, message: '<清了>' });
    });
    return true;
  });

describe('交给了 agent、排在一轮后面的一次性提醒，网关也停下过', () => {
  it.each<[string, (h: Setup) => Promise<unknown>]>([
    [
      '网关先重载，agent 再重载',
      async ({ app }) => {
        await app.plugins.reload(gatewayPlugin.name);
        await app.plugins.reload(agentPlugin.name);
      },
    ],
    [
      '网关停着时 agent 重载',
      async ({ app }) => {
        await app.plugins.disable(gatewayPlugin.name);
        await app.plugins.reload(agentPlugin.name);
        await app.plugins.enable(gatewayPlugin.name);
      },
    ],
    ['两者都靠的钩子插件重载', ({ app }) => app.plugins.reload(hooksPlugin.name) as Promise<boolean>],
    ['两者都靠的事件插件重载', ({ app }) => app.plugins.reload(eventsPlugin.name) as Promise<boolean>],
  ])('%s：都回来之后开一轮，它后面人说的话也一样，历史里各一条', async (_name, restart) => {
    const h = await setup();
    h.say('<先说的>');
    await h.held.entered;
    await h.remind();
    h.say('<后说的>');
    await quiet();
    await restart(h);
    const turns = ['<先说的> interrupted', `${REMINDER} replied`, '<后说的> replied'];
    await vi.waitFor(() => expect(h.turns).toEqual(turns));
    await quiet();
    expect(h.turns).toHaveLength(3);
    const history = await h.history();
    expect([count(history, REMINDER), count(history, '[console]: <后说的>')]).toEqual([1, 1]);
  });

  it('agent 停用着时网关重载：提醒留着，启用之后开一轮；它后面人说的话停用时就回了「没有 agent 服务」，历史里各一条', async () => {
    const h = await setup();
    h.say('<先说的>');
    await h.held.entered;
    await h.remind();
    h.say('<后说的>');
    await quiet();
    await h.app.plugins.disable(agentPlugin.name);
    await quiet();
    expect(h.said).toEqual([expect.stringContaining('没有 agent 服务')]);
    await h.app.plugins.reload(gatewayPlugin.name);
    await h.app.plugins.enable(agentPlugin.name);
    await vi.waitFor(() => expect(h.turns).toEqual(['<先说的> interrupted', `${REMINDER} replied`]));
    await quiet();
    expect(h.turns).toHaveLength(2);
    const history = await h.history();
    expect([count(history, REMINDER), count(history, '[console]: <后说的>')]).toEqual([1, 1]);
  });
});

describe('agent 停下时排在一轮后面的注入', () => {
  /** 后台任务的结束通知，与工具插件发的同形 */
  const NOTICE = '后台任务 bg_1（exec）已完成，用时 3 秒。结果与输出用 background_output 查看。';
  const notice: Partial<IncomingMessage> & { content: string } = {
    content: NOTICE,
    source: 'background-task:bg_1',
    hostNotice: { kind: 'background-task', id: 'bg_1', text: { i18n: 'test', key: 'done', source: '后台任务完成' } },
  };

  it('整个停机：照样留在历史里，排着的人说的话也是，不往会话里说什么', async () => {
    const h = await setup();
    h.say('<先说的>');
    await h.held.entered;
    void h.send(notice);
    h.say('<后说的>');
    await quiet();
    await h.app.stop();
    await quiet();
    expect([h.turns, h.said]).toEqual([['<先说的> interrupted'], []]);
    const history = await h.history();
    expect([count(history, NOTICE), count(history, '[console]: <后说的>')]).toEqual([1, 1]);
  });

  it('排着的里有人说的话：同样回来之后再答，与通知照到的先后，历史里各一条，不回「没有 agent 服务」', async () => {
    const h = await setup();
    h.say('<先说的>');
    await h.held.entered;
    h.say('<后说的>');
    void h.send(notice);
    await quiet();
    await h.app.plugins.reload(agentPlugin.name);
    await vi.waitFor(() => expect(h.turns).toEqual(['<先说的> interrupted', '<后说的> replied', `${NOTICE} replied`]));
    expect(h.said).toEqual(['<回复>', '<回复>']);
    const history = await h.history();
    expect([count(history, '[console]: <后说的>'), count(history, NOTICE)]).toEqual([1, 1]);
  });

  it.each([
    '做完了',
    '还在做、不理会中止信号',
  ])('逐条处理换过一份、那时%s：做完才再处理，历史里只有一条', async when => {
    const h = await setup();
    const processed = deferred();
    if (when === '做完了') processed.resolve();
    let processing = 0;
    let most = 0;
    h.host.hooks.use.middleware('agent:input:before', async (data, next) => {
      if (data.message.source) {
        data.message = { ...data.message };
        most = Math.max(most, ++processing);
        await processed.promise;
        processing--;
      }
      await next();
    });
    h.say('<先说的>');
    await h.held.entered;
    void h.send(notice);
    await quiet();
    await h.app.plugins.reload(agentPlugin.name);
    await quiet();
    processed.resolve();
    await vi.waitFor(() => expect(h.turns).toEqual(['<先说的> interrupted', `${NOTICE} replied`]));
    expect(most).toBe(1);
    expect(count(await h.history(), NOTICE)).toBe(1);
  });

  it('接连重载两次、两次都没轮到：最后开一轮，历史里只有一条', async () => {
    const h = await setup();
    h.say('<先说的>');
    await h.held.entered;
    void h.send({ content: '<先到的通知>', source: 'zz-first' });
    void h.send(notice);
    await quiet();
    // 回来之后先开前一条通知的一轮，停在调模型上，这时再重载
    const second = h.model.hold(2);
    await h.app.plugins.reload(agentPlugin.name);
    await second.entered;
    await h.app.plugins.reload(agentPlugin.name);
    await vi.waitFor(() =>
      expect(h.turns).toEqual(['<先说的> interrupted', '<先到的通知> interrupted', `${NOTICE} replied`]),
    );
    expect(count(await h.history(), NOTICE)).toBe(1);
  });

  it('之前被人连同排队的一起停下了：不再来', async () => {
    const h = await setup();
    h.say('<先说的>');
    await h.held.entered;
    const injected = h.send(notice);
    await quiet();
    h.host.agent.use.abort(h.sessionId, { queued: true });
    await h.app.plugins.reload(agentPlugin.name);
    await injected;
    await quiet();
    expect(h.turns).toEqual(['<先说的> aborted']);
  });

  it('按住的会话（清消息历史期间）里等着交进通道的：agent 回来之后开一轮', async () => {
    const h = await setup();
    h.held.release();
    const cleared = deferred();
    const clearing = h.host.agent.use.clearing([h.sessionId], () => cleared.promise);
    void h.send(notice);
    await quiet();
    const reloading = h.app.plugins.reload(agentPlugin.name);
    await quiet();
    cleared.resolve();
    await Promise.all([clearing, reloading]);
    await vi.waitFor(() => expect(h.turns).toEqual([`${NOTICE} replied`]));
  });
});

describe('agent 停下时排在一轮后面的、人说的话', () => {
  /** 一轮停在调模型上，后面排着 contents 各句 */
  const queued = async (...contents: string[]) => {
    const h = await setup();
    h.say('<先说的>');
    await h.held.entered;
    for (const content of contents) h.say(content);
    await quiet();
    return h;
  };

  it('停用了没再回来：各回一句「没有 agent 服务」，历史里照样各有一条', async () => {
    const h = await queued('<甲>', '<乙>');
    await h.app.plugins.disable(agentPlugin.name);
    await quiet();
    expect(h.turns).toEqual(['<先说的> interrupted']);
    expect(h.said).toEqual(Array(2).fill(expect.stringContaining('没有 agent 服务')));
    const history = await h.history();
    expect([count(history, '[console]: <甲>'), count(history, '[console]: <乙>')]).toEqual([1, 1]);
  });

  it.each([
    ['重载', ['<先说的> interrupted', '<后说的> replied'], ['<回复>', '<指令的回复>']],
    ['停用', ['<先说的> interrupted'], [expect.stringContaining('没有 agent 服务'), '<指令的回复>']],
  ])('后面跟着一条排队的指令，agent %s：前面那句有了下文才执行', async (how, turns, said) => {
    const h = await setup();
    const type = await typing(h);
    h.app
      .bind({ commands })
      .commands.use.command('zz-probe', '探针', { policy: { level: 0, confirm: false } })
      .action(async () => '<指令的回复>');
    h.say('<先说的>');
    await h.held.entered;
    h.say('<后说的>');
    const typed = type('/zz-probe');
    await quiet();
    await (how === '重载' ? h.app.plugins.reload(agentPlugin.name) : h.app.plugins.disable(agentPlugin.name));
    await typed;
    expect([h.turns, h.said]).toEqual([turns, said]);
  });

  it('归档的事件只在再交之后发一次', async () => {
    const h = await queued('<后说的>');
    const archived: string[] = [];
    h.host.events.use.on('inbound:message:archived', ({ incoming }) => void archived.push(incoming.content));
    await h.app.plugins.reload(agentPlugin.name);
    await vi.waitFor(() => expect(h.turns).toEqual(['<先说的> interrupted', '<后说的> replied']));
    await quiet();
    expect(archived).toEqual(['<后说的>']);
  });

  it('会话里新消息打断在跑的一轮：交回来的几句早于重载之后开的每一轮，彼此不打断', async () => {
    const h = await queued('<甲>', '<乙>');
    const second = h.model.hold(2);
    await h.app.plugins.reload(agentPlugin.name, { config: { systemPrompt: 'test', whileBusy: 'interrupt' } });
    await second.entered;
    await quiet();
    second.release();
    await quiet();
    expect(h.turns.join()).not.toContain('aborted');
    expect(JSON.stringify(h.model.requests.at(-1)?.messages)).toMatch(/<甲>.*<乙>/);
  });

  it('逐条处理丢掉了的：不记，也不再来', async () => {
    const h = await setup();
    const judging = deferred();
    h.host.hooks.use.middleware('agent:input:before', async ({ message }, next) => {
      if (message.content !== '<丢掉的>') return next();
      await judging.promise;
    });
    h.say('<先说的>');
    await h.held.entered;
    h.say('<丢掉的>');
    h.say('<后说的>');
    await quiet();
    const reloading = h.app.plugins.reload(agentPlugin.name);
    await quiet();
    judging.resolve();
    await reloading;
    await vi.waitFor(() => expect(h.turns).toEqual(['<先说的> interrupted', '<后说的> replied']));
    expect((await h.history()).join()).not.toContain('<丢掉的>');
  });

  it('停下时没能记进历史：照样再交，再交时归档', async () => {
    const h = await queued('<后说的>');
    const store = h.host.services.use.get(memory)!;
    const save = store.saveMessage.bind(store);
    let failed = 0;
    vi.spyOn(store, 'saveMessage').mockImplementation(async (id, message) => {
      if (String(message.content).includes('<后说的>') && failed++ === 0) throw new Error('<写不进>');
      return save(id, message);
    });
    await h.app.plugins.reload(agentPlugin.name);
    await vi.waitFor(() => expect(h.turns).toEqual(['<先说的> interrupted', '<后说的> replied']));
    expect([failed, count(await h.history(), '[console]: <后说的>')]).toEqual([2, 1]);
  });

  it('群里一到就记下的：再交时补那一条，历史里只有一条', async () => {
    const h = await setup();
    await h.app.plugins.register(adapterPlugin('zz-onebot', { platform: 'onebot' }));
    const { id: room } = h.host.sessionManager.use.openRoom(roomAddress('onebot:10000:group:20001'));
    const speak = (content: string) =>
      void h.send({ content, sessionId: room, platform: 'onebot', userId: '30001', groupId: '20001' });
    speak('<先说的>');
    await h.held.entered;
    speak('<后说的>');
    await quiet();
    await h.app.plugins.reload(agentPlugin.name);
    await vi.waitFor(() => expect(h.turns).toEqual(['<先说的> interrupted', '<后说的> replied']));
    const stored = await h.host.services.use.get(memory)!.getHistory(room, Infinity);
    const mine = stored.filter(({ content }) => String(content).includes('<后说的>'));
    expect(mine.map(({ metadata }) => metadata?.arrived)).toEqual([undefined]);
  });
});

describe('会话清空了消息历史（/clear）：之前到的注入不再来', () => {
  it.each([
    ['别的会话里敲 /clear all：排着的话与提醒都不再来', '/clear all', []],
    ['这个会话里敲 /clear：先等排着的话与提醒回来答完', '/clear', ['<后说的> replied', `${REMINDER} replied`]],
  ])('agent 重载，在跑的一轮还没收尾时清的，等它收尾写完再清，历史里不留清空之前的。%s', async (_name, line, turns) => {
    const h = await setup();
    const type = await typing(h);
    const { id: other } = await h.host.sessionManager.use.createSession({ name: '<别的会话>' });
    const ending = deferred();
    h.host.hooks.use.middleware('agent:turn:after', async (_data, next) => {
      await ending.promise;
      await next();
    });
    h.say('<先说的>');
    await h.held.entered;
    h.say('<后说的>');
    await h.remind();
    const reloading = h.app.plugins.reload(agentPlugin.name);
    await quiet();
    const clearing = type(line, line === '/clear' ? h.sessionId : other);
    await quiet();
    ending.resolve();
    await Promise.all([clearing, reloading]);
    expect(h.said.join()).toMatch(/消息历史(和归档)?已清空/);
    await quiet();
    expect(h.turns).toEqual(['<先说的> interrupted', ...turns]);
    expect(await h.history()).toEqual([]);
  });

  it('agent 重载时，群里一到就记的一句还在往历史里写，这时清全部：等它写完再清', async () => {
    const h = await setup();
    const type = await typing(h);
    await h.app.plugins.register(adapterPlugin('zz-onebot', { platform: 'onebot' }));
    const { id: room } = h.host.sessionManager.use.openRoom(roomAddress('onebot:10000:group:20001'));
    h.host.hooks.use.middleware('inbound:trigger', async ({ message }, next) => {
      if (message.sessionId !== room) await next();
    });
    const store = h.host.services.use.get(memory)!;
    const save = store.saveMessage.bind(store);
    const writing = deferred();
    const go = deferred();
    vi.spyOn(store, 'saveMessage').mockImplementation(async (id, message) => {
      if (id === room) {
        writing.resolve();
        await go.promise;
      }
      return save(id, message);
    });
    void h.send({ content: '<群里的话>', sessionId: room, platform: 'onebot', userId: '30001', groupId: '20001' });
    await writing.promise;
    const reloading = h.app.plugins.reload(agentPlugin.name);
    await quiet();
    const clearing = type('/clear all');
    await quiet();
    go.resolve();
    await Promise.all([clearing, reloading]);
    await quiet();
    expect(await store.getHistory(room, Infinity)).toEqual([]);
  });

  it.each<[string, (h: Setup) => Promise<unknown>]>([
    ['清这个会话', async h => clearHistory(h)],
    ['删这个会话', h => h.host.sessionManager.use.deleteSession(h.sessionId)],
  ])('清全部等着在跑的一轮收尾时 agent 停下，那次没清成；其间又来一次%s：等收尾写完再清，历史里不留', async (_name, again) => {
    const h = await setup();
    const type = await typing(h);
    const { id: other } = await h.host.sessionManager.use.createSession({ name: '<别的会话>' });
    const store = h.host.services.use.get(memory)!;
    vi.spyOn(store, 'clearAll').mockRejectedValue(new Error('<清不成>'));
    const save = store.saveMessage.bind(store);
    const [writing, go] = [deferred(), deferred()];
    h.say('<先说的>');
    await h.held.entered;
    vi.spyOn(store, 'saveMessage').mockImplementation(async (id, message) => {
      if (id === h.sessionId) {
        writing.resolve();
        await go.promise;
      }
      return save(id, message);
    });
    const first = type('/clear all', other);
    await writing.promise;
    const down = h.app.plugins.disable(agentPlugin.name);
    await quiet();
    const second = again(h);
    await quiet();
    go.resolve();
    await Promise.all([first, second, down]);
    await quiet();
    expect(await store.getHistory(h.sessionId, Infinity)).toEqual([]);
  });

  it('agent 停着时清，清到一半它回来、别的会话又经它清全部：两次都清得完，提醒不再来，也不卡住', async () => {
    const h = await setup();
    h.held.release();
    const type = await typing(h);
    const { id: other } = await h.host.sessionManager.use.createSession({ name: '<别的会话>' });
    const vectors = hanging('memory:clear', h.sessionId, 'zz-hanging-memory-clear');
    await vectors.install(h.app);
    await h.app.plugins.disable(agentPlugin.name);
    const injected = h.send({ content: REMINDER, source: 'scheduler' });
    await quiet();
    const clearing = type('/clear');
    await vectors.entered;
    await h.app.plugins.enable(agentPlugin.name);
    await type('/clear all', other);
    await injected;
    vectors.release();
    await clearing;
    await quiet();
    expect(h.turns).toEqual([]);
    expect(await h.history()).toEqual([]);
  });

  it('agent 停着时清，清理链上排在前面的一家还在清时网关重载：清完它回来，提醒不再来', async () => {
    const h = await setup();
    h.held.release();
    const type = await typing(h);
    const first = hanging('memory:clear', h.sessionId);
    await first.install(h.app);
    await h.app.plugins.disable(agentPlugin.name);
    const injected = h.send({ content: REMINDER, source: 'scheduler' });
    await quiet();
    const clearing = type('/clear');
    await first.entered;
    const reloading = h.app.plugins.reload(gatewayPlugin.name);
    await quiet();
    first.release();
    await Promise.all([clearing, reloading, injected]);
    await h.app.plugins.enable(agentPlugin.name);
    await quiet();
    expect(h.turns).toEqual([]);
    expect(await h.history()).toEqual([]);
  });

  it('agent 停着时清，消息历史没清成：它回来，提醒照样开一轮', async () => {
    const h = await setup();
    h.held.release();
    const type = await typing(h);
    vi.spyOn(h.host.services.use.get(memory)!, 'clearSession').mockRejectedValue(new Error('<清不成>'));
    await h.app.plugins.disable(agentPlugin.name);
    void h.send({ content: REMINDER, source: 'scheduler' });
    await quiet();
    await type('/clear');
    await h.app.plugins.enable(agentPlugin.name);
    await vi.waitFor(() => expect(h.turns).toEqual([`${REMINDER} replied`]));
  });

  it('只清图片、不清消息历史：不压着提醒，清到一半 agent 回来当场开轮', async () => {
    const h = await setup();
    h.held.release();
    const type = await typing(h);
    const { id: other } = await h.host.sessionManager.use.createSession({ name: '<别的会话>' });
    const images = hanging('memory:clear', undefined, 'zz-hanging-memory-clear');
    await images.install(h.app);
    await h.app.plugins.disable(agentPlugin.name);
    void h.send({ content: REMINDER, source: 'scheduler' });
    await quiet();
    const clearing = type('/clear all -t image', other);
    await images.entered;
    await h.app.plugins.enable(agentPlugin.name);
    await vi.waitFor(() => expect(h.turns).toEqual([`${REMINDER} replied`]));
    images.release();
    await clearing;
  });
});

it('/clear 清掉了历史、还在停子会话里的一轮：往这个会话补写旧消息的等到整次清空做完，别的会话不等', async () => {
  const h = await setup();
  const type = await typing(h);
  const { sessionManager } = h.host;
  const child = await sessionManager.use.createChildSession(h.sessionId);
  const ending = deferred();
  h.host.hooks.use.middleware('agent:turn:after', async (_data, next) => {
    await ending.promise;
    await next();
  });
  void h.send({ content: '<任务>', source: 'subagent', sessionId: child.id });
  await h.held.entered;
  const clearing = type('/clear');
  const step = vi.fn(async () => {});
  await vi.waitFor(() => expect(sessionManager.use.getSession(h.sessionId)?.historyClearedAt).toBeDefined());
  const writing = sessionManager.use.betweenClears(h.sessionId, step);
  await sessionManager.use.betweenClears(child.id, async () => {});
  await quiet();
  expect(step).not.toHaveBeenCalled();
  ending.resolve();
  await Promise.all([clearing, writing]);
  expect(step).toHaveBeenCalledOnce();
});
