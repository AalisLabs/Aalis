import { afterEach, describe, expect, it, vi } from 'vitest';
import { agent as agentService } from '../../packages/api-agent/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { llm, type ModelRef } from '../../packages/api-llm/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { type App, definePlugin, lifecycle, provide, services } from '../../packages/core/src/index.js';
import agentPlugin from '../../packages/plugin-agent/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import sessionSettingsPlugin from '../../packages/plugin-session-settings/src/index.js';
import type { OutgoingMessage } from '../../packages/schema-message/src/index.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { createMockLLMPlugin, MockLLMService } from '../fixtures/mock-llm.js';

// ════════════════════════════════════════════════════════════
// 模型的提供者正在重载（改了它的配置、换了代码）时来的话：等它起来，由该用的那个模型答，不报「模型不存在」、也不换别的模型答。
// 起不来的、停用了的照模型不在办；等的时候被停下的不再等。会话自己设了模型、跟随偏好两种一样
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

/** 装好 agent 与两家模型；reload 重载 PROVIDER，停在 stage，返回的 finish 放行（给了错误就按激活失败） */
async function boot(wants: 'session' | 'preference', stage: Stage = 'starting') {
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
    createMockLLMPlugin({ responses: [{ content: '别的答' }] }),
    provider,
    memoryInMemoryPlugin,
    messageArchivePlugin,
    sessionManagerPlugin,
    sessionSettingsPlugin,
    agentPlugin,
  ]) {
    await registerFromDoc(app, store, definition);
    expect(app.plugins.getPlugin(definition.name)?.state, `${definition.name} 未激活`).toBe('active');
  }
  const host = app.bind({ events, agent: agentService, services, sessionManager });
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
  const say = () =>
    host.agent.use.handleMessage({ content: '在吗', sessionId: 's', platform: 'webui', userId: 'console' });
  const state = stage === 'closing' ? 'deactivating' : 'activating';
  const underway = () => vi.waitFor(() => expect(app.plugins.getPlugin(PROVIDER)?.state).toBe(state));
  return { app, host, sent, reload, say, underway };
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
