import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent as agentService } from '../../packages/api-agent/src/index.js';
import { commands } from '../../packages/api-commands/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { hostConfig } from '../../packages/api-host-config/src/index.js';
import {
  type ChatModelRequest,
  entryIdOf,
  type LLMModel,
  llm,
  type ModelRef,
  TransientError,
} from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { type App, definePlugin, lifecycle, provide, services } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import type { CommandRegistry } from '../../packages/plugin-commands/src/commands.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import gatewayPlugin from '../../packages/plugin-gateway/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import type { IncomingMessage, OutgoingMessage } from '../../packages/schema-message/src/index.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { createMockLLMPlugin } from '../fixtures/mock-llm.js';
import { callTool, StepModel } from '../fixtures/step-llm.js';

// ════════════════════════════════════════════════════════════
// 模型的提供者正在重载（改了它的配置、换了代码）时来的话：等它起来，由该用的那个模型答，不报「模型不存在」、也不换别的模型答。
// 起不来的、停用了的照模型不在办；等的时候被停下的不再等，会话的设置或偏好变了的照新的来。会话自己设了模型、跟随偏好一样。一轮
// 做到一半重载的，下一次调用之前一样等，接着由同一个模型答。只装了它一家时 agent 随它停下，由网关等 agent 回来
// ════════════════════════════════════════════════════════════

const PROVIDER = 'zz-models';
const WANTED: ModelRef = { provider: PROVIDER, model: 'step-model' };
const OTHER: ModelRef = { provider: '@aalis/test-fixture-mock-llm', model: 'mock-model' };
const NOT_FOUND = expect.stringContaining('配置指向的模型不存在：zz-models/step-model');

/** 该用哪个模型写在哪：会话自己的设置、平台档、本插件偏好、全局偏好 */
type Wants = 'session' | 'platform' | 'preference' | 'global';

const apps: App[] = [];
/** 停在激活里的都要放行，应用才停得下来 */
const held: Array<() => void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const finish of held.splice(0)) finish();
  for (const app of apps.splice(0)) await app.stop();
});

/** 重载停在哪：在关、在起、模型已经登记但还没起完 */
type Stage = 'closing' | 'starting' | 'registered';

const answers = () => new StepModel(() => ({ content: '该用的答' }));

/**
 * 装好网关、agent 与两家模型（only 时只有 PROVIDER 一家），PROVIDER 第 n 次激活登记 model(n)；reload 重载它，停在 stage，返回的 finish
 * 放行（给了错误就按激活失败）。say 直接交给 agent，tell 经网关
 */
async function boot(
  wants: Wants,
  stage: Stage = 'starting',
  { only = false, model = answers as (nth: number, signal: AbortSignal) => LLMModel } = {},
) {
  let gate: Promise<void> | undefined;
  const at = async (here: Stage) => {
    if (stage === here) await gate;
  };
  let nth = 0;
  const provider = definePlugin({
    name: PROVIDER,
    uses: { provide, lifecycle },
    async apply(caps) {
      caps.lifecycle.use.onDispose(() => at('closing'));
      await at('starting');
      nth++;
      const handle = Object.assign(model(nth, caps.lifecycle.use.signal), { providerId: PROVIDER });
      caps.provide.use(llm, handle, { entryId: entryIdOf(WANTED) });
      await at('registered');
    },
  });
  const { app, store } = hostedApp(
    wants === 'platform' ? { sessionConfig: { platforms: { webui: { [agentPlugin.name]: { llm: WANTED } } } } } : {},
  );
  apps.push(app);
  await registerHubs(app);
  for (const definition of [
    ...(only ? [] : [createMockLLMPlugin({ responses: [{ content: '别的答' }] })]),
    provider,
    memoryInMemoryPlugin,
    messageArchivePlugin,
    sessionManagerPlugin,
    sessionSettingsPlugin,
    gatewayPlugin,
    agentPlugin,
  ]) {
    await registerFromDoc(app, store, definition);
    expect(app.plugins.getPlugin(definition.name)?.state, `${definition.name} 未激活`).toBe('active');
  }
  const host = app.bind({
    events,
    hooks,
    gateway,
    agent: agentService,
    services,
    sessionManager,
    sessionSettings,
    memory,
    provide,
  });
  await host.sessionManager.use.ensureSession('s');
  const sent: string[] = [];
  host.events.use.on('outbound:message', (msg: OutgoingMessage) => void sent.push(msg.content));
  const prefer = (model: ModelRef) =>
    host.services.use.prefer(llm, entryIdOf(model), wants === 'preference' ? { for: agentPlugin.name } : undefined);
  if (wants === 'session') await host.agent.use.assignModel('s', WANTED);
  else if (wants !== 'platform') prefer(WANTED);

  const reload = () => {
    let finish!: (error?: Error) => void;
    gate = new Promise((resolve, reject) => {
      finish = error => (error ? reject(error) : resolve());
    });
    held.push(finish);
    const done = app.plugins.reload(PROVIDER);
    return { finish, done };
  };
  const message = (content = '在吗') => ({ content, sessionId: 's', platform: 'webui', userId: 'console' });
  const say = () => host.agent.use.handleMessage(message());
  const tell = (content?: string) => host.gateway.use.ingressMessage(message(content));
  const state = stage === 'closing' ? 'deactivating' : 'activating';
  const underway = () => vi.waitFor(() => expect(app.plugins.getPlugin(PROVIDER)?.state).toBe(state));
  return { app, host, sent, prefer, reload, say, tell, underway };
}

