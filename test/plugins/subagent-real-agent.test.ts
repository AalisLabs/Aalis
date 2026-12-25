import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent } from '../../packages/api-agent/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { type HookContextMap, hooks } from '../../packages/api-hooks/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { BACKGROUND_TASK_NOTICE, tools } from '../../packages/api-tools/src/index.js';
import { type App, definePlugin, pluginsService, services } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import archivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import subagentPlugin from '../../packages/plugin-subagent/src/index.js';
import type { IncomingMessage, Message } from '../../packages/schema-message/src/index.js';
import { passingReach } from '../fixtures/reach.js';
import { StepModel, stepModelPlugin } from '../fixtures/step-llm.js';
import { type SubagentHubOptions, startSubagentHub } from '../fixtures/subagent.js';
import { lastSaid } from '../fixtures/turn-input.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// 真的 agent 与网关上，结果通知与空闲通知什么时候交、交不交：订阅的子代理被新来的话打断、或停下之后接着跑排着的话的，那之后收得到；
// 停下就停着的（含停在刚开轮、还没走到本插件的那一刻）不为它们再开一轮。agent 重载时（会话管理重载时 agent 随之重载）攒着，回来再交，
// 不往聊天里发「没有 agent 服务」；被打断的会话不为没做完的结果与空闲通知自己跑起来，owner 叫它接着做、那一轮结束时再交，那时已经做完了的
// 不再说没做完。本插件自己重载、停用了再启用的，攒着的、在跑那一轮的与订的空闲通知照样交，停下的、取走的、清空了的照样不交。
// ════════════════════════════════════════════════════════════

