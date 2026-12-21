import { afterEach, describe, expect, it, vi } from 'vitest';
import { commands as commandsService } from '../../packages/api-commands/src/index.js';
import { contributions } from '../../packages/api-contributions/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { type MemoryService, memory } from '../../packages/api-memory/src/index.js';
import { App, definePlugin, provide } from '../../packages/core/src/index.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// /clear 的预检：各插件的 memory:clear 中间件先于消息清理运行，放行之后消息历史清不了，就留下「消息还在、摘要、待办、
// 附件等已清」的半截状态。所以要清消息历史而记忆服务缺席时整条不执行；不含 context 的类型照常清理。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 记忆后端替身：只有两个清理方法；withMemory=false 时不提供记忆服务。prefix 是指令前缀 */
async function world(withMemory = true, prefix = '/') {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, commands: commandsService });
  const clearSession = vi.fn(async (_sessionId: string) => {});
  const clearAll = vi.fn(async () => {});
  if (withMemory) host.provide.use(memory, { clearSession, clearAll } as unknown as MemoryService);
  host.provide.use(gateway, { ingressMessage: async () => {}, dispatchOutbound: async () => {} });
  // 登记 vector 类型，记下每次 memory:clear 中间件被调用时的 scope：代表其它插件的清理是否已经发生
  const middlewareRuns: string[] = [];
  await app.plugins.register(
    definePlugin({
      name: 'clear-probe',
      uses: { hooks, contributions },
      apply({ hooks, contributions }) {
        contributions.use.contribute('memory:clear-type', { id: 'vector', label: '向量记忆' });
        hooks.use.middleware('memory:clear', async (data, next) => {
          middlewareRuns.push(data.scope);
          await next();
        });
      },
    }),
  );
  await app.plugins.register(commandsPlugin, { commandPrefix: prefix });

  async function run(name: 'clear' | 'clear.all', type?: string[]): Promise<string> {
    const cmd = host.commands.use.getAll().find(c => c.name === name);
    if (!cmd?.handler) throw new Error(`/${name} 未注册`);
    const out = await cmd.handler({
      session: {
        sessionId: 's-cur',
        platform: 'webui',
        userId: 'u1',
        people: [{ platform: 'webui', userId: 'u1' }],
        sessionType: 'private',
        raw: `/${name}`,
      },
      options: type ? { type } : {},
    });
    return String(toSource(out));
  }
  return { run, clearSession, clearAll, middlewareRuns };
}

describe('/clear：记忆服务在', () => {
  it('/clear all 含 context 时清全部会话的消息历史；不含 context 的类型照常全局清理、不清消息历史', async () => {
    const { run, clearAll, middlewareRuns } = await world();
    expect(await run('clear.all', ['context'])).toBe('所有消息历史和归档已清空');
    expect(clearAll).toHaveBeenCalledTimes(1);
    await run('clear.all', ['vector']);
    expect(clearAll).toHaveBeenCalledTimes(1);
    expect(middlewareRuns).toEqual(['all', 'all']);
  });

  it('会话级 /clear 照常清当前会话', async () => {
    const { run, clearSession, middlewareRuns } = await world();
    expect(await run('clear', ['context'])).toBe('当前会话消息历史已清空');
    expect(clearSession).toHaveBeenCalledWith('s-cur');
    expect(middlewareRuns).toEqual(['session']);
  });
});

describe('/clear：记忆服务缺席', () => {
  it('含 context：整条拒绝，其它类型的中间件不运行；不含 context 的类型照常清理', async () => {
    const { run, middlewareRuns } = await world(false);
    for (const [name, type] of [
      ['clear', undefined],
      ['clear', ['context']],
      ['clear.all', undefined],
    ] as const) {
      expect(await run(name, type ? [...type] : undefined)).toBe(
        '没有在运行的记忆后端，本次未清理任何内容：在 WebUI 插件区启用一个（如 SQLite 记忆），' +
          '或把它从配置文件的 disabledPlugins 里删掉；启用后仍无法启动就用 /doctor 看原因。',
      );
    }
    expect(middlewareRuns).toEqual([]);

    await run('clear', ['vector']);
    expect(middlewareRuns).toEqual(['session']);
  });

  it.each([
    ['!', '!doctor'],
    ['', 'doctor'],
  ])('前缀是「%s」：看原因的指令按它写', async (prefix, typed) => {
    const { run } = await world(false, prefix);
    expect(await run('clear')).toContain(`启用后仍无法启动就用 ${typed} 看原因。`);
  });
});