/** 让已经排上的回调都跑过 */
const settle = () => new Promise(resolve => setTimeout(resolve, 50));

describe.each(['session', 'preference', 'global'] as const)('模型的提供者正在重载（%s）', wants => {
  it('等它起来，由该用的模型答', async () => {
    const { sent, reload, say, underway } = await boot(wants);
    const { finish, done } = reload();
    const early = say();
    await underway();
    const late = say();
    await settle();
    expect(sent).toEqual([]);

    finish();
    await Promise.all([done, early, late]);
    expect(new Set(sent)).toEqual(new Set(['该用的答']));
  });

  it('起不来：照模型不在办', async () => {
    const { sent, reload, say, underway } = await boot(wants);
    const { finish, done } = reload();
    await underway();
    const said = say();
    await settle();
    finish(new Error('起不来'));
    await Promise.all([done, said]);
    expect(sent).toEqual([wants === 'session' ? NOT_FOUND : '别的答']);
  });

  it('停用着的、没有在重载的：当场照模型不在办，不等', async () => {
    const { app, sent, say } = await boot(wants);
    await app.plugins.disable(PROVIDER);
    await say();
    expect(sent).toEqual([wants === 'session' ? NOT_FOUND : '别的答']);
  });
});

it('还在关的时候来的话也等；等的时候别的插件起来了，照样等', async () => {
  const { app, sent, reload, say, underway } = await boot('session', 'closing');
  const { finish, done } = reload();
  await underway();
  const said = say();
  await settle();
  await app.plugins.register(definePlugin({ name: 'zz-other', apply() {} }));
  await settle();
  expect(sent).toEqual([]);
  finish();
  await Promise.all([done, said]);
  expect(sent).toEqual(['该用的答']);
});

it('不论它关到、起到哪一拍开的轮，都等它', async () => {
  const b = await boot('session', 'registered');
  const beats = 60;
  for (let beat = 0; beat < beats; beat++) {
    const said = b.say();
    for (let i = 0; i < beat; i++) await Promise.resolve();
    const { finish, done } = b.reload();
    finish();
    await Promise.all([done, said]);
  }
  expect(b.sent).toEqual(Array(beats).fill('该用的答'));
});

it('模型已经登记、提供者还没起完：用得上了，不等', async () => {
  const { sent, reload, say, underway } = await boot('session', 'registered');
  const { finish, done } = reload();
  await underway();
  await say();
  expect(sent).toEqual(['该用的答']);
  finish();
  await done;
});

it('等的时候停下这一轮：不再等，不调模型', async () => {
  const { host, sent, reload, say, underway } = await boot('session');
  const { finish, done } = reload();
  await underway();
  const said = say();
  await settle();
  host.agent.use.abort('s');
  await said;
  expect(sent).toEqual([]);
  finish();
  await done;
  await settle();
  expect(sent).toEqual([]);
});

it('提供者一直起不完：从开始等起满 30 秒照模型不在办，期间别的插件起来了也不重新算', async () => {
  const { app, sent, reload, say, underway } = await boot('session');
  reload();
  await underway();
  const limit = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
  const said = say();
  await settle();
  await app.plugins.register(definePlugin({ name: 'zz-other', apply() {} }));
  await settle();
  expect(sent).toEqual([]);
  expect(timeout.mock.calls).toEqual([[30_000]]);
  limit.abort();
  await said;
  expect(sent).toEqual([NOT_FOUND]);
});

