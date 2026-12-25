import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent as agentService } from '../../packages/api-agent/src/index.js';
import { commands } from '../../packages/api-commands/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { entryIdOf, llm, LLMCapabilities, type LLMModel, type ModelRef } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { sessionSettings } from '../../packages/api-session-settings/src/index.js';
import { type App, definePlugin, hostConfig, lifecycle, provide, services } from '../../packages/core/src/index.js';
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
// 该用的模型的提供者正在重载（改了它的配置、换了代码）时开的轮：等它起来由它答，不报「模型不存在」、也不换别的模型答；起不来的、停用
// 了的照模型不在办。做到一半它停下的记成被打断，报它自己说的那一句，收到了的回复照发。只装了它一家时 agent 随它停下，由网关等 agent 回来
// ════════════════════════════════════════════════════════════

const PROVIDER = 'zz-models';
const WANTED: ModelRef = { provider: PROVIDER, model: 'step-model' };
const NOT_FOUND = expect.stringContaining('配置指向的模型不存在：zz-models/step-model');

/** 该用哪个模型写在哪：会话自己的设置、本插件偏好、全局偏好 */
type Wants = 'session' | 'preference' | 'global';

const apps: App[] = [];
/** 停在激活里的都要放行，应用才停得下来 */
const held: Array<() => void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const finish of held.splice(0)) finish();
  for (const app of apps.splice(0)) await app.stop();
});

/** 重载停在哪：在关、在起 */
type Stage = 'closing' | 'starting';

const answers = () => new StepModel(() => ({ content: '该用的答' }));

const STOPPED = '模型插件已停用或重载，这次请求中途停下';

/**
 * 装好网关、agent 与两家模型（only 时只有 PROVIDER 一家），PROVIDER 第 n 次激活登记 model(n)；reload 重载它，停在 stage，返回的 finish
 * 放行（给了错误就按激活失败）；起来一次另要 startMs 毫秒。say 直接交给 agent，tell 经网关
 */
async function boot(
  wants: Wants,
  stage: Stage = 'starting',
  { only = false, startMs = 0, model = answers as (nth: number, signal: AbortSignal) => LLMModel } = {},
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
      if (startMs) await new Promise(resolve => setTimeout(resolve, startMs));
      nth++;
      const handle = Object.assign(model(nth, caps.lifecycle.use.signal), { providerId: PROVIDER });
      caps.provide.use(llm, handle, { entryId: entryIdOf(WANTED) });
    },
  });
  const { app, store } = hostedApp();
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
  if (wants === 'session') await host.agent.use.assignModel('s', WANTED);
  else host.services.use.prefer(llm, entryIdOf(WANTED), wants === 'preference' ? { for: agentPlugin.name } : undefined);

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
  return { app, host, sent, reload, say, tell, underway };
}

/** 让已经排上的回调都跑过 */
const settle = () => new Promise(resolve => setTimeout(resolve, 50));

