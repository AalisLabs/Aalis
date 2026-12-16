import { provide, services } from '@aalis/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { llm } from '../../packages/api-llm/src/index.js';
import { memory } from '../../packages/api-memory/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { registerHubs } from '../fixtures/hubs.js';
import { fakeMemory } from '../fixtures/session-memory.js';
import { accepted } from '../helpers/accepted.js';

// ════════════════════════════════════════════════════════════
// 会话管理停用时，清理先等在途的自动标题落定，再整批刷一次盘；之后不再排落盘定时器。标题模型替身
// 在信号断开之后过一会儿才回（模拟已在路上的回复）；order 记下写进标题的那次落盘与停用落定的先后，停用之后再走过一个落盘
// 间隔看还有没有写入。定时器用假时钟，从装插件之前起。
// ════════════════════════════════════════════════════════════

const apps: Array<{ stop(): Promise<void> }> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const app of apps.splice(0)) await app.stop();
});

const PERSIST_INTERVAL_MS = 1000;
/** 信号断开之后标题模型多久才回 */
const ANSWER_MS = 50;

async function boot() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { app } = hostedApp({ logLevel: 'error' });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, hooks, sessionManager, services });
  const store = fakeMemory();
  const order: string[] = [];
  const commit = store.commitMetadata;
  store.commitMetadata = async ops => {
    await commit(ops);
    if (ops.some(o => o.data?.title === '装修预算')) order.push('写进标题');
    else order.push('落盘');
  };
  host.provide.use(memory, store as never);
  host.provide.use(llm, {
    id: 'mock',
    capabilities: ['chat'],
    chat: (req: { signal?: AbortSignal }) =>
      new Promise(resolve =>
        req.signal?.addEventListener('abort', () => setTimeout(() => resolve({ content: '装修预算' }), ANSWER_MS), {
          once: true,
        }),
      ),
  } as never);
  await app.plugins.register(sessionManagerPlugin, {});
  const sm = host.sessionManager.use;
  // 实例本身（不经句柄）：停用时还在途的调用就是这样落到已关闭的实例上的
  const instance = host.services.use.get(sessionManager);
  const session = await sm.createSession({ name: '<新会话>' }, { createdFrom: 'webui' });
  // 第一轮开始时起标题
  const message = { content: '帮我算下装修预算', sessionId: session.id, platform: 'webui' };
  await host.hooks.use.run('agent:turn:before', { turnId: 't1', sessionId: session.id, inputs: [{ message }] });
  // 停用：时钟走到模型回复之后，落定时记下，再走过一个落盘间隔
  const disable = async () => {
    const disabled = accepted(app.plugins.disable(sessionManagerPlugin.name)).then(() => order.push('停用落定'));
    await vi.advanceTimersByTimeAsync(ANSWER_MS);
    await disabled;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(PERSIST_INTERVAL_MS + 300);
  };
  return { order, disable, instance, sessionId: session.id };
}

describe('会话管理停用时等在途的自动标题', () => {
  it('标题模型调用途中停用、回复随后回来：清理等它落定，落盘带上标题，停用之后不再有写入', async () => {
    const t = await boot();
    await t.disable();
    expect(t.order).toContain('写进标题');
    expect(t.order.at(-1)).toBe('停用落定');
  });

  it('停用之后才落到实例上的修改：不再排落盘定时器，之后没有写入', async () => {
    const t = await boot();
    await t.disable();
    await t.instance?.updateSessionTitle(t.sessionId, '停用之后').catch(() => {});
    await vi.advanceTimersByTimeAsync(PERSIST_INTERVAL_MS + 300);
    expect(t.order.at(-1)).toBe('停用落定');
  });
});