it('模型已经登记、还没有对话能力的不算起来：接着等', async () => {
  const { sent, reload, say, underway, host } = await boot('session', 'registered', {
    model: nth => (nth === 1 ? answers() : Object.assign(answers(), { capabilities: [] })),
  });
  const { finish, done } = reload();
  await underway();
  const said = say();
  await settle();
  expect(sent).toEqual([]);
  const ready = Object.assign(answers(), { providerId: PROVIDER });
  host.provide.use(llm, ready, { entryId: entryIdOf(WANTED) });
  finish();
  await Promise.all([done, said]);
  expect(sent).toEqual(['该用的答']);
});

describe('等的时候', () => {
  type Booted = Awaited<ReturnType<typeof boot>>;
  /** 说一句，它等着 PROVIDER 起来 */
  async function waiting(wants: Wants = 'session') {
    const b = await boot(wants);
    const { finish, done } = b.reload();
    await b.underway();
    const said = b.say();
    await settle();
    expect(b.sent).toEqual([]);
    return { ...b, said, finish, done };
  }

  it.each<[string, Wants, (b: Booted) => unknown]>([
    ['会话的模型', 'session', b => b.host.agent.use.assignModel('s', OTHER)],
    [
      '平台档的模型',
      'platform',
      b =>
        b.host.sessionSettings.use.update(
          { layer: { scope: 'platform', platform: 'webui' } },
          { plugin: agentPlugin.name, key: 'llm', value: OTHER },
        ),
    ],
    ['本插件偏好', 'preference', b => b.prefer(OTHER)],
    ['全局偏好', 'global', b => b.prefer(OTHER)],
  ])('把%s改成在的那一家：不再等，由它答', async (_what, wants, change) => {
    const b = await waiting(wants);
    await change(b);
    await b.said;
    expect(b.sent).toEqual(['别的答']);
  });

  it('改了别的设置：照样等', async () => {
    const b = await waiting();
    await b.host.sessionSettings.use.update(
      { sessionId: 's' },
      { plugin: agentPlugin.name, key: 'historyLimit', value: 3 },
    );
    await settle();
    expect(b.sent).toEqual([]);
    b.finish();
    await b.said;
    expect(b.sent).toEqual(['该用的答']);
  });

  it('清消息历史：放掉，回来了也不答', async () => {
    const b = await waiting();
    let cleared = false;
    await b.host.agent.use.clearing(['s'], async () => {
      cleared = true;
    });
    await b.said;
    b.finish();
    await b.done;
    await settle();
    expect([cleared, b.sent]).toEqual([true, []]);
  });

  it('删会话：放掉，回来了也不答', async () => {
    const b = await waiting();
    await b.host.sessionManager.use.deleteSession('s');
    await b.said;
    b.finish();
    await b.done;
    await settle();
    expect(b.sent).toEqual([]);
  });

  it('停机：当场停下，不等它起来', async () => {
    const b = await waiting();
    const stopped = b.app.stop();
    await b.said;
    expect(b.app.plugins.getPlugin(PROVIDER)?.state).toBe('deactivating');
    b.finish();
    await stopped;
    expect(b.sent).toEqual([]);
  });

  it('等完撤掉为它登的订阅', async () => {
    const b = await boot('session');
    const kept = new Set<unknown>();
    const track = <T extends object>(hub: T, key: keyof T) => {
      const subscribe = (hub[key] as (...args: unknown[]) => () => void).bind(hub);
      vi.spyOn(hub, key as never).mockImplementation(((...args: unknown[]) => {
        const off = subscribe(...args);
        const token = {};
        kept.add(token);
        return () => {
          kept.delete(token);
          return off();
        };
      }) as never);
    };
    track(b.host.services.use.get(events)!, 'on');
    track(b.host.services.use.get(hostConfig)!, 'watch');
    const { finish, done } = b.reload();
    await b.underway();
    const said = b.say();
    await settle();
    expect(kept.size).toBe(2);
    finish();
    await Promise.all([done, said]);
    expect(kept.size).toBe(0);
  });
});