const ROOM = 'onebot:10000:group:20001';
const ROOM_B = 'onebot:10000:group:20002';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 内容里有 holds 之一的那一轮停在模型调用上，直到 release 放行或被中止 */
async function setup({
  config = {},
  holds,
  hubOpts = {},
}: {
  config?: Record<string, unknown>;
  holds: string[];
  hubOpts?: Partial<SubagentHubOptions>;
}) {
  const hub = await startSubagentHub({
    ...hubOpts,
    withoutAgent: true,
    withoutGateway: true,
    doc: { plugins: { [agentPlugin.name]: config } },
    rooms: { [ROOM]: '群', [ROOM_B]: '群二' },
  });
  apps.push(hub.app);
  const { plugins } = hub.app;
  Object.assign(hub.host.services.use.get(tools)!, { getDefinitions: () => [] });

  const gates = new Map(holds.map(mark => [mark, deferred()]));
  const release = (mark: string) => gates.get(mark)?.resolve();
  const model = new StepModel(({ messages }) => {
    const said = JSON.stringify(lastSaid(messages));
    if (said.includes('<出错的活>')) throw new Error('<坏了>');
    if (said.includes('<不用回的活>')) return { content: '' };
    return { content: said.includes('<答别的>') ? '<别的回复>' : '<回复>' };
  });
  const stream = model.chatStream.bind(model);
  Object.assign(model, {
    async *chatStream(request: Parameters<typeof stream>[0]) {
      const said = JSON.stringify(lastSaid(request.messages));
      const gate = holds.find(mark => said.includes(mark));
      const cut = new Promise<void>(resolve => {
        request.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      if (gate) await Promise.race([gates.get(gate)!.promise, cut]);
      yield* stream(request);
    },
  });

  /** 各会话结束了的回合：来源（人说的写「人」）与结局，开轮的那句话 */
  const ended: Array<{ sessionId: string; what: string; text: string }> = [];
  /** 停在本插件外面那一层开轮钩子里的会话 */
  const opening = new Map<string, Promise<void>>();
  const turnsPlugin = (name: string) =>
    definePlugin({
      name,
      uses: { hooks },
      apply({ hooks }) {
        hooks.use.middleware('agent:turn:before', async ({ sessionId }, next) => {
          await opening.get(sessionId);
          await next();
        });
        hooks.use.middleware('agent:turn:after', async ({ sessionId, outcome, inputs }, next) => {
          const [{ message }] = inputs;
          ended.push({ sessionId, what: `${message.source ?? '人'} ${outcome}`, text: String(message.content) });
          await next();
        });
      },
    });
  // 开轮的钩子按插件名排：第一方的技能插件排在子代理插件外面
  for (const plugin of [turnsPlugin('@aalis/plugin-skills'), stepModelPlugin(model), archivePlugin]) {
    await plugins.register(plugin);
  }
  await plugins.register(agentPlugin, config);
  await plugins.register(gatewayPlugin);
  const host = hub.app.bind({ agent, gateway, hooks });
  const outbound: string[] = [];
  hub.host.events.use.on('outbound:message', ({ content }) => void outbound.push(String(content)));

  const say = (sessionId: string, content: string, source?: string) =>
    void host.gateway.use.ingressMessage({
      sessionId,
      platform: 'webui',
      content,
      ...(source ? { source } : { userId: 'console' }),
    });
  const turnsOf = (id: string) => ended.filter(({ sessionId }) => sessionId === id).map(({ what }) => what);
  const textsOf = (id: string) => ended.filter(({ sessionId }) => sessionId === id).map(({ text }) => text);
  /** 会话在跑一轮（本插件看到了） */
  const running = (id: string) =>
    vi.waitFor(async () => {
      const ctx = { sessionId: ROOM, platform: 'onebot', userId: '30001' };
      const { sessions } = await hub.call('session_list', {}, ctx);
      expect(sessions.find((each: { id: string }) => each.id === id)?.state).toBe('busy');
    });
  /** 该发生的都发生完 */
  const quiet = () => new Promise(resolve => setTimeout(resolve, 60));
  const child = (await hub.sm.createChildSession(ROOM, { name: '<子代理>' })).id;
  const subscribe = async (from: string, to: string) => {
    const ctx = { sessionId: from, platform: 'webui', inbound: {}, turnId: 'tx' };
    expect(await hub.call('session_notify_idle', { to }, ctx)).toEqual({ subscribed: true });
  };
  /** 会话 from 在一轮里给 to 传话，不等 */
  const send = (from: string, to: string, message: string) =>
    hub.call('session_send', { to, message }, { sessionId: from, platform: 'webui', inbound: {}, turnId: 'tx' });
  const reload = (name: string) => plugins.reload(name);
  /** 从市场更新本插件：它的模块另起一份（包外的依赖仍是同一份），换进同一个宿主 */
  const update = async () => {
    const subagents = '../../packages/plugin-subagent/src/subagents.js';
    vi.doMock(subagents, () => vi.importActual(`${subagents}?updated`));
    const { default: definition } = await vi.importActual<{ default: typeof subagentPlugin }>(
      '../../packages/plugin-subagent/src/index.js?updated',
    );
    vi.doUnmock(subagents);
    expect(definition, '确是另一份').not.toBe(subagentPlugin);
    expect(await plugins.reload(subagentPlugin.name, { definition })).toBe(true);
  };
  /** 后台页的「全部停止」：先发事件、等监听器做完，再逐个停 */
  const stopAll = async (id: string, below: string[]) => {
    await hub.host.events.use.emit('session:stopping', id, below);
    for (const each of below) host.agent.use.abort(each, { queued: true, reason: '全部停止' });
  };
  return {
    hub,
    host,
    say,
    send,
    release,
    running,
    quiet,
    child,
    subscribe,
    opening,
    turnsOf,
    textsOf,
    outbound,
    reload,
    update,
    stopAll,
  };
}

const NOTICE = '<后台任务做完了>';
/** 子代理的后台任务做完了，注入它的结束通知：与执行器注入的同形 */
const finished = (h: Awaited<ReturnType<typeof setup>>) =>
  void h.host.gateway.use.ingressMessage({
    sessionId: h.child,
    platform: 'webui',
    content: NOTICE,
    source: 'bg:bg_1',
    fromTurn: { platform: 'webui', userId: 'console', people: [{ platform: 'webui', userId: 'console' }] },
    hostNotice: { kind: BACKGROUND_TASK_NOTICE, id: 'bg_1', text: { i18n: 'test', key: 'done', source: '做完了' } },
  });

const IDLE = 'subagent:idle replied';
const RESULT = 'subagent:result replied';

describe('订阅了空闲通知的子代理，自己那一轮停下了又接着跑', () => {
  const cases = [
    ['被新来的话打断', { whileBusy: 'interrupt' }, undefined],
    ['按了停止键，后面排着话', {}, 'subagent:message'],
  ] as const;
  it.each(
    cases.flatMap(([name, ...rest]) => (['先', '后'] as const).map(order => [name, order, ...rest] as const)),
  )('%s，对方%s空闲：接着跑的那一轮之后收到', async (_name, order, config, source) => {
    const h = await setup({ config, holds: ['<长活>', '<对方的活>', '<下一句>'] });
    h.say(ROOM_B, '<对方的活>');
    h.say(h.child, '<长活>');
    await h.running(h.child);
    await h.subscribe(h.child, ROOM_B);
    if (order === '先') {
      h.release('<对方的活>');
      await h.quiet();
    }
    h.say(h.child, '<下一句>', source);
    await h.quiet();
    if (source) h.host.agent.use.abort(h.child, { reason: '停止键' });
    await vi.waitFor(() => expect(h.turnsOf(h.child)).toEqual(['人 aborted']));
    await h.quiet();
    if (order === '后') {
      h.release('<对方的活>');
      await h.quiet();
    }
    expect(h.turnsOf(h.child), '接着跑的一轮还没结束').toEqual(['人 aborted']);
    h.release('<下一句>');
    await h.quiet();
    expect(h.turnsOf(h.child)).toEqual(['人 aborted', `${source ?? '人'} replied`, IDLE]);
  });
});

describe('「全部停止」按在子代理刚开轮、还没走到本插件的那一刻：停下就停着', () => {
  it.each(['空闲通知', '下一级被停下的结果'])('不因为%s再开一轮', async what => {
    const h = await setup({ holds: ['<对方的活>'] });
    const nested = (await h.hub.sm.createChildSession(h.child, { name: '<下一级>' })).id;
    const other = what === '空闲通知' ? ROOM_B : nested;
    h.say(h.child, '<第一轮>');
    await vi.waitFor(() => expect(h.turnsOf(h.child)).toEqual(['人 replied']));
    h.say(other, '<对方的活>');
    await h.running(other);
    if (what === '空闲通知') await h.subscribe(h.child, ROOM_B);
    const gate = deferred();
    h.opening.set(h.child, gate.promise);
    h.say(h.child, '<第二轮>');
    await h.quiet();
    await h.stopAll(ROOM, [h.child, nested]);
    h.release('<对方的活>');
    await h.quiet();
    gate.resolve();
    await h.quiet();
    expect(h.turnsOf(h.child)).toEqual(['人 replied', '人 aborted']);
  });

  it('后面又排了话，那一轮也在刚开轮时停下：两轮都不告诉派它的会话', async () => {
    const h = await setup({ holds: [] });
    const gates = [deferred(), deferred()];
    h.opening.set(h.child, gates[0].promise);
    h.say(h.child, '<第一轮>');
    await h.quiet();
    await h.stopAll(ROOM, [h.child]);
    h.say(h.child, '<第二轮>');
    h.opening.set(h.child, gates[1].promise);
    gates[0].resolve();
    await vi.waitFor(() => expect(h.turnsOf(h.child)).toEqual(['人 aborted']));
    await h.quiet();
    await h.stopAll(ROOM, [h.child]);
    gates[1].resolve();
    await h.quiet();
    expect(h.turnsOf(h.child)).toEqual(['人 aborted', '人 aborted']);
    expect(h.turnsOf(ROOM)).toEqual([]);
  });
});

describe('「全部停止」之后安静：没做完的不再告诉派它们的会话，也不在各级之间说', () => {
  it('在跑的停下，派它的会话与已经答完、闲着等下一级的那一级都不为此开一轮；停下之前做完的照样交', async () => {
    const h = await setup({ holds: ['<下一级的活>', '<长活>', '<父会话的活>'] });
    const nested = (await h.hub.sm.createChildSession(h.child, { name: '<下一级>' })).id;
    const other = (await h.hub.sm.createChildSession(ROOM, { name: '<另一个>' })).id;
    const done = (await h.hub.sm.createChildSession(ROOM, { name: '<做完的>' })).id;
    await h.send(ROOM, h.child, '<子代理的活>');
    await vi.waitFor(() => expect(h.turnsOf(ROOM)).toEqual([RESULT]));
    await h.send(h.child, nested, '<下一级的活>');
    h.say(ROOM, '<父会话的活>');
    await h.running(ROOM);
    await h.send(ROOM, other, '<长活>');
    await h.send(ROOM, done, '<短活>');
    await h.running(nested);
    await h.running(other);
    await vi.waitFor(() => expect(h.turnsOf(done)).toEqual(['subagent:message replied']));
    await h.stopAll(ROOM, [h.child, nested, other, done]);
    await vi.waitFor(() => expect(h.turnsOf(other)).toEqual(['subagent:message aborted']));
    h.release('<父会话的活>');
    await h.quiet();
    expect(h.turnsOf(nested)).toEqual(['subagent:message aborted']);
    expect(h.turnsOf(h.child)).toEqual(['subagent:message replied']);
    expect(h.turnsOf(ROOM)).toEqual([RESULT, '人 replied', RESULT]);
    expect(h.textsOf(ROOM).at(-1)).toContain('<做完的>');
    expect(h.textsOf(ROOM).at(-1)).not.toContain('<另一个>');
  });

  it('停的是中间一级下面的：再上一级派的不受影响，照样告诉它', async () => {
    const h = await setup({ holds: ['<下一级的活>'] });
    const nested = (await h.hub.sm.createChildSession(h.child, { name: '<下一级>' })).id;
    await h.send(ROOM, nested, '<下一级的活>');
    await h.running(nested);
    await h.stopAll(h.child, [nested]);
    await vi.waitFor(() => expect(h.turnsOf(ROOM)).toEqual([RESULT]));
    expect(h.textsOf(ROOM)[0]).toContain('这一轮被停下了');
    expect(h.turnsOf(h.child)).toEqual([]);
  });

  it('停它们的会话自己订了对方空闲：不为它停下来开一轮；订别的会话的照样收到', async () => {
    const h = await setup({ holds: ['<子代理的活>', '<对方的活>'] });
    h.say(ROOM_B, '<对方的活>');
    await h.send(ROOM, h.child, '<子代理的活>');
    await h.running(h.child);
    await h.running(ROOM_B);
    await h.subscribe(ROOM, h.child);
    await h.subscribe(ROOM, ROOM_B);
    await h.stopAll(ROOM, [h.child]);
    await h.quiet();
    expect(h.turnsOf(ROOM)).toEqual([]);
    h.release('<对方的活>');
    await h.quiet();
    expect(h.turnsOf(ROOM)).toEqual([IDLE]);
  });

  /** 子代理派了两个下一级，一个做完了、一个在跑，它自己也在跑；对派它的会话点「全部停止」，本插件在这之前或之后重载过 */
  const stoppedBranch = async (reloaded = '') => {
    const h = await setup({ holds: ['<子代理的活>', '<下一级的活>'] });
    const [done, nested] = await Promise.all(
      ['<做完的>', '<下一级>'].map(async name => (await h.hub.sm.createChildSession(h.child, { name })).id),
    );
    h.say(h.child, '<子代理的活>');
    await h.running(h.child);
    await h.send(h.child, done, '<短活>');
    await h.send(h.child, nested, '<下一级的活>');
    await vi.waitFor(() => expect(h.turnsOf(done)).toEqual(['subagent:message replied']));
    await h.running(nested);
    if (reloaded === '之前') await h.reload(subagentPlugin.name);
    await h.stopAll(ROOM, [h.child, done, nested]);
    if (reloaded === '之后') await h.reload(subagentPlugin.name);
    await h.quiet();
    return h;
  };

  it.each([
    '',
    '之前',
    '之后',
  ])('停下的一级不因为下一级早先做完了自己又跑起来；有人再叫它，那一轮结束时交给它（停下%s本插件重载过）', async reloaded => {
    const h = await stoppedBranch(reloaded);
    expect(h.turnsOf(ROOM)).toEqual([]);
    expect(h.turnsOf(h.child)).toEqual(['人 aborted']);
    h.say(h.child, '<接着做>');
    await h.quiet();
    expect(h.turnsOf(h.child)).toEqual(['人 aborted', '人 replied', RESULT]);
    expect(h.textsOf(h.child).at(-1)).toContain('<做完的>');
    expect(h.textsOf(h.child).at(-1)).not.toContain('<下一级>');
  });

  it.each([
    '还在网关里排着',
    '刚开轮、还没走到本插件',
  ])('停的时候给它的一句%s：开了轮就停，下一级早先做完的照样不交', async when => {
    const gate = deferred();
    const command = definePlugin({
      name: 'zz-command',
      uses: { hooks },
      apply({ hooks }) {
        hooks.use.middleware('inbound:command', async ({ message }, next) => {
          if (message.content === '<慢指令>') await gate.promise;
          else await next();
        });
      },
    });
    const h = await setup({ holds: ['<占着>'], hubOpts: { plugins: [command] } });
    const done = (await h.hub.sm.createChildSession(h.child, { name: '<做完的>' })).id;
    if (when === '还在网关里排着') {
      h.say(h.child, '<占着>');
      await h.running(h.child);
      h.say(h.child, '<慢指令>');
      await h.send(ROOM, h.child, '<后来的话>');
    } else {
      h.opening.set(h.child, gate.promise);
      h.say(h.child, '<后来的话>');
    }
    await h.send(h.child, done, '<短活>');
    await vi.waitFor(() => expect(h.turnsOf(done)).toEqual(['subagent:message replied']));
    await h.stopAll(ROOM, [h.child, done]);
    gate.resolve();
    await h.quiet();
    await h.quiet();
    expect(h.turnsOf(h.child).filter(what => !what.endsWith('aborted'))).toEqual([]);
    h.say(h.child, '<接着做>');
    await h.quiet();
    expect(h.turnsOf(h.child).slice(-2)).toEqual(['人 replied', RESULT]);
  });

  it.each([
    '还在网关的相位里',
    '在网关那里等 agent 回来',
  ])('停的时候说下一级早先做完了的通知%s：不为它开轮，也不叫醒派它的会话；有人再叫它，那一轮结束时交给它', async when => {
    const h = await setup({ holds: ['<子代理的活>'] });
    const done = (await h.hub.sm.createChildSession(h.child, { name: '<做完的>' })).id;
    const gate = deferred();
    h.host.hooks.use.middleware('inbound:command', async ({ message }, next) => {
      if (message.hostNotice) await gate.promise;
      await next();
    });
    await h.send(h.child, done, '<短活>');
    await vi.waitFor(() => expect(h.turnsOf(done)).toEqual(['subagent:message replied']));
    await h.quiet();
    if (when.startsWith('还在')) await h.stopAll(ROOM, [h.child, done]);
    else {
      await h.hub.app.plugins.disable(agentPlugin.name);
      gate.resolve();
      await h.quiet();
      await h.hub.host.events.use.emit('session:stopping', ROOM, [h.child, done]);
      await h.hub.app.plugins.enable(agentPlugin.name);
    }
    gate.resolve();
    await h.quiet();
    expect(h.turnsOf(h.child)).toEqual([]);
    expect(h.turnsOf(ROOM)).toEqual([]);
    h.say(h.child, '<接着做>');
    await h.quiet();
    expect(h.turnsOf(h.child)).toEqual(['人 replied', RESULT]);
    expect(h.textsOf(h.child).at(-1)).toContain('<做完的>');
  });

  describe('停下的子代理自己的后台任务，结束通知在停下之后才轮到它', () => {
    const DONE = 'bg:bg_1 replied';
    /** 测试台的记忆不存聊天记录，这里存下子代理的：交回通知在里面有几条 */
    const keepHistory = (h: Awaited<ReturnType<typeof setup>>) => {
      const kept: Message[] = [];
      Object.assign(h.hub.host.services.use.get(memory)!, {
        saveMessage: async (id: string, message: Message) => void (id === h.child && kept.push(message)),
        getHistory: async (id: string) => (id === h.child ? [...kept] : []),
        getMessagesBySessionRange: async (id: string, from: number, to: number) =>
          kept.filter(({ timestamp }) => id === h.child && timestamp! >= from && timestamp! <= to),
        replaceMessageAt: async (_id: string, at: number, content: string, metadata: Message['metadata']) => {
          const found = kept.findIndex(({ timestamp }) => timestamp === at);
          if (found < 0) return 0;
          kept[found] = { ...kept[found], content, metadata };
          return 1;
        },
      });
      return () => kept.filter(({ content }) => String(content).includes(NOTICE)).length;
    };
    const stops: Array<[string, (h: Awaited<ReturnType<typeof setup>>) => Promise<unknown>]> = [
      ['全部停止', h => h.stopAll(ROOM, [h.child])],
      [
        'subagent_stop',
        h =>
          h.hub.call(
            'subagent_stop',
            { id: h.child },
            { sessionId: ROOM, platform: 'webui', inbound: {}, turnId: 'ty' },
          ),
      ],
    ];

    it.each(
      stops,
    )('那时还在网关的相位里（%s）：不开轮，也不叫醒派它的会话，记进历史一次；之后的照常开轮', async (_name, stop) => {
      const h = await setup({ holds: ['<在做的活>'] });
      const recorded = keepHistory(h);
      const gate = deferred();
      h.host.hooks.use.middleware('inbound:command', async ({ message }, next) => {
        if (message.hostNotice) await gate.promise;
        await next();
      });
      h.say(h.child, '<在做的活>');
      await h.running(h.child);
      finished(h);
      await h.quiet();
      await stop(h);
      await h.quiet();
      gate.resolve();
      await h.quiet();
      expect(h.turnsOf(h.child)).toEqual(['人 aborted']);
      expect(h.turnsOf(ROOM)).toEqual([]);
      expect(recorded()).toBe(1);
      h.say(h.child, '<接着做>');
      await h.quiet();
      finished(h);
      await h.quiet();
      expect(h.turnsOf(h.child)).toEqual(['人 aborted', '人 replied', DONE]);
    });

    it.each([
      '那时 agent 不在，网关留着它',
      '排在 agent 那里，agent 停下时交回网关',
    ])('%s，停下之后 agent 回来：不开轮，也不叫醒派它的会话，记进历史一次', async when => {
      const h = await setup({ holds: ['<在做的活>'] });
      const recorded = keepHistory(h);
      const returned = when.startsWith('排在');
      if (returned) {
        h.say(h.child, '<在做的活>');
        await h.running(h.child);
        finished(h);
        await h.quiet();
      }
      await h.hub.app.plugins.disable(agentPlugin.name);
      if (!returned) finished(h);
      await h.quiet();
      await h.hub.host.events.use.emit('session:stopping', ROOM, [h.child]);
      await h.hub.app.plugins.enable(agentPlugin.name);
      await h.quiet();
      expect(h.turnsOf(h.child)).toEqual(returned ? ['人 interrupted'] : []);
      expect(h.turnsOf(ROOM)).toEqual([]);
      expect(recorded()).toBe(1);
    });

    it('停的时候它刚开轮、还没走到本插件，后面又有人说了话：它不开轮，那句话与之后的通知照常开轮', async () => {
      const h = await setup({ holds: [] });
      const gate = deferred();
      h.opening.set(h.child, gate.promise);
      finished(h);
      await h.quiet();
      await h.stopAll(ROOM, [h.child]);
      h.say(h.child, '<接着做>');
      await h.quiet();
      gate.resolve();
      await h.quiet();
      expect(h.turnsOf(h.child)).toEqual(['人 replied']);
      expect(h.turnsOf(ROOM)).toEqual([RESULT]);
      finished(h);
      await h.quiet();
      expect(h.turnsOf(h.child)).toEqual(['人 replied', DONE]);
    });

    it('先有人又叫它做事、通知才到：照常开轮', async () => {
      const h = await setup({ holds: ['<在做的活>'] });
      h.say(h.child, '<在做的活>');
      await h.running(h.child);
      await h.stopAll(ROOM, [h.child]);
      await h.quiet();
      await h.send(ROOM, h.child, '<接着做>');
      await h.quiet();
      finished(h);
      await h.quiet();
      expect(h.turnsOf(h.child)).toEqual(['人 aborted', 'subagent:message replied', DONE]);
    });

    it.each([
      '做完了',
      '在跑，再启用之后做完',
    ])('停用本插件期间有人又叫它，那一轮再启用时%s：之后的通知照常开轮', async when => {
      const h = await setup({ holds: ['<接着做>'] });
      await h.stopAll(ROOM, [h.child]);
      await h.hub.app.plugins.disable(subagentPlugin.name);
      h.say(h.child, '<接着做>');
      await h.quiet();
      if (when === '做完了') h.release('<接着做>');
      await h.quiet();
      await h.hub.app.plugins.enable(subagentPlugin.name);
      h.release('<接着做>');
      await h.quiet();
      finished(h);
      await h.quiet();
      expect(h.turnsOf(h.child)).toEqual(['人 replied', DONE]);
    });

    it.each([
      '停下之前早就做完了一轮',
      '停下之前早就做完了一轮，停用之前已拦过一条通知',
      '停下的一轮在本插件停着时才收尾',
      '停下的一轮在再启用之后才收尾',
      '停在刚开轮、还没走到本插件的一轮，在再启用之后才收尾',
    ])('停下之后本插件停用过、没人叫过它（%s）：仍不为通知开轮', async when => {
      const slow = deferred();
      const slowAfter = definePlugin({
        name: '@aalis/plugin-a-slow',
        uses: { hooks },
        apply({ hooks }) {
          hooks.use.middleware('agent:turn:after', async (data, next) => {
            if (data.outcome === 'aborted') await slow.promise;
            await next();
          });
        },
      });
      const h = await setup({ holds: ['<在做的活>'], hubOpts: { plugins: [slowAfter] } });
      const before = when.startsWith('停下之前');
      const opening = deferred();
      if (when.includes('刚开轮')) h.opening.set(h.child, opening.promise);
      h.say(h.child, before ? '<短活>' : '<在做的活>');
      if (before) await vi.waitFor(() => expect(h.turnsOf(ROOM)).toEqual([RESULT]));
      else await h.quiet();
      await h.stopAll(ROOM, [h.child]);
      await h.quiet();
      if (when.includes('拦过')) finished(h);
      await h.quiet();
      await h.hub.app.plugins.disable(subagentPlugin.name);
      if (when.includes('停着时')) slow.resolve();
      await h.quiet();
      await h.hub.app.plugins.enable(subagentPlugin.name);
      await h.quiet();
      opening.resolve();
      slow.resolve();
      await h.quiet();
      finished(h);
      await h.quiet();
      expect(h.turnsOf(h.child)).toEqual([before ? '人 replied' : '人 aborted']);
    });

    it.each<[string, Partial<IncomingMessage>]>([
      ['定时任务到点', { source: 'scheduler' }],
      [
        '点「继续」接着做',
        {
          source: 'session-server:resume',
          hostNotice: { kind: 'turn-resume', text: { i18n: 'test', key: 'resume', source: '接着做' } },
        },
      ],
    ])('别的注入照常开轮：%s', async (_name, message) => {
      const h = await setup({ holds: [] });
      await h.stopAll(ROOM, [h.child]);
      void h.host.gateway.use.ingressMessage({ sessionId: h.child, platform: 'webui', content: '<到了>', ...message });
      await h.quiet();
      expect(h.turnsOf(h.child)).toEqual([`${message.source} replied`]);
    });
  });

  it('停下之后删掉的子代理：攒给它的不再交给谁', async () => {
    const h = await stoppedBranch();
    await h.hub.sm.deleteSession(h.child);
    await h.quiet();
    expect(h.turnsOf(ROOM)).toEqual([]);
  });

  it.each([
    ['点了之后又按群里的停止键', true],
    ['点了之后群里那一轮照常说完', false],
  ])('子代理做完了自己的一轮、它给群里传的话在跑，%s：子代理不自己跑起来', async (_name, stop) => {
    const h = await setup({ holds: ['<子代理给群的话>'] });
    await h.send(h.child, ROOM, '<子代理给群的话>');
    await h.running(ROOM);
    await h.stopAll(ROOM, [h.child]);
    if (stop) h.host.agent.use.abort(ROOM, { reason: '停止键' });
    else h.release('<子代理给群的话>');
    await h.quiet();
    expect(h.turnsOf(h.child)).toEqual([]);
    h.say(h.child, '<接着做>');
    await h.quiet();
    expect(h.turnsOf(h.child)).toEqual(['人 replied', ...(stop ? [] : [RESULT])]);
  });

  it('subagent_stop 停下的一样：下一级早先做完的留到有人再叫它', async () => {
    const h = await setup({ holds: ['<子代理的活>'] });
    const done = (await h.hub.sm.createChildSession(h.child, { name: '<做完的>' })).id;
    h.say(h.child, '<子代理的活>');
    await h.running(h.child);
    await h.send(h.child, done, '<短活>');
    await vi.waitFor(() => expect(h.turnsOf(done)).toEqual(['subagent:message replied']));
    const ctx = { sessionId: ROOM, platform: 'webui', inbound: {}, turnId: 'ty' };
    expect(await h.hub.call('subagent_stop', { id: h.child }, ctx)).toMatchObject({ status: 'stopped' });
    await h.quiet();
    expect(h.turnsOf(h.child)).toEqual(['人 aborted']);
    await h.send(ROOM, h.child, '<接着做>');
    await h.quiet();
    expect(h.turnsOf(h.child)).toEqual(['人 aborted', 'subagent:message replied', RESULT]);
  });

  it('本插件停着时开的一轮随它停下、还在收尾，有人又叫它做事、那一轮被按了停止键：照常告诉派它的会话', async () => {
    const slow = deferred();
    let hold = true;
    const slowAfter = definePlugin({
      name: 'zz-slow-after',
      uses: { hooks },
      apply({ hooks }) {
        hooks.use.middleware('agent:turn:after', async (data, next) => {
          await next();
          if (hold && data.outcome === 'aborted') await slow.promise;
        });
      },
    });
    const h = await setup({ holds: ['<第一件>', '<第二件>'], hubOpts: { plugins: [slowAfter] } });
    await h.hub.app.plugins.disable(subagentPlugin.name);
    h.say(h.child, '<第一件>');
    await h.quiet();
    await h.hub.app.plugins.enable(subagentPlugin.name);
    await h.quiet();
    await h.stopAll(ROOM, [h.child]);
    await h.quiet();
    h.say(h.child, '<第二件>');
    await h.quiet();
    hold = false;
    slow.resolve();
    await h.quiet();
    h.host.agent.use.abort(h.child, { reason: '停止键' });
    await h.quiet();
    expect(h.turnsOf(h.child)).toEqual(['人 aborted', '人 aborted']);
    expect(h.turnsOf(ROOM)).toEqual([RESULT]);
  });
});

describe('对工作流的锚会话点「全部停止」：停掉它在跑的运行', () => {
  const owner = { sessionId: ROOM_B, platform: 'webui', userId: 'console', inbound: {}, turnId: 'tw' };
  /** 起一次运行：同层两个节点，名额只有一个 */
  const runs = async (id: string, marks: [string, string]) => {
    const h = await setup({
      holds: marks,
      hubOpts: { reach: passingReach, config: { maxConcurrent: 1 } },
    });
    const node = (name: string, mark: string) => `  - { id: ${name}, type: agent, instruction: "${mark}" }`;
    const yaml = [`id: ${id}`, 'trigger: { type: manual }', 'nodes:', node('a', marks[0]), node('b', marks[1])];
    expect(await h.hub.call('workflow_define', { yaml: yaml.join('\n'), persist: false }, owner)).toMatchObject({
      ok: true,
    });
    const run = h.hub.call('workflow_run', { id }, owner);
    const anchor = await vi.waitFor(() => {
      const found = h.hub.sm.listSessions({ parentId: null }).find(session => session.name === id);
      expect(found?.children).toHaveLength(1);
      return found!;
    });
    await h.quiet();
    return { h, run, anchor };
  };

  it('在跑的节点停下，排着等名额的不接上来，运行记成已取消', async () => {
    const { h, run, anchor } = await runs('zz-sample', ['<甲活>', '<乙活>']);
    const [first] = anchor.children;
    await h.stopAll(anchor.id, [first]);
    expect(await run).toMatchObject({ status: 'cancelled' });
    await h.quiet();
    expect(h.turnsOf(first)).toEqual(['subagent:task aborted']);
    expect(h.hub.sm.getSession(anchor.id)?.children).toEqual([first]);
  });

  it('只停一个节点的子代理时，运行照旧收尾，排着的接上来', async () => {
    const { h, run, anchor } = await runs('zz-sample', ['<甲活>', '<乙活>']);
    const [first] = anchor.children;
    h.host.agent.use.abort(first, { queued: true, reason: '停止键' });
    await h.stopAll(first, []);
    await vi.waitFor(() => expect(h.hub.sm.getSession(anchor.id)?.children).toHaveLength(2));
    h.release('<乙活>');
    expect(await run).toMatchObject({ status: 'failed' });
  });
});

describe('通知已经注入、排在别的话后面：开轮时按那时还攒着的写，一件不剩就不开', () => {
  /** 群里跑完一轮，期间有人又说了一句「<问一句>」；这一轮结束时注入的通知排在它后面，它那一轮停在模型上 */
  const queued = async (during: (h: Awaited<ReturnType<typeof setup>>) => Promise<void>) => {
    const h = await setup({ holds: ['<长活>', '<问一句>', '<甲的活>', '<乙的活>'] });
    h.say(ROOM, '<长活>');
    await h.running(ROOM);
    await during(h);
    h.say(ROOM, '<问一句>');
    await h.quiet();
    h.release('<长活>');
    await vi.waitFor(() => expect(h.turnsOf(ROOM)).toEqual(['人 replied']));
    await h.running(ROOM);
    const finish = async () => {
      h.release('<问一句>');
      await h.quiet();
      return h.turnsOf(ROOM).slice(2);
    };
    return { h, finish };
  };
  const ctx = { sessionId: ROOM, platform: 'webui', inbound: {}, turnId: 'ty' };

  it.each([
    ['<短活>', 'completed', ''],
    ['<短活>', 'completed', '，之后本插件重载过'],
    ['<短活>', 'completed', '，在这之前本插件重载过'],
    ['<出错的活>', 'error', '，在这之前本插件重载过'],
    ['<短活>', 'completed', '，在这之前本插件换过代码'],
  ])('那句话的一轮里用 subagent_wait 取走了%s的结果（%s）%s：不再说一遍', async (work, status, reloaded) => {
    const { h, finish } = await queued(h => h.send(ROOM, h.child, work));
    if (reloaded.includes('换过代码')) await h.update();
    else if (reloaded.includes('之前')) await h.reload(subagentPlugin.name);
    expect(await h.hub.call('subagent_wait', { ids: [h.child] }, ctx)).toMatchObject({ subagents: [{ status }] });
    if (reloaded.includes('之后')) await h.reload(subagentPlugin.name);
    expect(await finish()).toEqual([]);
  });

  /** 子代理先后做 works，做完一件再派下一件；每件的结果都攒着 */
  const inTurn = (...works: string[]) =>
    queued(async h => {
      for (const [i, work] of works.entries()) {
        await h.send(ROOM, h.child, work);
        await vi.waitFor(() => expect(h.turnsOf(h.child)).toHaveLength(i + 1));
      }
    });

  it.each(['', '，本插件重载过'])('子代理做了两次、回复一样%s，取走的是后一次的：先前那一次照样说', async reloaded => {
    const { h, finish } = await inTurn('<短活>', '<短活>');
    if (reloaded) await h.reload(subagentPlugin.name);
    await h.hub.call('subagent_wait', { ids: [h.child] }, ctx);
    expect(await finish()).toEqual([RESULT]);
  });

  it.each([
    ['先前那次回复的不同', ['<短活>', '<答别的>'], '<回复>', '<别的回复>'],
    ['先前那次出错了', ['<出错的活>', '<不用回的活>'], '这一轮出错', '这一轮没有回复'],
  ])('子代理做了两次、%s，本插件重载过，取走的是后一次的：先前那一次照样说', async (_what, works, told, taken) => {
    const { h, finish } = await inTurn(...works);
    await h.reload(subagentPlugin.name);
    await h.hub.call('subagent_wait', { ids: [h.child] }, ctx);
    expect(await finish()).toEqual([RESULT]);
    expect(h.textsOf(ROOM).at(-1)).toContain(told);
    expect(h.textsOf(ROOM).at(-1)).not.toContain(taken);
  });

  it('那句话的一轮随 agent 重载被打断：做完的结果回来之后照样说', async () => {
    const { h } = await queued(h => h.send(ROOM, h.child, '<短活>'));
    await h.reload(agentPlugin.name);
    await vi.waitFor(() => expect(h.turnsOf(ROOM)).toEqual(['人 replied', '人 interrupted', RESULT]));
    expect(h.textsOf(ROOM)[2]).toContain('<回复>');
  });

  it.each([
    ['没做完的结果', '', RESULT],
    ['空闲通知', '', IDLE],
    ['没做完的结果', '，之后本插件重载过', RESULT],
    ['空闲通知', '，之后本插件重载过', IDLE],
  ])('那句话的一轮随 agent 重载被打断：%s先留着，叫它接着做、那一轮结束时再说%s', async (what, reloaded, turn) => {
    const { h } = await queued(async h => {
      if (what === '没做完的结果') {
        await h.send(ROOM, h.child, '<甲的活>');
        await h.running(h.child);
        h.host.agent.use.abort(h.child, { reason: '停止键' });
      } else {
        h.say(ROOM_B, '<甲的活>');
        await h.running(ROOM_B);
        await h.subscribe(ROOM, ROOM_B);
        h.release('<甲的活>');
      }
      await h.quiet();
    });
    await h.reload(agentPlugin.name);
    await h.quiet();
    if (reloaded) await h.reload(subagentPlugin.name);
    await h.quiet();
    expect(h.turnsOf(ROOM)).toEqual(['人 replied', '人 interrupted']);
    h.say(ROOM, '<接着做>');
    await vi.waitFor(() => expect(h.turnsOf(ROOM)).toEqual(['人 replied', '人 interrupted', '人 replied', turn]));
  });

  it.each(['', '，在这之前本插件重载过'])('几份合成的一条只取走了其中一份%s：只说剩下的', async reloaded => {
    let other = '';
    const { h, finish } = await queued(async h => {
      other = (await h.hub.sm.createChildSession(ROOM, { name: '<另一个>' })).id;
      for (const id of [h.child, other]) await h.send(ROOM, id, '<短活>');
      await h.quiet();
    });
    if (reloaded) await h.reload(subagentPlugin.name);
    await h.hub.call('subagent_wait', { ids: [h.child] }, ctx);
    expect(await finish()).toEqual([RESULT]);
    const text = h.textsOf(ROOM).at(-1)!;
    expect(text).toContain('<另一个>');
    expect(text).not.toContain('<子代理>');
  });

  it.each([
    ['subagent_stop', ''],
    ['subagent_delete', ''],
    ['subagent_stop', '，在这之前本插件重载过'],
    ['subagent_delete', '，在这之前本插件重载过'],
  ])('那句话的一轮里 %s 了没做完的子代理%s：不再说它没做完', async (tool, reloaded) => {
    const { h, finish } = await queued(async h => {
      await h.send(ROOM, h.child, '<甲的活>');
      await h.running(h.child);
      h.host.agent.use.abort(h.child, { reason: '停止键' });
      await h.quiet();
    });
    if (reloaded) await h.reload(subagentPlugin.name);
    await h.hub.call(tool, { id: h.child }, ctx);
    expect(await finish()).toEqual([]);
  });

  it('那句话的一轮里把做完了的子代理删掉了：照样按它的名字说', async () => {
    const { h, finish } = await queued(h => h.send(ROOM, h.child, '<短活>'));
    await h.hub.call('subagent_delete', { id: h.child }, ctx);
    expect(await finish()).toEqual([RESULT]);
    expect(h.textsOf(ROOM).at(-1)).toContain(`<子代理>(${h.child})这一轮回复了`);
  });

  it.each(['', '，在这之前本插件重载过'])('订了空闲通知的对方删掉了%s：不说它空闲', async reloaded => {
    const { h, finish } = await queued(async h => {
      h.say(ROOM_B, '<乙的活>');
      await h.running(ROOM_B);
      await h.subscribe(ROOM, ROOM_B);
      h.release('<乙的活>');
      await h.quiet();
    });
    if (reloaded) await h.reload(subagentPlugin.name);
    await h.hub.sm.deleteSession(ROOM_B);
    expect(await finish()).toEqual([]);
  });

  it.each(['', '，在这之前本插件重载过'])('排着的时候对方又跑起来%s：写明现在又在忙', async reloaded => {
    const { h, finish } = await queued(async h => {
      h.say(ROOM_B, '<短活>');
      h.say(h.child, '<甲的活>');
      await h.running(h.child);
      await h.subscribe(ROOM, h.child);
      h.release('<甲的活>');
      await h.quiet();
    });
    if (reloaded) await h.reload(subagentPlugin.name);
    h.say(h.child, '<乙的活>');
    await h.running(h.child);
    expect(await finish()).toEqual([RESULT, IDLE]);
    expect(h.textsOf(ROOM).at(-1)).toContain('现在又在忙');
  });
});

it('订了空闲通知的对方空闲过，等着交时对方正在删、它那一轮还在收尾：不说它空闲，也不出错', async () => {
  const slow = deferred();
  const slowAfter = definePlugin({
    name: 'zz-slow-after',
    uses: { hooks },
    apply({ hooks }) {
      hooks.use.middleware('agent:turn:after', async (data, next) => {
        await next();
        if (data.outcome === 'aborted') await slow.promise;
      });
    },
  });
  const h = await setup({ holds: ['<长活>', '<乙的活>', '<乙的第二件>'], hubOpts: { plugins: [slowAfter] } });
  h.say(ROOM_B, '<乙的活>');
  await h.running(ROOM_B);
  await h.subscribe(ROOM, ROOM_B);
  h.say(ROOM, '<长活>');
  await h.running(ROOM);
  h.release('<乙的活>');
  await vi.waitFor(() => expect(h.turnsOf(ROOM_B)).toEqual(['人 replied']));
  h.say(ROOM_B, '<乙的第二件>');
  await h.running(ROOM_B);
  const deleting = h.hub.sm.deleteSession(ROOM_B);
  await vi.waitFor(() => expect(h.turnsOf(ROOM_B)).toEqual(['人 replied', '人 aborted']));
  h.release('<长活>');
  await h.quiet();
  expect(h.turnsOf(ROOM)).toEqual(['人 replied']);
  // 记忆替身不收正文，存不下的告警不算
  expect(h.hub.warns.filter(line => !line.includes('saveMessage'))).toEqual([]);
  slow.resolve();
  await deleting;
});

it('刚开轮就被新来的话打断、还没走到本插件，这时把子代理停下：之后不再说它被停下', async () => {
  const h = await setup({ config: { whileBusy: 'interrupt' }, holds: [] });
  const gate = deferred();
  h.opening.set(h.child, gate.promise);
  h.say(h.child, '<第一句>');
  await h.quiet();
  h.say(h.child, '<第二句>');
  await h.quiet();
  const stopping = h.hub.call('subagent_stop', { id: h.child }, { sessionId: ROOM });
  gate.resolve();
  expect(await stopping).toMatchObject({ status: 'stopped' });
  await h.quiet();
  expect(h.turnsOf(h.child)).toEqual(['人 aborted']);
  expect(h.turnsOf(ROOM)).toEqual([]);
});

describe('清空会话的消息历史：之前派出的不再为它开一轮', () => {
  type Clearing = Partial<Pick<HookContextMap['memory:clear'], 'scope' | 'types' | 'sessionId'>> & { failed?: boolean };
  /** 清理链，消息历史由默认动作清 */
  const chain = (h: Awaited<ReturnType<typeof setup>>, { failed = false, ...given }: Clearing = {}) => {
    const data: HookContextMap['memory:clear'] = { scope: 'session', sessionId: ROOM, results: [], ...given };
    return h.host.hooks.use.run('memory:clear', data, async () => {
      if (!data.types) data.results.push({ source: 'memory', type: 'context', success: !failed, message: '<清理>' });
    });
  };
  /** 照 /clear 做的：先按住会话，再跑清理链 */
  const clear = (h: Awaited<ReturnType<typeof setup>>, given?: Clearing) =>
    h.host.agent.use.clearing([given?.sessionId ?? ROOM], () => chain(h, given));

  it('子代理还在跑：随会话删掉，不说它被停下了', async () => {
    const h = await setup({ holds: ['<子代理的活>'] });
    await h.send(ROOM, h.child, '<子代理的活>');
    await h.running(h.child);
    await clear(h);
    await h.quiet();
    expect(h.turnsOf(h.child)).toEqual(['subagent:message aborted']);
    expect(h.turnsOf(ROOM)).toEqual([]);
  });

  it('会话在跑一轮，子代理做完了的结果攒着：不再说', async () => {
    const h = await setup({ holds: ['<长活>'] });
    h.say(ROOM, '<长活>');
    await h.running(ROOM);
    await h.send(ROOM, h.child, '<短活>');
    await vi.waitFor(() => expect(h.turnsOf(h.child)).toHaveLength(1));
    await clear(h);
    await h.quiet();
    expect(h.turnsOf(ROOM)).toEqual(['人 aborted']);
  });

  it.each([
    '',
    '，清空之前本插件重载过',
    '，清空之后本插件重载过',
  ])('传给别的群的话还在跑、订了那边空闲%s：那一轮照旧跑完，结果与空闲通知都不交来；之后再传的照样交', async reloaded => {
    const h = await setup({ holds: ['<对方的活>'] });
    await h.send(ROOM, ROOM_B, '<对方的活>');
    await h.running(ROOM_B);
    await h.subscribe(ROOM, ROOM_B);
    if (reloaded.includes('之前')) await h.reload(subagentPlugin.name);
    await clear(h);
    if (reloaded.includes('之后')) await h.reload(subagentPlugin.name);
    h.release('<对方的活>');
    await h.quiet();
    expect(h.turnsOf(ROOM_B)).toEqual(['subagent:message replied']);
    expect(h.turnsOf(ROOM)).toEqual([]);
    await h.send(ROOM, ROOM_B, '<又一件>');
    await vi.waitFor(() => expect(h.turnsOf(ROOM)).toEqual([RESULT]));
  });

  it('通知已经注入、网关留着等 agent 回来：回来也不开', async () => {
    const h = await setup({ holds: ['<长活>', '<问一句>'] });
    h.say(ROOM, '<长活>');
    await h.running(ROOM);
    await h.send(ROOM, ROOM_B, '<短活>');
    h.say(ROOM, '<问一句>');
    await h.quiet();
    h.release('<长活>');
    await vi.waitFor(() => expect(h.turnsOf(ROOM)).toEqual(['人 replied']));
    await h.running(ROOM);
    await h.hub.app.plugins.disable(agentPlugin.name);
    await chain(h);
    await h.hub.app.plugins.enable(agentPlugin.name);
    await h.quiet();
    expect(h.turnsOf(ROOM)).toEqual(['人 replied', '人 interrupted']);
  });

  it.each<[string, Clearing, string[]]>([
    ['清空全部会话', { scope: 'all', sessionId: '<别的会话>' }, []],
    ['清的是别的会话', { sessionId: '<别的会话>' }, [RESULT]],
    ['只清了别的类型', { types: ['vector'] }, [RESULT]],
    ['消息历史没清成', { failed: true }, [RESULT]],
  ])('%s', async (_what, given, turns) => {
    const h = await setup({ holds: ['<对方的活>'] });
    await h.send(ROOM, ROOM_B, '<对方的活>');
    await h.running(ROOM_B);
    await clear(h, given);
    h.release('<对方的活>');
    await vi.waitFor(() => expect(h.turnsOf(ROOM_B)).toEqual(['subagent:message replied']));
    await h.quiet();
    expect(h.turnsOf(ROOM)).toEqual(turns);
  });
});

it('agent 停着时两个会话先后给同一个子代理传话：它回来后各开一轮，结果各交回各的', async () => {
  const h = await setup({ holds: [] });
  const nested = (await h.hub.sm.createChildSession(h.child, { name: '<下一级>' })).id;
  await h.hub.app.plugins.disable(agentPlugin.name);
  await h.send(h.child, nested, '<不用回的活>');
  await h.send(ROOM, nested, '<短活>');
  await h.quiet();
  await h.hub.app.plugins.enable(agentPlugin.name);
  await vi.waitFor(() => expect(h.textsOf(ROOM)).toContainEqual(expect.stringMatching(/<下一级>.*这一轮回复了/s)));
  await vi.waitFor(() => expect(h.textsOf(h.child)).toEqual([expect.stringMatching(/<下一级>.*这一轮没有回复/s)]));
  expect(h.textsOf(ROOM).join('\n')).not.toContain('没有开这一轮');
});

describe('本插件停用、重载', () => {
  const ctx = { sessionId: ROOM, platform: 'webui', inbound: {}, turnId: 'tx' };
  /** 本插件的告警；记忆替身不收正文，存不下的不算 */
  const warned = (h: Awaited<ReturnType<typeof setup>>) => h.hub.warns.filter(line => !line.includes('saveMessage'));
  const restart = (h: Awaited<ReturnType<typeof setup>>, how: string) =>
    how === '重载' ? h.reload(subagentPlugin.name) : h.update();

  it.each([
    '重载',
    '换上新代码',
  ])('派它的会话在跑一轮时%s：攒着的结果、在跑的一轮之后的结果、订的空闲通知照样等它这一轮结束再交，各交一次', async how => {
    const h = await setup({ holds: ['<长活>', '<对方的活>'] });
    h.say(ROOM, '<长活>');
    await h.running(ROOM);
    await h.send(ROOM, h.child, '<短活>');
    await vi.waitFor(() => expect(h.turnsOf(h.child)).toHaveLength(1));
    await h.send(ROOM, ROOM_B, '<对方的活>');
    await h.running(ROOM_B);
    await h.subscribe(ROOM, ROOM_B);
    await restart(h, how);
    h.release('<对方的活>');
    await vi.waitFor(() => expect(h.turnsOf(ROOM_B)).toHaveLength(1));
    await h.quiet();
    expect(h.turnsOf(ROOM)).toEqual([]);
    h.release('<长活>');
    await h.quiet();
    h.say(ROOM, '<再说一句>');
    await h.quiet();
    expect(h.turnsOf(ROOM)).toEqual(['人 replied', RESULT, IDLE, '人 replied']);
    expect(h.textsOf(ROOM)[1]).toContain('<子代理>');
    expect(h.textsOf(ROOM)[1]).toContain('群二');
  });

  it.each([
    ['子代理', '重载', 1],
    ['子代理', '重载', 2],
    ['别的会话', '重载', 1],
    ['子代理', '换上新代码', 1],
    ['别的会话', '换上新代码', 1],
  ])('派给%s的活在跑时%s %i 次：做完了，派它的会话收到一次', async (what, how, times) => {
    const h = await setup({ holds: ['<交的活>'] });
    const to = what === '子代理' ? h.child : ROOM_B;
    await h.send(ROOM, to, '<交的活>');
    await h.running(to);
    for (let i = 0; i < times; i++) {
      await restart(h, how);
      await h.quiet();
    }
    expect(h.turnsOf(ROOM)).toEqual([]);
    h.release('<交的活>');
    await h.quiet();
    expect(h.turnsOf(to)).toEqual(['subagent:message replied']);
    expect(h.turnsOf(ROOM)).toEqual([RESULT]);
    expect(h.textsOf(ROOM)[0]).toContain('这一轮回复了：\n<回复>');
  });

  it('换上的新代码接着用的那份状态长这样：哪一项的形状变了，它的符号名一起换', async () => {
    const h = await setup({ holds: [] });
    const { hosts } = Reflect.get(globalThis, Symbol.for('@aalis/plugin-subagent.store')) as {
      hosts: WeakMap<object, object>;
    };
    const { live: _live, ...shared } = hosts.get(
      h.hub.app.bind({ services }).services.use.get(pluginsService)!,
    ) as Record<string, object>;
    expect(Object.entries(shared).map(([key, value]) => `${key}: ${value.constructor.name}`)).toEqual([
      'held: Set',
      'idleWatch: Set',
      'returning: Set',
      'stilled: Map',
      'outcomes: Map',
      'lastTurns: Map',
      'counts: Map',
      'unseen: Map',
      'recorded: Map',
    ]);
  });

  it.each(['派的活', '人在它的会话里直接说的话'])('%s刚开轮、还没走到本插件时重载：做完了照样交回复', async what => {
    const h = await setup({ holds: [] });
    const gate = deferred();
    h.opening.set(h.child, gate.promise);
    if (what === '派的活') await h.send(ROOM, h.child, '<短活>');
    else h.say(h.child, '<短活>');
    await h.quiet();
    await h.reload(subagentPlugin.name);
    gate.resolve();
    await h.quiet();
    expect(h.turnsOf(h.child)).toHaveLength(1);
    expect(h.turnsOf(ROOM)).toEqual([RESULT]);
    expect(h.textsOf(ROOM)[0]).toContain('这一轮回复了：\n<回复>');
  });

  it('订了空闲的对方在跑时重载：不提前说，它空闲了说一次', async () => {
    const h = await setup({ holds: ['<对方的活>'] });
    h.say(ROOM_B, '<对方的活>');
    await h.running(ROOM_B);
    await h.subscribe(ROOM, ROOM_B);
    await h.reload(subagentPlugin.name);
    await h.quiet();
    expect(h.turnsOf(ROOM)).toEqual([]);
    h.release('<对方的活>');
    await h.quiet();
    expect(h.turnsOf(ROOM)).toEqual([IDLE]);
  });

  it('重载之后再停下在跑的子代理：不说它被停下，也不为订的空闲通知开一轮', async () => {
    const h = await setup({ holds: ['<子代理的活>'] });
    await h.send(ROOM, h.child, '<子代理的活>');
    await h.running(h.child);
    await h.subscribe(ROOM, h.child);
    await h.reload(subagentPlugin.name);
    await h.stopAll(ROOM, [h.child]);
    await h.quiet();
    expect(h.turnsOf(h.child)).toEqual(['subagent:message aborted']);
    expect(h.turnsOf(ROOM)).toEqual([]);
  });

  it.each([
    ['停用前就在跑，停用期间做完', '<派的活>', '怎样结束的没看到'],
    ['停用期间才开轮，也做完了', '<占着>', '怎样结束的没看到'],
    ['停用期间才开轮，再启用之后做完', '<占着>', '这一轮回复了：\n<回复>'],
  ])('派的活%s：停用期间不出告警，派它的会话照常开轮，再启用时交一次', async (when, first, told) => {
    const h = await setup({ holds: ['<占着>', '<派的活>'] });
    if (first === '<占着>') h.say(ROOM_B, '<占着>');
    else await h.send(ROOM, ROOM_B, '<派的活>');
    await h.running(ROOM_B);
    if (first === '<占着>') await h.send(ROOM, ROOM_B, '<派的活>');
    await h.hub.app.plugins.disable(subagentPlugin.name);
    h.release('<占着>');
    await h.quiet();
    const done = ['subagent:message replied'];
    if (first === '<占着>') done.unshift('人 replied');
    if (!when.includes('之后做完')) {
      h.release('<派的活>');
      await vi.waitFor(() => expect(h.turnsOf(ROOM_B)).toEqual(done));
    }
    h.say(ROOM, '<问一句>');
    await h.quiet();
    expect(h.turnsOf(ROOM)).toEqual(['人 replied']);
    await h.hub.app.plugins.enable(subagentPlugin.name);
    await h.quiet();
    h.release('<派的活>');
    await h.quiet();
    expect(h.turnsOf(ROOM_B)).toEqual(done);
    expect(h.turnsOf(ROOM)).toEqual(['人 replied', RESULT]);
    expect(h.textsOf(ROOM)[1]).toContain(told);
    expect(warned(h)).toEqual([]);
  });

  it('停用期间派它的会话删掉、又重新说话：再启用时，之前派的活的结果与订的空闲通知都不来', async () => {
    const h = await setup({ holds: ['<对方的活>'] });
    await h.send(ROOM, ROOM_B, '<对方的活>');
    await h.running(ROOM_B);
    await h.subscribe(ROOM, ROOM_B);
    await h.hub.app.plugins.disable(subagentPlugin.name);
    await h.hub.sm.deleteSession(ROOM);
    await h.hub.sm.ensureSession(ROOM, { name: '群' });
    h.say(ROOM, '<重新说话>');
    await h.quiet();
    await h.hub.app.plugins.enable(subagentPlugin.name);
    h.release('<对方的活>');
    await h.quiet();
    expect(h.turnsOf(ROOM_B)).toEqual(['subagent:message replied']);
    expect(h.turnsOf(ROOM)).toEqual(['人 replied']);
  });

  it('停用期间人在子代理的会话里又说过一轮：再启用后 subagent_wait 报那一轮的，不拿先前那一轮的回复顶替', async () => {
    const h = await setup({ holds: [] });
    await h.send(ROOM, h.child, '<短活>');
    await vi.waitFor(() => expect(h.turnsOf(ROOM)).toEqual([RESULT]));
    await h.hub.app.plugins.disable(subagentPlugin.name);
    h.say(h.child, '<出错的活>');
    await vi.waitFor(() => expect(h.turnsOf(h.child)).toHaveLength(2));
    await h.quiet();
    await h.hub.app.plugins.enable(subagentPlugin.name);
    expect(await h.hub.call('subagent_wait', { ids: [h.child] }, ctx)).toMatchObject({
      subagents: [{ status: 'error', result: null }],
    });
  });

  it('停用期间做完的，再启用后用 subagent_wait 取走了：写明没取到正文，之后不再说一遍', async () => {
    const h = await setup({ holds: ['<子代理的活>', '<长活>'] });
    await h.send(ROOM, h.child, '<子代理的活>');
    await h.running(h.child);
    h.say(ROOM, '<长活>');
    await h.running(ROOM);
    await h.hub.app.plugins.disable(subagentPlugin.name);
    h.release('<子代理的活>');
    await vi.waitFor(() => expect(h.turnsOf(h.child)).toHaveLength(1));
    await h.quiet();
    await h.hub.app.plugins.enable(subagentPlugin.name);
    expect(await h.hub.call('subagent_wait', { ids: [h.child] }, ctx)).toMatchObject({
      subagents: [{ status: 'completed', result: null, reason: expect.stringContaining('session_get_history') }],
    });
    h.release('<长活>');
    await h.quiet();
    expect(h.turnsOf(ROOM)).toEqual(['人 replied']);
  });

  it.each([
    ['subagent_wait', (h: Awaited<ReturnType<typeof setup>>) => ({ ids: [h.child] })],
    ['session_send', (h: Awaited<ReturnType<typeof setup>>) => ({ to: h.child, message: '<又一件>', wait: true })],
  ] as const)('%s 正等着时重载：当场回错误、写明结果之后以通知送来，之后各交一次', async (tool, args) => {
    const h = await setup({ holds: ['<子代理的活>'] });
    await h.send(ROOM, h.child, '<子代理的活>');
    await h.running(h.child);
    const waiting = h.hub.call(tool, args(h), ctx);
    await h.quiet();
    await h.reload(subagentPlugin.name);
    expect(await waiting).toEqual({ error: expect.stringContaining('结果之后以通知送来') });
    h.release('<子代理的活>');
    await h.quiet();
    const count = tool === 'session_send' ? 2 : 1;
    expect(h.turnsOf(h.child)).toEqual(Array(count).fill('subagent:message replied'));
    expect(h.turnsOf(ROOM)).toEqual(Array(count).fill(RESULT));
  });

  it.each([
    ['subagent_wait', (h: Awaited<ReturnType<typeof setup>>) => ({ ids: [h.child] })],
    ['session_send', (h: Awaited<ReturnType<typeof setup>>) => ({ to: h.child, message: '<又一件>', wait: true })],
  ] as const)('%s 正等着时停用：当场回错误，不拿上一轮的结局或「没有开这一轮」顶替', async (tool, args) => {
    const h = await setup({ holds: ['<子代理的活>'] });
    h.say(h.child, '<第一件>');
    await vi.waitFor(() => expect(h.turnsOf(h.child)).toEqual(['人 replied']));
    h.say(h.child, '<子代理的活>');
    await h.running(h.child);
    const ctx = { sessionId: ROOM, platform: 'webui', inbound: {}, turnId: 'tx' };
    const waiting = h.hub.call(tool, args(h), ctx);
    await h.quiet();
    await h.hub.app.plugins.disable(subagentPlugin.name);
    expect(await waiting).toEqual({ error: expect.stringContaining('子代理插件停下了') });
  });

  it.each([
    ['', 'replied'],
    ['停下又', 'aborted'],
  ])('子代理的一轮在开轮时%s重载，后面又排了话、也在开轮时停下：停下的不告诉派它的会话，做完的照样交', async (stopped, first) => {
    const h = await setup({ holds: [] });
    const gates = [deferred(), deferred()];
    h.opening.set(h.child, gates[0].promise);
    h.say(h.child, '<第一轮>');
    await h.quiet();
    if (stopped) await h.stopAll(ROOM, [h.child]);
    await h.reload(subagentPlugin.name);
    h.say(h.child, '<第二轮>', 'subagent:message');
    h.opening.set(h.child, gates[1].promise);
    gates[0].resolve();
    await vi.waitFor(() => expect(h.turnsOf(h.child)).toEqual([`人 ${first}`]));
    await h.quiet();
    await h.stopAll(ROOM, [h.child]);
    gates[1].resolve();
    await h.quiet();
    expect(h.turnsOf(h.child)).toEqual([`人 ${first}`, 'subagent:message aborted']);
    expect(h.turnsOf(ROOM)).toEqual(stopped ? [] : [RESULT]);
  });

  it('subagent_stop 正等它停下时停用：当场回错误，写明停止已经发出', async () => {
    const h = await setup({ holds: [] });
    const gate = deferred();
    h.opening.set(h.child, gate.promise);
    h.say(h.child, '<子代理的活>');
    await h.quiet();
    const stopping = h.hub.call('subagent_stop', { id: h.child }, { sessionId: ROOM });
    await h.quiet();
    await h.hub.app.plugins.disable(subagentPlugin.name);
    expect(await stopping).toEqual({ error: expect.stringContaining('停止已经发出') });
    gate.resolve();
    await vi.waitFor(() => expect(h.turnsOf(h.child)).toEqual(['人 aborted']));
  });

  it('重载时送去的话已经在开轮、还没走到本插件：它跑着时列成在忙', async () => {
    const h = await setup({ holds: ['<子代理的活>'] });
    const gate = deferred();
    h.opening.set(h.child, gate.promise);
    await h.send(ROOM, h.child, '<子代理的活>');
    await h.quiet();
    await h.reload(subagentPlugin.name);
    gate.resolve();
    await h.quiet();
    const { sessions } = await h.hub.call('session_list', {}, { sessionId: ROOM, platform: 'onebot', userId: '30001' });
    expect(sessions.find((each: { id: string }) => each.id === h.child)).toMatchObject({ state: 'busy' });
    h.release('<子代理的活>');
    await vi.waitFor(() => expect(h.turnsOf(h.child)).toEqual(['subagent:message replied']));
  });
});

describe.each([
  ['agent', agentPlugin.name],
  ['会话管理（agent 随之）', sessionManagerPlugin.name],
])('%s重载（改它的配置）', (_what, plugin) => {
  it('派它的会话空闲，在跑的子代理被打断：回来之后交出，订的空闲通知也收到', async () => {
    const h = await setup({ holds: ['<子代理的活>'] });
    await h.send(ROOM, h.child, '<子代理的活>');
    await h.running(h.child);
    await h.subscribe(ROOM, h.child);
    h.outbound.length = 0;
    await h.reload(plugin);
    await vi.waitFor(() => expect(h.turnsOf(ROOM)).toEqual([RESULT, IDLE]));
    expect(h.turnsOf(h.child)).toEqual(['subagent:message interrupted']);
    expect(h.outbound.filter(text => text !== '<回复>')).toEqual([]);
  });

  it.each([
    ['根会话', '还在跑'],
    ['根会话', '已经空闲'],
    ['子代理', '还在跑'],
    ['子代理', '已经空闲'],
  ])('订阅的%s自己也在跑、对方%s：不自己跑起来，叫它接着做、那一轮结束时收到空闲通知', async (who, other) => {
    const h = await setup({ holds: ['<长活>', '<对方的活>'] });
    const id = who === '根会话' ? ROOM : h.child;
    h.say(ROOM_B, '<对方的活>');
    await h.running(ROOM_B);
    h.say(id, '<长活>');
    await h.running(id);
    await h.subscribe(id, ROOM_B);
    if (other === '已经空闲') {
      h.release('<对方的活>');
      await vi.waitFor(() => expect(h.turnsOf(ROOM_B)).toEqual(['人 replied']));
    }
    h.outbound.length = 0;
    await h.reload(plugin);
    await h.quiet();
    expect(h.turnsOf(id)).toEqual(['人 interrupted']);
    expect(h.outbound.filter(text => text !== '<回复>')).toEqual([]);
    h.say(id, '<接着做>');
    await vi.waitFor(() => expect(h.turnsOf(id)).toEqual(['人 interrupted', '人 replied', IDLE]));
  });

  it('派它的会话在跑、子代理做完了的结果攒着：回来之后交出', async () => {
    const h = await setup({ holds: ['<长活>'] });
    h.say(ROOM, '<长活>');
    await h.running(ROOM);
    h.say(h.child, '<子代理的活>');
    await vi.waitFor(() => expect(h.turnsOf(h.child)).toEqual(['人 replied']));
    await h.quiet();
    h.outbound.length = 0;
    await h.reload(plugin);
    await vi.waitFor(() => expect(h.turnsOf(ROOM)).toEqual(['人 interrupted', RESULT]));
    expect(h.outbound.filter(text => text !== '<回复>')).toEqual([]);
  });

  it('派它的子代理刚开轮、还没走到本插件，下一级的结果在等它空闲：回来之后交出', async () => {
    const h = await setup({ holds: [] });
    const nested = (await h.hub.sm.createChildSession(h.child, { name: '<下一级>' })).id;
    const gate = deferred();
    h.opening.set(h.child, gate.promise);
    h.say(h.child, '<长活>');
    h.say(nested, '<下一级的活>');
    await vi.waitFor(() => expect(h.turnsOf(nested)).toEqual(['人 replied']));
    await h.quiet();
    h.outbound.length = 0;
    const reloading = h.reload(plugin);
    h.opening.clear();
    gate.resolve();
    await reloading;
    await vi.waitFor(() => expect(h.turnsOf(h.child)).toEqual(['人 interrupted', RESULT]));
    expect(h.outbound.filter(text => text !== '<回复>')).toEqual([]);
  });

  it.each([
    ['结果', RESULT],
    ['空闲通知', IDLE],
  ])('%s已经注入、在网关里排在一条还在判要不要回的群消息后面：回来之后交出，不往群里发「没有 agent 服务」', async (what, turn) => {
    const judged = deferred();
    const judge = definePlugin({
      name: 'test-trigger',
      uses: { hooks },
      apply({ hooks }) {
        hooks.use.middleware('inbound:trigger', async ({ message }, next) => {
          if (message.content !== '<等判定>') return next();
          await judged.promise;
        });
      },
    });
    const h = await setup({ holds: ['<对方的活>'], hubOpts: { plugins: [judge] } });
    const other = what === '结果' ? h.child : ROOM_B;
    if (what === '结果') await h.send(ROOM, other, '<对方的活>');
    else h.say(other, '<对方的活>');
    await h.running(other);
    if (what === '空闲通知') await h.subscribe(ROOM, other);
    h.say(ROOM, '<等判定>');
    await h.quiet();
    h.release('<对方的活>');
    await h.quiet();
    h.outbound.length = 0;
    await h.hub.app.plugins.disable(plugin);
    judged.resolve();
    await h.quiet();
    await h.hub.app.plugins.enable(plugin);
    await vi.waitFor(() => expect(h.turnsOf(ROOM)).toEqual([turn]));
    expect(h.outbound.filter(text => text !== '<回复>')).toEqual([]);
  });

  it('两轮里各派了一次的子代理，两次都连同派它的会话被打断：只说一次没做完', async () => {
    const h = await setup({ holds: ['<长活>', '<子代理的活>'] });
    for (const turnId of ['t1', 't2']) {
      h.say(ROOM, '<长活>');
      await h.running(ROOM);
      const ctx = { sessionId: ROOM, platform: 'webui', inbound: {}, turnId };
      await h.hub.call('session_send', { to: h.child, message: '<子代理的活>' }, ctx);
      await h.running(h.child);
      await h.reload(plugin);
      await h.quiet();
    }
    h.say(ROOM, '<接着做>');
    await h.quiet();
    await h.quiet();
    expect(h.turnsOf(ROOM)).toEqual(['人 interrupted', '人 interrupted', '人 replied', RESULT]);
    expect(h.textsOf(ROOM)[3].match(/没做完/g)).toHaveLength(1);
  });

  it('子代理与派它的会话一起被打断，owner 叫它接着做、又在它跑着时把它删掉：只说后来的那次', async () => {
    const h = await setup({ holds: ['<长活>', '<子代理的活>'] });
    h.say(ROOM, '<长活>');
    await h.running(ROOM);
    await h.send(ROOM, h.child, '<子代理的活>');
    await h.running(h.child);
    await h.reload(plugin);
    await h.quiet();
    h.say(h.child, '<子代理的活>');
    await h.running(h.child);
    await h.hub.sm.deleteSession(h.child);
    await h.quiet();
    h.say(ROOM, '<接着做>');
    await h.quiet();
    await h.quiet();
    expect(h.turnsOf(ROOM)).toEqual(['人 interrupted', '人 replied', RESULT]);
    expect(h.textsOf(ROOM)[2]).toContain('这一轮被停下了。');
  });
});

describe('会话管理重载、停用', () => {
  /** 会话管理重载，会话表一时读不出（空表），后来读出来了：它自己接着读到的，或又重载了一次（again） */
  const reloadUnreadable = async (h: Awaited<ReturnType<typeof setup>>, again = false) => {
    const table = h.hub.host.services.use.get(memory)!;
    const listing = vi.spyOn(table, 'listMetadata').mockRejectedValue(new Error('<连不上>'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      const reloading = h.reload(sessionManagerPlugin.name);
      await vi.advanceTimersByTimeAsync(15_000);
      await reloading;
      await h.quiet();
      expect(h.hub.sm.getSession(ROOM), '读不出时是空表').toBeUndefined();
      listing.mockRestore();
      if (again) await h.reload(sessionManagerPlugin.name);
      else await vi.advanceTimersByTimeAsync(10_000);
      await vi.waitFor(() => expect(h.hub.sm.getSession(ROOM)).toBeDefined());
    } finally {
      vi.useRealTimers();
    }
  };

  it.each([
    ['', false],
    ['（那时又重载了一次）', true],
  ])('会话表一时读不出、后来读出来了%s，停下的子代理没人叫过：仍不为后台任务的结束通知开轮', async (_name, again) => {
    const h = await setup({ holds: [] });
    h.say(h.child, '<短活>');
    await vi.waitFor(() => expect(h.turnsOf(ROOM)).toEqual([RESULT]));
    await h.stopAll(ROOM, [h.child]);
    await reloadUnreadable(h, again);
    finished(h);
    await h.quiet();
    expect(h.turnsOf(h.child)).toEqual(['人 replied']);
  });

  it.each([
    ['没删过', false],
    ['删过又建回来', true],
  ])('会话表一时读不出、后来读出来了，派它的会话%s：攒着的结果照样交', async (_name, again) => {
    const h = await setup({ holds: ['<长活>'] });
    let { child } = h;
    if (again) {
      await h.hub.sm.deleteSession(ROOM);
      await h.hub.sm.ensureSession(ROOM);
      child = (await h.hub.sm.createChildSession(ROOM, { name: '<子代理>' })).id;
    }
    h.say(ROOM, '<长活>');
    await h.running(ROOM);
    await h.send(ROOM, child, '<短活>');
    await vi.waitFor(() => expect(h.turnsOf(child)).toEqual(['subagent:message replied']));
    await reloadUnreadable(h);
    h.say(ROOM, '<接着做>');
    await h.quiet();
    await h.quiet();
    expect(h.turnsOf(ROOM)).toEqual(['人 interrupted', '人 replied', RESULT]);
  });

  it('在跑的一轮里会话表读不出：不算删过，仍算忙，这一轮结束时照样交攒着的结果', async () => {
    const h = await setup({ holds: ['<长活>'] });
    await h.hub.sm.deleteSession(ROOM);
    await h.hub.sm.ensureSession(ROOM);
    const child = (await h.hub.sm.createChildSession(ROOM, { name: '<子代理>' })).id;
    h.say(ROOM, '<长活>');
    await h.running(ROOM);
    await h.send(ROOM, child, '<短活>');
    await vi.waitFor(() => expect(h.turnsOf(child)).toEqual(['subagent:message replied']));
    vi.spyOn(h.hub.host.services.use.get(sessionManager)!, 'generationOf').mockReturnValue(undefined);
    await h.running(ROOM);
    h.release('<长活>');
    await h.quiet();
    expect(h.turnsOf(ROOM)).toEqual(['人 replied', RESULT]);
  });

  /** 给子代理的一条送达在网关里排在它的一条慢指令后面 */
  const behindCommand = async () => {
    const gate = deferred();
    const command = definePlugin({
      name: 'zz-command',
      uses: { hooks },
      apply({ hooks }) {
        hooks.use.middleware('inbound:command', async ({ message }, next) => {
          if (message.content !== '<慢指令>') return next();
          await gate.promise;
        });
      },
    });
    const h = await setup({ holds: [], hubOpts: { plugins: [command] } });
    h.say(h.child, '<慢指令>');
    await h.quiet();
    await h.send(ROOM, h.child, '<子代理的活>');
    await h.quiet();
    return { h, gate };
  };

  it.each(['subagent_wait', 'subagent_stop'])('不在一轮里的 %s 正等着时停用会话管理：当场回错误', async tool => {
    const { h, gate } = await behindCommand();
    const args = tool === 'subagent_wait' ? { ids: [h.child] } : { id: h.child };
    let answer: unknown;
    const waiting = h.hub.call(tool, args, { sessionId: ROOM }).then(result => (answer = result));
    await h.quiet();
    await h.hub.app.plugins.disable(sessionManagerPlugin.name);
    await h.quiet();
    expect(answer).toEqual({ error: expect.stringContaining('没有会话管理服务') });
    gate.resolve();
    await waiting;
  });
});

describe('派它的会话与子代理一起被打断', () => {
  async function halted() {
    const h = await setup({ holds: ['<长活>', '<子代理的活>'] });
    h.say(ROOM, '<长活>');
    await h.running(ROOM);
    await h.send(ROOM, h.child, '<子代理的活>');
    await h.running(h.child);
    await h.subscribe(ROOM, h.child);
    h.outbound.length = 0;
    await h.reload(agentPlugin.name);
    await h.quiet();
    expect([h.turnsOf(ROOM), h.outbound]).toEqual([['人 interrupted'], []]);
    return h;
  }

  it('不自己跑起来；owner 叫它接着做，那一轮结束时再说子代理没做完', async () => {
    const h = await halted();
    h.say(ROOM, '<接着做>');
    await vi.waitFor(() => expect(h.turnsOf(ROOM)).toEqual(['人 interrupted', '人 replied', RESULT, IDLE]));
    expect(h.textsOf(ROOM)[2]).toContain('被打断了');
  });

  it('owner 先叫子代理接着做、它做完了：只说做完的，不再说没做完', async () => {
    const h = await halted();
    h.say(h.child, '<接着做>');
    await vi.waitFor(() => expect(h.turnsOf(ROOM)).toEqual(['人 interrupted', RESULT, IDLE]));
    expect(h.textsOf(ROOM)[1]).toContain('这一轮回复了');
  });

  it('owner 先叫子代理接着做、它还在跑：说它又接着跑了、它又在忙，不叫人去点「继续」', async () => {
    const h = await halted();
    h.say(h.child, '<子代理的活>');
    await h.running(h.child);
    h.say(ROOM, '<接着做>');
    await vi.waitFor(() => expect(h.turnsOf(ROOM)).toEqual(['人 interrupted', '人 replied', RESULT, IDLE]));
    expect(h.textsOf(ROOM)[2]).toContain('没做完。之后它又接着跑了');
    expect(h.textsOf(ROOM)[2]).not.toContain('「继续」');
    expect(h.textsOf(ROOM)[3]).toContain('空闲下来过，现在又在忙');
  });

  it.each([
    ['停下', 'subagent_stop'],
    ['删掉', 'subagent_delete'],
  ])('派它的会话接着做时自己把它%s了：不再说它没做完', async (_what, tool) => {
    const h = await halted();
    h.say(ROOM, '<长活>');
    await h.running(ROOM);
    await h.send(ROOM, h.child, '<子代理的活>');
    await h.running(h.child);
    await h.hub.call(tool, { id: h.child }, { sessionId: ROOM, platform: 'webui', inbound: {}, turnId: 'tx' });
    h.release('<长活>');
    await h.quiet();
    expect(h.turnsOf(ROOM).filter(what => what === RESULT)).toEqual([]);
  });

  it.each([
    'subagent_stop',
    'subagent_delete',
  ])('越级派给孙辈的活也没做完，派它的会话接着做时 %s 了那一支：不再说', async tool => {
    const h = await setup({ holds: ['<长活>', '<孙辈的活>'] });
    const nested = (await h.hub.sm.createChildSession(h.child, { name: '<孙辈>' })).id;
    h.say(ROOM, '<长活>');
    await h.running(ROOM);
    await h.send(ROOM, nested, '<孙辈的活>');
    await h.running(nested);
    await h.reload(agentPlugin.name);
    await h.quiet();
    h.say(ROOM, '<长活>');
    await h.running(ROOM);
    await h.hub.call(tool, { id: h.child }, { sessionId: ROOM, platform: 'webui', inbound: {}, turnId: 'tx' });
    h.release('<长活>');
    await h.quiet();
    expect(h.turnsOf(ROOM)).toEqual(['人 interrupted', '人 replied']);
  });

  it('子代理也攒着下一级没做完的，派它的会话把它停下、又叫它做别的：不再告诉它下一级没做完', async () => {
    const h = await setup({ holds: ['<长活>', '<子代理的活>', '<下一级的活>'] });
    const nested = (await h.hub.sm.createChildSession(h.child, { name: '<下一级>' })).id;
    h.say(ROOM, '<长活>');
    await h.running(ROOM);
    await h.send(ROOM, h.child, '<子代理的活>');
    await h.running(h.child);
    await h.send(h.child, nested, '<下一级的活>');
    await h.running(nested);
    await h.reload(agentPlugin.name);
    await h.quiet();
    h.say(ROOM, '<长活>');
    await h.running(ROOM);
    const ctx = { sessionId: ROOM, platform: 'webui', inbound: {}, turnId: 'tx' };
    await h.hub.call('subagent_stop', { id: h.child }, ctx);
    await h.send(ROOM, h.child, '<别的活>');
    await h.quiet();
    expect(h.textsOf(h.child)).toHaveLength(2);
    expect(h.textsOf(h.child)[1]).toContain('<别的活>');
  });

  it('子代理删掉了：写明会话已删，不叫人去它那里点「继续」', async () => {
    const h = await halted();
    await h.hub.sm.deleteSession(h.child);
    h.say(ROOM, '<接着做>');
    await vi.waitFor(() => expect(h.turnsOf(ROOM)).toEqual(['人 interrupted', '人 replied', RESULT]));
    expect(h.textsOf(ROOM)[2]).toContain('没做完，会话已删');
    expect(h.textsOf(ROOM)[2]).not.toContain('继续');
  });
});

it.each([
  ['子代理，它的结果通知排在前面', [RESULT]],
  ['别的会话，空闲通知就是第一条', []],
])('空闲通知还没开轮，对方正在删（对方是%s）：不发', async (which, others) => {
  const h = await setup({ holds: ['<对方的活>'] });
  const other = which.startsWith('子代理') ? h.child : ROOM_B;
  h.say(other, '<对方的活>');
  await h.running(other);
  await h.subscribe(ROOM, other);
  const [room, closing] = [deferred(), deferred()];
  h.opening.set(ROOM, room.promise);
  h.release('<对方的活>');
  await h.quiet();
  h.opening.set(other, closing.promise);
  h.say(other, '<下一句>');
  await h.quiet();
  const deleted = h.hub.sm.deleteSession(other);
  await h.quiet();
  h.outbound.length = 0;
  room.resolve();
  await h.quiet();
  expect(h.turnsOf(ROOM)).toEqual(others);
  expect(h.outbound, '没开的那一轮不往聊天里报错').toEqual(others.map(() => '<回复>'));
  expect(h.hub.warns.filter(line => !line.includes('saveMessage'))).toEqual([]);
  closing.resolve();
  await deleted;
});

it('同一轮里给别的会话先后传两件事，第一件被停下、第二件做完：两件的结果都交', async () => {
  const h = await setup({ holds: ['<长活>', '<第一件>'] });
  h.say(ROOM, '<长活>');
  await h.running(ROOM);
  await h.send(ROOM, ROOM_B, '<第一件>');
  await h.running(ROOM_B);
  await h.send(ROOM, ROOM_B, '<第二件>');
  h.host.agent.use.abort(ROOM_B, { reason: '停止键' });
  await vi.waitFor(() => expect(h.turnsOf(ROOM_B)).toEqual(['subagent:message aborted', 'subagent:message replied']));
  h.release('<长活>');
  await vi.waitFor(() => expect(h.turnsOf(ROOM)).toEqual(['人 replied', RESULT]));
  expect(h.textsOf(ROOM)[1]).toContain('这一轮被停下了');
  expect(h.textsOf(ROOM)[1]).toContain('这一轮回复了');
});

it('给别的会话传的话被打断、owner 已经叫它接着做完了：说它又接着跑了，不叫人去点「继续」', async () => {
  const h = await setup({ holds: ['<长活>', '<对方的活>'] });
  h.say(ROOM, '<长活>');
  await h.running(ROOM);
  await h.send(ROOM, ROOM_B, '<对方的活>');
  await h.running(ROOM_B);
  await h.reload(agentPlugin.name);
  await h.quiet();
  h.say(ROOM_B, '<接着做>');
  await vi.waitFor(() => expect(h.turnsOf(ROOM_B)).toEqual(['subagent:message interrupted', '人 replied']));
  h.say(ROOM, '<接着做>');
  await vi.waitFor(() => expect(h.turnsOf(ROOM)).toEqual(['人 interrupted', '人 replied', RESULT]));
  expect(h.textsOf(ROOM)[2]).toContain('没做完。之后它又接着跑了');
  expect(h.textsOf(ROOM)[2]).not.toContain('「继续」');
});

it('自己把子代理删掉了：直接传给它下一级的话也不再说没做完', async () => {
  const h = await setup({ holds: ['<长活>', '<下一级的活>'] });
  const nested = (await h.hub.sm.createChildSession(h.child, { name: '<下一级>' })).id;
  h.say(ROOM, '<长活>');
  await h.running(ROOM);
  await h.send(ROOM, nested, '<下一级的活>');
  await h.running(nested);
  const ctx = { sessionId: ROOM, platform: 'webui', inbound: {}, turnId: 'tx' };
  expect(await h.hub.call('subagent_delete', { id: h.child }, ctx)).toMatchObject({ deleted: true });
  h.release('<长活>');
  await h.quiet();
  expect(h.turnsOf(nested)).toEqual(['subagent:message aborted']);
  expect(h.turnsOf(ROOM)).toEqual(['人 replied']);
});

it('同一个会话对同一个目标订了两次：只收到一次', async () => {
  const h = await setup({ holds: ['<对方的活>'] });
  h.say(ROOM_B, '<对方的活>');
  await h.running(ROOM_B);
  await h.subscribe(ROOM, ROOM_B);
  await h.subscribe(ROOM, ROOM_B);
  h.release('<对方的活>');
  await h.quiet();
  expect(h.turnsOf(ROOM)).toEqual([IDLE]);
});

it('结果已经注入、排在一条还在判的群消息后面时网关重载：照样交到', async () => {
  const judged = deferred();
  const judge = definePlugin({
    name: 'test-trigger',
    uses: { hooks },
    apply({ hooks }) {
      hooks.use.middleware('inbound:trigger', async ({ message }, next) => {
        if (message.content !== '<等判定>') return next();
        await judged.promise;
      });
    },
  });
  const h = await setup({ holds: ['<子代理的活>'], hubOpts: { plugins: [judge] } });
  await h.send(ROOM, h.child, '<子代理的活>');
  await h.running(h.child);
  h.say(ROOM, '<等判定>');
  await h.quiet();
  h.release('<子代理的活>');
  await h.quiet();
  await h.reload(gatewayPlugin.name);
  judged.resolve();
  await vi.waitFor(() => expect(h.turnsOf(ROOM)).toEqual([RESULT]));
});

it.each([
  'reload',
  'disable',
] as const)('不在一轮里的 subagent_wait（如工作流的工具节点）等着时会话管理 %s：当场交回原因', async how => {
  const h = await setup({ holds: ['<子代理的活>'] });
  await h.send(ROOM, h.child, '<子代理的活>');
  await h.running(h.child);
  const waited = h.hub.call('subagent_wait', { ids: [h.child] }, { sessionId: ROOM, platform: 'webui' });
  await h.quiet();
  await h.hub.app.plugins[how](sessionManagerPlugin.name);
  expect(await waited).toEqual({ error: expect.stringContaining('会话管理') });
});

it('同一轮里给别的会话先后传两件事，第一件被停下、第二件用 wait 等到了回复：第一件照样告诉它', async () => {
  const h = await setup({ holds: ['<长活>', '<第一件>'] });
  h.say(ROOM, '<长活>');
  await h.running(ROOM);
  await h.send(ROOM, ROOM_B, '<第一件>');
  await h.running(ROOM_B);
  h.host.agent.use.abort(ROOM_B, { reason: '停止键' });
  await h.quiet();
  const ctx = { sessionId: ROOM, platform: 'webui', inbound: {}, turnId: 'tx' };
  const waited = await h.hub.call('session_send', { to: ROOM_B, message: '<第二件>', wait: true }, ctx);
  expect(waited).toMatchObject({ outcome: 'replied' });
  h.release('<长活>');
  await vi.waitFor(() => expect(h.turnsOf(ROOM)).toEqual(['人 replied', RESULT]));
  expect(h.textsOf(ROOM)[1]).toContain('这一轮被停下了');
});

it('兄弟会话叫子代理做的事，派它的会话用 subagent_wait 取走了结果：兄弟会话照样收到', async () => {
  const h = await setup({ holds: ['<长活>'] });
  const sibling = (await h.hub.sm.createChildSession(ROOM, { name: '<兄弟>' })).id;
  h.say(sibling, '<长活>');
  await h.running(sibling);
  await h.send(sibling, h.child, '<子代理的活>');
  await vi.waitFor(() => expect(h.turnsOf(h.child)).toEqual(['subagent:message replied']));
  await h.quiet();
  const ctx = { sessionId: ROOM, platform: 'webui', inbound: {}, turnId: 'tx' };
  expect(await h.hub.call('subagent_wait', { ids: [h.child] }, ctx)).toMatchObject({ allCompleted: true });
  h.release('<长活>');
  await vi.waitFor(() => expect(h.turnsOf(sibling)).toEqual(['人 replied', RESULT]));
});

it('兄弟会话叫子代理做的事被停下，之后子代理又做完了别的：先前那件仍告诉兄弟会话', async () => {
  const h = await setup({ holds: ['<长活>', '<子代理的活>'] });
  const sibling = (await h.hub.sm.createChildSession(ROOM, { name: '<兄弟>' })).id;
  h.say(sibling, '<长活>');
  await h.running(sibling);
  await h.send(sibling, h.child, '<子代理的活>');
  await h.running(h.child);
  h.host.agent.use.abort(h.child, { reason: '停止键' });
  await h.quiet();
  h.say(h.child, '<别的活>');
  await vi.waitFor(() => expect(h.turnsOf(ROOM)).toEqual([RESULT]));
  h.release('<长活>');
  await vi.waitFor(() => expect(h.turnsOf(sibling)).toEqual(['人 replied', RESULT]));
  expect(h.textsOf(sibling)[1]).toContain('这一轮被停下了');
});

it('按固定 id 建的会话删掉之后又建了一个：攒给原先那个的结果不交给新的', async () => {
  const h = await setup({ holds: ['<长活>', '<子代理的活>'] });
  await h.hub.sm.ensureSession('zz-fixed');
  const { id } = await h.hub.sm.createChildSession('zz-fixed', { name: '<子代理>' });
  h.say('zz-fixed', '<长活>');
  await h.quiet();
  await h.send('zz-fixed', id, '<子代理的活>');
  await h.quiet();
  await h.reload(agentPlugin.name);
  await h.quiet();
  expect(h.turnsOf(id)).toEqual(['subagent:message interrupted']);
  await h.hub.sm.deleteSession('zz-fixed');
  await h.hub.sm.ensureSession('zz-fixed');
  h.say('zz-fixed', '<新的>');
  await h.quiet();
  expect(h.turnsOf('zz-fixed')).toEqual(['人 interrupted', '人 replied']);
});
