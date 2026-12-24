import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent as agentService } from '../../packages/api-agent/src/index.js';
import { commands } from '../../packages/api-commands/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { llm, type ModelRef } from '../../packages/api-llm/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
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
import { createMockLLMPlugin, MockLLMService } from '../fixtures/mock-llm.js';

// ════════════════════════════════════════════════════════════
// 模型的提供者正在重载（改了它的配置、换了代码）时来的话：等它起来，由该用的那个模型答，不报「模型不存在」、也不换别的模型答。
// 起不来的、停用了的照模型不在办；等的时候被停下的不再等。会话自己设了模型、跟随偏好两种一样。只装了它一家时 agent 随它停下，
// 由网关等 agent 回来
// ════════════════════════════════════════════════════════════

const PROVIDER = 'zz-models';
const WANTED: ModelRef = { provider: PROVIDER, model: 'mock-model' };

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

/**
 * 装好网关、agent 与两家模型（only 时只有 PROVIDER 一家）；reload 重载 PROVIDER，停在 stage，返回的 finish 放行（给了错误就按激活
 * 失败）。say 直接交给 agent，tell 经网关
 */
async function boot(wants: 'session' | 'preference', stage: Stage = 'starting', { only = false } = {}) {
  let gate: Promise<void> | undefined;
  const at = async (here: Stage) => {
    if (stage === here) await gate;
  };
  const provider = definePlugin({
    name: PROVIDER,
    uses: { provide, lifecycle },
    async apply(caps) {
      caps.lifecycle.use.onDispose(() => at('closing'));
      await at('starting');
      const model = new MockLLMService({ responses: [{ content: '该用的答' }] });
      caps.provide.use(llm, model, { entryId: `${PROVIDER}/mock-model` });
      await at('registered');
    },
  });
  const { app, store } = hostedApp({});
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
  const host = app.bind({ events, gateway, agent: agentService, services, sessionManager });
  await host.sessionManager.use.ensureSession('s');
  const sent: string[] = [];
  host.events.use.on('outbound:message', (msg: OutgoingMessage) => void sent.push(msg.content));
  if (wants === 'session') await host.agent.use.assignModel('s', WANTED);
  else host.services.use.prefer(llm, `${PROVIDER}/mock-model`, { for: agentPlugin.name });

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

describe.each(['session', 'preference'] as const)('模型的提供者正在重载（%s）', wants => {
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
    expect(sent).toEqual([
      wants === 'session' ? expect.stringContaining('配置指向的模型不存在：zz-models/mock-model') : '别的答',
    ]);
  });

  it('停用着的、没有在重载的：当场照模型不在办，不等', async () => {
    const { app, sent, say } = await boot(wants);
    await app.plugins.disable(PROVIDER);
    await say();
    expect(sent).toEqual([
      wants === 'session' ? expect.stringContaining('配置指向的模型不存在：zz-models/mock-model') : '别的答',
    ]);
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

it('提供者一直起不完：等满 30 秒照模型不在办，不会一直没有回音', async () => {
  const { sent, reload, say, underway } = await boot('session');
  reload();
  await underway();
  const limit = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
  const said = say();
  await settle();
  expect(sent).toEqual([]);
  expect(timeout).toHaveBeenCalledWith(30_000);
  limit.abort();
  await said;
  expect(sent).toEqual([expect.stringContaining('配置指向的模型不存在')]);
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