describe('一轮做到一半，模型的提供者重载', () => {
  /** 先调一个工具，拿到结果再答 */
  const toolThenAnswer = () =>
    new StepModel(({ messages }) => (messages.some(m => m.role === 'tool') ? { content: '该用的答' } : callTool('zz')));
  type Booted = Awaited<ReturnType<typeof boot>>;
  const step: Record<string, (b: Booted, reached: () => Promise<void>) => void> = {
    组好提示还没调模型: (b, reached) =>
      void b.host.hooks.use.middleware('agent:llm:before', async (_data, next) => {
        await reached();
        await next();
      }),
    两次调用之间在跑工具: (b, reached) =>
      void b.host.events.use.on('tool:execute', async ({ phase }) => {
        if (phase === 'end') await reached();
      }),
  };
  /** 说一句，做到 where 那一步时重载 PROVIDER，停在 stage */
  async function midway(
    where: string,
    wants: Wants = 'session',
    stage: Stage = 'starting',
    model: (nth: number) => StepModel = toolThenAnswer,
  ) {
    const models: StepModel[] = [];
    const b = await boot(wants, stage, {
      model: nth => {
        const made = model(nth);
        models.push(made);
        return made;
      },
    });
    let reloading: ReturnType<Booted['reload']> | undefined;
    step[where](b, async () => {
      if (reloading) return;
      reloading = b.reload();
      await b.underway();
    });
    const said = b.say();
    await vi.waitFor(() => expect(reloading).toBeDefined());
    await settle();
    expect(b.sent).toEqual([]);
    return { ...b, models, said, ...reloading! };
  }

  describe.each(Object.keys(step))('%s', where => {
    it.each<[Wants, Stage]>([
      ['session', 'closing'],
      ['session', 'starting'],
      ['preference', 'starting'],
      ['global', 'starting'],
    ])('等它起来，由重载后的它接着答（%s，%s）', async (wants, stage) => {
      const b = await midway(where, wants, stage);
      b.finish();
      await Promise.all([b.done, b.said]);
      expect(b.sent).toEqual(['该用的答']);
      const [before, after] = b.models.map(({ requests }) => requests.length);
      expect([before, after]).toEqual(where === '组好提示还没调模型' ? [0, 2] : [1, 1]);
    });

    it('起不来：回一句模型不存在，不把内部的报错发给人', async () => {
      const b = await midway(where);
      b.finish(new Error('起不来'));
      await Promise.all([b.done, b.said]);
      expect(b.sent).toEqual([NOT_FOUND]);
    });

    it('回来了却没有了对话能力：照不在办，不调它', async () => {
      const b = await midway(where, 'session', 'starting', nth =>
        nth === 1 ? toolThenAnswer() : Object.assign(toolThenAnswer(), { capabilities: [] }),
      );
      b.finish();
      await Promise.all([b.done, b.said]);
      expect([b.sent, b.models[1].requests]).toEqual([[NOT_FOUND], []]);
    });

    it('等的时候停下这一轮：不再调模型', async () => {
      const b = await midway(where);
      b.host.agent.use.abort('s');
      await b.said;
      b.finish();
      await b.done;
      await settle();
      expect([b.sent, b.models[1].requests]).toEqual([[], []]);
    });
  });
});

it('重载时改了上下文长度与输出上限：之后的调用照新的，这一轮的用量也按新的报', async () => {
  const models = [
    new StepModel(() => callTool('zz'), 32_768, 1024),
    new StepModel(() => ({ content: '该用的答' }), 16_384, 512),
  ];
  const b = await boot('session', 'starting', { model: nth => models[nth - 1] });
  b.host.events.use.on('tool:execute', async ({ phase }) => {
    if (phase !== 'end') return;
    const { finish, done } = b.reload();
    finish();
    await done;
  });
  const windows: unknown[] = [];
  b.host.events.use.on('token:usage', usage => void windows.push(usage.contextWindow));
  await b.say();
  expect(b.sent).toEqual(['该用的答']);
  expect(models.map(({ requests }) => requests.map(({ maxTokens }) => maxTokens))).toEqual([[1024], [512]]);
  expect(windows).toEqual([32_768, 16_384]);
});

it('开轮时归档那句话的当口它开始重载：等它起来，由它答', async () => {
  const b = await boot('session');
  let reloading: ReturnType<typeof b.reload> | undefined;
  b.host.events.use.on('inbound:message:archived', () => {
    reloading = b.reload();
  });
  const said = b.say();
  await vi.waitFor(() => expect(reloading).toBeDefined());
  await settle();
  expect(b.sent).toEqual([]);
  reloading!.finish();
  await Promise.all([reloading!.done, said]);
  expect(b.sent).toEqual(['该用的答']);
});

