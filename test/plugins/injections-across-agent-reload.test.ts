import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent as agentService } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { webuiServer } from '../../packages/api-webui/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import cronEnginePlugin from '../../packages/plugin-cron-engine/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import schedulerPlugin from '../../packages/plugin-scheduler/src/index.js';
import { type IncomingMessage, WellKnownMetadataKeys } from '../../packages/schema-message/src/index.js';
import { registerAgentStack } from '../fixtures/agent-stack.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { pageHost } from '../fixtures/page-host.js';
import { StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 真的定时任务、网关、agent 与存档：agent 停下（重载、停用、停机）时在跑的一轮被打断，已经发出的宿主注入与人说的话不论在网关里还没交、
// 还是交给了 agent 排在一轮后面，都留在历史里、各一条；它回来之后，排在它那里的几条一起答一轮，由最后那一条开。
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

it('提醒在网关里排在一条还在判的话后面，这时 agent 停用了：记进历史，不往会话里说什么', async () => {
  const h = await setup();
  h.held.release();
  h.say('<等判定>');
  await h.remind();
  await h.app.plugins.disable(agentPlugin.name);
  h.judged.resolve();
  await vi.waitFor(async () => expect(count(await h.history(), REMINDER)).toBe(1));
  expect([h.turns, h.said]).toEqual([[], []]);
});

describe('提醒与人说的两句交给了 agent、排在一轮后面', () => {
  const [ONE, TWO] = ['<后说的>', '<又说的>'];
  /** 在跑一轮，后面排着提醒与两句；逐条处理换成拷贝 */
  async function queued() {
    const h = await setup();
    h.host.hooks.use.middleware('agent:input:before', async (data, next) => {
      data.message = { ...data.message };
      await next();
    });
    h.say('<先说的>');
    await h.held.entered;
    await h.remind();
    h.say(ONE);
    h.say(TWO);
    await quiet();
    return h;
  }
  const counts = (lines: readonly unknown[]) =>
    [REMINDER, ONE, TWO].map(line => lines.filter(each => typeof each === 'string' && each.includes(line)).length);

  it.each<[string, (h: Awaited<ReturnType<typeof setup>>) => Promise<unknown>]>([
    ['agent 重载', async h => h.app.plugins.reload(agentPlugin.name)],
    ['它靠的模型插件重载', async h => h.app.plugins.reload(h.model.providerId)],
  ])('%s：回来之后只开一轮，三条都看得到，历史里各一条', async (_name, restart) => {
    const h = await queued();
    await restart(h);
    await vi.waitFor(() => expect(h.turns).toEqual(['<先说的> interrupted', `${TWO} replied`]));
    await quiet();
    expect(h.turns).toHaveLength(2);
    expect(counts(h.model.requests.at(-1)!.messages.map(({ content }) => content))).toEqual([1, 1, 1]);
    expect(counts(await h.history())).toEqual([1, 1, 1]);
    const rows = await h.host.services.use.get(memory)!.getHistory(h.sessionId, Infinity);
    expect(rows.filter(({ metadata }) => metadata?.[WellKnownMetadataKeys.Arrived])).toEqual([]);
    expect(h.said).toEqual(['<回复>']);
  });

  it('最后一句被逐条处理丢掉了：交回来的里不算它，前面一句照样答', async () => {
    const h = await setup();
    h.host.hooks.use.middleware('agent:input:before', async ({ message }, next) => {
      if (message.content !== TWO) await next();
    });
    h.say('<先说的>');
    await h.held.entered;
    h.say(ONE);
    h.say(TWO);
    await quiet();
    await h.app.plugins.reload(agentPlugin.name);
    await vi.waitFor(() => expect(h.turns).toEqual(['<先说的> interrupted', `${ONE} replied`]));
  });

  it('agent 重载途中会话删了：回来之后不为它开轮', async () => {
    const h = await queued();
    let deleted: Promise<unknown> | undefined;
    // 在跑的一轮被打断、agent 还没回来
    h.host.hooks.use.middleware('agent:turn:after', async (_data, next) => {
      deleted ??= h.host.sessionManager.use.deleteSession(h.sessionId);
      await next();
    });
    await h.app.plugins.reload(agentPlugin.name);
    await deleted;
    await quiet();
    expect(h.turns).toEqual(['<先说的> interrupted']);
  });

  it('再交的那一轮也被打断：不再来，历史里各一条', async () => {
    const h = await queued();
    const again = h.model.hold(2);
    await h.app.plugins.reload(agentPlugin.name);
    await again.entered;
    await h.app.plugins.reload(agentPlugin.name);
    await quiet();
    expect(h.turns).toEqual(['<先说的> interrupted', `${TWO} interrupted`]);
    expect(counts(await h.history())).toEqual([1, 1, 1]);
  });

  it.each<[string, (h: Awaited<ReturnType<typeof setup>>) => Promise<unknown>, number[]]>([
    ['停用了没再回来', async () => {}, [1, 1, 1]],
    ['它回来之前会话删了', async h => h.host.sessionManager.use.deleteSession(h.sessionId), [0, 0, 0]],
  ])('%s：不再开轮，不往会话里说什么', async (name, then, left) => {
    const h = await queued();
    await h.app.plugins.disable(agentPlugin.name);
    await then(h);
    if (name !== '停用了没再回来') await h.app.plugins.enable(agentPlugin.name);
    await quiet();
    expect([h.turns, h.said]).toEqual([['<先说的> interrupted'], []]);
    expect(counts(await h.history())).toEqual(left);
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
});