it.each<[Wants, unknown]>([
  ['session', NOT_FOUND],
  ['preference', '别的答'],
  ['global', '别的答'],
])('该用的模型写在 %s，它的提供者停用着：会话自己选的回一句模型不存在，跟随偏好的由别的模型答', async (wants, answer) => {
  const { app, sent, say } = await boot(wants);
  await app.plugins.disable(PROVIDER);
  await say();
  expect(sent).toEqual([answer]);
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

it.each<[Wants, number]>([
  ['session', 0],
  ['session', 20],
  ['preference', 0],
  ['preference', 20],
])('请求在途时它重载、后面排着一句（该用它的写在 %s，起来要 %i 毫秒）：断掉的那轮报它说的那一句、不重发，排着的由它答', async (wants, startMs) => {
  let cut = 0;
  const b = await boot(wants, 'starting', {
    startMs,
    model: (nth, signal) =>
      nth > 1
        ? answers()
        : Object.assign(answers(), {
            chatStream: async function* () {
              cut++;
              yield await new Promise<never>((_resolve, reject) => {
                signal.addEventListener('abort', () => reject(new Error(STOPPED)), { once: true });
              });
            },
          }),
  });
  const first = b.say();
  await vi.waitFor(() => expect(cut).toBe(1));
  const queued = b.say();
  await Promise.all([b.app.plugins.reload(PROVIDER), first, queued]);
  expect([cut, b.sent]).toEqual([1, [`[被打断] ${STOPPED}`, '该用的答']]);
});

it('跑着工具时它重载：这一轮记成被打断，接着做时看得到工具已经做过', async () => {
  const seen: unknown[] = [];
  const b = await boot('session', 'starting', {
    model: () =>
      new StepModel(({ messages }) => {
        const done = messages.filter(m => m.role === 'tool').length;
        seen.push(done);
        return done ? { content: '该用的答' } : callTool('zz');
      }),
  });
  let reloading: Promise<unknown> | undefined;
  b.host.events.use.on('tool:execute', async ({ phase }) => {
    if (phase === 'end') reloading ??= b.app.plugins.reload(PROVIDER) || undefined;
  });
  const outcomes: string[] = [];
  b.host.hooks.use.middleware('agent:turn:after', async ({ outcome }, next) => {
    outcomes.push(outcome);
    await next();
  });
  await b.say();
  await reloading;
  expect([outcomes, b.sent]).toEqual([['interrupted'], ['[被打断] 模型插件停用或重载了']]);
  await b.say();
  expect([outcomes.at(-1), b.sent.at(-1), seen]).toEqual(['replied', '该用的答', [0, 1]]);
});

it('不论它关到、起到哪一拍开的轮：不报模型不存在、不由别的模型答，也不会没有回音', async () => {
  const b = await boot('session');
  const beats = 60;
  for (let beat = 0; beat < beats; beat++) {
    const said = b.tell();
    for (let i = 0; i < beat; i++) await Promise.resolve();
    await Promise.all([b.app.plugins.reload(PROVIDER), said]);
  }
  // 取到模型之后才开始关的，那一轮记成被打断；别的都由它答
  expect(b.sent).toHaveLength(beats);
  expect(b.sent.filter(text => text !== '该用的答' && !text.startsWith('[被打断]'))).toEqual([]);
});

it.each<[Wants, unknown]>([
  ['session', NOT_FOUND],
  ['preference', '别的答'],
])('等的那一家起不来（该用它的写在 %s）：照模型不在办', async (wants, answer) => {
  const b = await boot(wants, 'closing');
  const { finish, done } = b.reload();
  await b.underway();
  const said = b.say();
  await settle();
  expect(b.sent).toEqual([]);
  finish();
  await Promise.all([done, said]);
  expect(b.sent).toEqual(['该用的答']);

  const again = await boot(wants);
  const second = again.reload();
  await again.underway();
  const late = again.say();
  await settle();
  second.finish(new Error('起不来'));
  await Promise.all([second.done, late]);
  expect(again.sent).toEqual([answer]);
});

it('等的时候停下这一轮：不再等，不调模型', async () => {
  const b = await boot('session');
  const { finish, done } = b.reload();
  await b.underway();
  const said = b.say();
  await settle();
  b.host.agent.use.abort('s');
  await said;
  finish();
  await done;
  await settle();
  expect(b.sent).toEqual([]);
});

it('等到了就不再盯着插件的变动', async () => {
  let looks = 0;
  const b = await boot('session', 'starting', {
    model: () =>
      Object.defineProperty(answers(), 'capabilities', {
        get: () => {
          looks++;
          return [LLMCapabilities.Chat];
        },
      }),
  });
  const { finish, done } = b.reload();
  await b.underway();
  const said = b.say();
  await settle();
  finish();
  await Promise.all([done, said]);
  expect(b.sent).toEqual(['该用的答']);
  await settle();
  looks = 0;
  await b.app.plugins.register(definePlugin({ name: 'zz-other', apply() {} }));
  await settle();
  expect(looks).toBe(0);
});

it('它一直起不完：等满 30 秒照模型不在办，不会一直没有回音', async () => {
  const b = await boot('session');
  b.reload();
  await b.underway();
  const limit = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
  const said = b.say();
  await settle();
  expect(b.sent).toEqual([]);
  expect(timeout).toHaveBeenCalledWith(30_000);
  limit.abort();
  await said;
  expect(b.sent).toEqual([NOT_FOUND]);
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

  it('它起不来：都落定了就回一句 agent 不在', async () => {
    const { sent, reload, tell, underway } = await boot('session', 'starting', { only: true });
    const { finish, done } = reload();
    await underway();
    const said = tell();
    await settle();
    expect(sent).toEqual([]);
    finish(new Error('起不来'));
    await Promise.all([done, said]);
    expect(sent).toEqual([expect.stringContaining('agent 服务这会儿不在')]);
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

  it('等着时敲 /stop：等 agent 回来再执行，不当成话交给模型', async () => {
    const { asked, turns } = await typing(['/stop']);
    expect(asked).toEqual([expect.stringContaining('把那份文件删掉')]);
    expect(turns).toEqual([expect.stringContaining('把那份文件删掉')]);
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