it('拿到回复之后它才重载：回复照发，注明由哪个模型答的', async () => {
  const b = await boot('session');
  const infos: unknown[] = [];
  b.host.events.use.on('outbound:message', msg => void infos.push(msg.modelInfo));
  b.host.hooks.use.middleware('agent:llm:after', async (_data, next) => {
    b.reload();
    await b.underway();
    await next();
  });
  await b.say();
  expect(b.sent).toEqual(['该用的答']);
  expect(infos).toEqual([expect.objectContaining(WANTED)]);
});

it('请求正等着回复时它重载：只报它自己说的那一句，不裁短了再发给已经撤下的登记', async () => {
  const stopped = '模型插件已停用或重载，这次请求中途停下';
  let requests = 0;
  const b = await boot('session', 'starting', {
    model: (_nth, signal) =>
      Object.assign(answers(), {
        chatStream: async function* () {
          requests++;
          yield await new Promise<never>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error(stopped)), { once: true });
          });
        },
      }),
  });
  // 历史长到按实际比估的多三分之一重裁会变短
  for (let i = 0; i < 60; i++) {
    const role = i % 2 ? 'assistant' : 'user';
    await b.host.memory.use.saveMessage('s', { role, content: '旧话'.repeat(250), timestamp: 1000 + i });
  }
  const said = b.say();
  await vi.waitFor(() => expect(requests).toBe(1));
  const { finish, done } = b.reload();
  await said;
  expect([requests, b.sent]).toEqual([1, [`[错误] ${stopped}`]]);
  finish();
  await done;
});

it('连不上、正等着重试时它重载：等它起来，由重载后的它接着答，照它此刻的窗口裁', async () => {
  const requests: ChatModelRequest[] = [];
  const smaller = new StepModel(() => ({ content: '该用的答' }), 8192, 512);
  const b = await boot('session', 'starting', {
    model: (nth, signal) => {
      if (nth > 1) return smaller;
      return Object.assign(answers(), {
        // 重试的一层：等下一次的时候插件停下，当场抛上一次的错
        chatStream: async function* (request: ChatModelRequest) {
          requests.push(request);
          yield await new Promise<never>((_resolve, reject) => {
            const failed = new TransientError({ i18n: 'test', key: 'k', source: '连不上' });
            signal.addEventListener('abort', () => reject(failed), { once: true });
          });
        },
      });
    },
  });
  for (let i = 0; i < 40; i++) {
    const role = i % 2 ? 'assistant' : 'user';
    await b.host.memory.use.saveMessage('s', { role, content: '旧话'.repeat(100), timestamp: 1000 + i });
  }
  const said = b.say();
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  const { finish, done } = b.reload();
  await settle();
  expect(b.sent).toEqual([]);
  finish();
  await Promise.all([done, said]);
  expect(b.sent).toEqual(['该用的答']);
  expect(smaller.requests[0].messages.length).toBeLessThan(requests[0].messages.length);
});

it('全局偏好指着的那一家在重载时，设置里「此刻实际在用」的是它，建的子会话也写下它', async () => {
  const b = await boot('global');
  const settings = b.host.sessionSettings.use;
  const row = (sessionId: string) =>
    settings.rows({ sessionId }).find(({ plugin, key }) => plugin === agentPlugin.name && key === 'llm');
  expect(row('s')?.actual?.value).toEqual(WANTED);
  const { finish, done } = b.reload();
  await b.underway();
  expect(row('s')?.actual?.value).toEqual(WANTED);
  const child = await b.host.sessionManager.use.createSession({
    parentId: 's',
    metadata: settings.childMetadata('s'),
  });
  finish(new Error('起不来'));
  await done;
  expect(row(child.id)?.value).toEqual(WANTED);
  // 起不来的回滚完，照实际落到的
  await vi.waitFor(() => expect(row('s')?.actual?.value).toEqual(OTHER));
});

describe('只装了一家模型插件，agent 随它停下：经网关来的话', () => {
  it.each(['closing', 'starting'] as const)('它在重载（%s）：等它与 agent 都回来，由它答', async stage => {
    const { app, sent, reload, tell, underway } = await boot('session', stage, { only: true });
    const { finish, done } = reload();
    await underway();
    const said = tell();
    await settle();
    expect(app.plugins.getPlugin(agentPlugin.name)?.state).toBe('pending');
    expect(sent).toEqual([]);
    finish();
    await Promise.all([done, said]);
    expect(sent).toEqual(['该用的答']);
  });

  it('它起不来：都落定了就回「没有 agent 服务」', async () => {
    const { sent, reload, tell, underway } = await boot('session', 'starting', { only: true });
    const { finish, done } = reload();
    await underway();
    const said = tell();
    await settle();
    expect(sent).toEqual([]);
    finish(new Error('起不来'));
    await Promise.all([done, said]);
    expect(sent).toEqual([expect.stringContaining('没有 agent 服务')]);
  });

  /**
   * 它重载的当口先说一句「把那份文件删掉」、再敲 typed 各条（给了 source 的是注入的），做完 meanwhile 它才起来、都落定。asked 是模型
   * 收到过的人说的话，turns 是各轮与结局
   */
  async function typing(
    typed: Array<string | Partial<IncomingMessage>>,
    meanwhile = async (_host: Awaited<ReturnType<typeof boot>>['host']): Promise<unknown> => undefined,
  ) {
    const asked = new Set<unknown>();
    const model = () =>
      new StepModel(({ messages }) => {
        for (const m of messages) if (m.role === 'user') asked.add(m.content);
        return { content: '她照做了' };
      });
    const { app, host, sent, reload, tell, underway } = await boot('session', 'starting', { only: true, model });
    await app.plugins.register(commandsPlugin, {});
    const registry = app.bind({ commands }).commands.use as unknown as CommandRegistry;
    registry.setExecutionGuard(async () => ({ ok: true }));
    const turns: string[] = [];
    host.hooks.use.middleware('agent:turn:after', async ({ inputs, outcome }, next) => {
      turns.push(`${inputs.map(({ message }) => message.content).join()} ${outcome}`);
      await next();
    });
    const { finish, done } = reload();
    await underway();
    const said = ['把那份文件删掉', ...typed].map(each =>
      typeof each === 'string'
        ? tell(each)
        : host.gateway.use.ingressMessage({ content: '', sessionId: 's', platform: 'webui', ...each }),
    );
    await settle();
    expect([turns, sent]).toEqual([[], []]);
    await meanwhile(host);
    finish();
    await Promise.all([done, ...said]);
    await settle();
    return { asked: [...asked], sent, turns };
  }

  it('等着时敲 /stop：等 agent 回来再执行，停下前面那一句，不当成话交给模型', async () => {
    const { asked, sent, turns } = await typing(['/stop']);
    expect([asked, sent, turns]).toEqual([[], ['已停下这一轮'], ['把那份文件删掉 aborted']]);
  });

  it('中间还夹着一条要排队的指令：/stop 不等它，照样停下前面那一句', async () => {
    const { asked, sent, turns } = await typing(['/clear', '/stop']);
    expect([asked, turns]).toEqual([[], ['把那份文件删掉 aborted']]);
    expect(sent).toEqual(['已停下这一轮', expect.stringContaining('已清空')]);
  });

  it('等着时敲排队的 /model：等 agent 回来、前面那一句答完再执行', async () => {
    const { asked, sent, turns } = await typing(['/model']);
    expect([asked, turns]).toEqual([[expect.stringContaining('把那份文件删掉')], ['把那份文件删掉 replied']]);
    expect(sent).toEqual(['她照做了', expect.stringContaining('可用模型')]);
  });

  it('等着时到的注入写着 owner 批过的指令（如定时任务）：同样等 agent 回来再执行，不当成话交给模型', async () => {
    const { turns } = await typing([{ content: '/model', source: 'scheduler', ownerApproved: true, people: [] }]);
    expect(turns).toEqual(['把那份文件删掉 replied']);
  });

  it('等着时敲的不是指令：等 agent 回来再认一次还是没有，照普通的话答', async () => {
    const { asked, turns } = await typing(['/zz-none']);
    expect(asked).toEqual([expect.stringContaining('把那份文件删掉'), expect.stringContaining('/zz-none')]);
    expect(turns.join()).toContain('/zz-none replied');
  });

  it('等着时会话删了：agent 回来了也不执行，不往会话里说什么', async () => {
    const { asked, sent, turns } = await typing(['/stop'], host => host.sessionManager.use.deleteSession('s'));
    expect([asked, sent, turns]).toEqual([[], [], []]);
  });
});
