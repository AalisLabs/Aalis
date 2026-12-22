import { afterEach, describe, expect, it, vi } from 'vitest';
import { cronEngine } from '../../packages/api-cron-engine/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { reach } from '../../packages/api-reach/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools as toolsService } from '../../packages/api-tools/src/index.js';
import { App, definePlugin, lifecycle, provide } from '../../packages/core/src/index.js';
import subagentPlugin from '../../packages/plugin-subagent/src/index.js';
import type { WorkflowDef } from '../../packages/plugin-subagent/src/workflow/spec.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { type MemoryFiles, memoryStorage } from '../fixtures/memory-files.js';
import { passingReach } from '../fixtures/reach.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { toolRequest } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// cron、interval、once 与事件触发从本插件激活起就开始，不等别的插件：一个插件初始化一直不结束时，到点的 cron 与 interval 照样
// 触发，过期的 once（定义目录里的）照样补触发一次、记下 firedAt，事件来了照样触发。触发器排上之后的停用、启用与同一个 id 的
// 覆盖各只排一份。
// 真 tools 与子代理插件 + 初始化一直不结束的插件 + 内存 storage + 记下订阅的假 cron-engine；工具经放行一切的执行守卫调。
// ════════════════════════════════════════════════════════════

const RUNS = 'pluginData:/subagent/workflow-runs.json';
const PAST = '2026-01-01T00:00:00.000Z';

const def = (id: string, trigger: WorkflowDef['trigger']): WorkflowDef => ({
  id,
  trigger,
  nodes: [{ id: 'a', type: 'wait', seconds: 0 }],
});
/** 定义目录里的几条定义（JSON 也是合法的 YAML） */
const dir = (...defs: WorkflowDef[]): MemoryFiles =>
  new Map(defs.map(d => [`self:/subagent/workflows/${d.id}.yaml`, JSON.stringify(d)]));

/** 过期的 once 排 0ms 定时器，运行是异步的：等一个更晚的定时器 */
const settle = () => new Promise(r => setTimeout(r, 50));

const waitUntil = async (pred: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<boolean> => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await pred()) return true;
    await new Promise(r => setTimeout(r, 10));
  }
  return pred();
};

let app: App | undefined;
afterEach(async () => {
  await app?.stop();
  app = undefined;
});

/**
 * 启动一个实例：内存 storage（运行历史在私有目录）、真 tools 与子代理插件、假 cron-engine（tick 调一遍当前的订阅）。
 * slow 为真时先登记一个初始化一直不结束的插件
 */
async function boot(files: MemoryFiles, slow = false) {
  const instance = new App({ logger: silentLogger() });
  app = instance;
  await registerHubs(instance);
  const host = instance.bind({ provide, tools: toolsService });
  host.provide.use(storage, { ...memoryStorage(files), resolveLocalPath: async (uri: string) => `/zz/${uri}` });
  host.provide.use(reach, passingReach);
  const subscribed = new Map<() => void, string>();
  const validate = vi.fn(() => ({ ok: true }));
  host.provide.use(cronEngine, {
    subscribe: (expr: string, fn: () => void) => {
      subscribed.set(fn, expr);
      return () => subscribed.delete(fn);
    },
    validate,
    nextFireTime: () => null,
  } as never);
  // tools 的必需依赖：会话设置的替身，各会话没有自己的值
  await instance.plugins.register(sessionValuesPlugin({}));
  await instance.plugins.register(toolsPlugin, {});
  host.tools.use.setExecutionGuard(async () => ({ ok: true }));
  /** 调一个工具，结果按 JSON 读 */
  const call = async (name: string, args: Record<string, unknown>) =>
    JSON.parse(
      (await host.tools.use.execute(name, args, toolRequest({ sessionId: 'zz', platform: 'webui', userId: 'console' })))
        .content,
    );
  const runs = async () =>
    (await call('workflow_get_runs', { limit: 50 })).runs as Array<{ workflowId: string; triggerSource: string }>;
  if (slow) {
    void instance.plugins.register(
      definePlugin({
        name: 'zz-slow',
        uses: { lifecycle },
        apply: caps =>
          new Promise<void>(resolve => {
            caps.lifecycle.use.signal.addEventListener('abort', () => resolve(), { once: true });
          }),
      }),
      {},
    );
  }
  await instance.plugins.register(subagentPlugin, {});
  if (instance.plugins.getPlugin(subagentPlugin.name)?.state !== 'active') throw new Error('前置：子代理插件已激活');
  if (slow && instance.plugins.getPlugin('zz-slow')?.state !== 'activating') throw new Error('前置：zz-slow 在初始化');
  return {
    app: instance,
    validate,
    /** 只在内存里定义或覆盖 */
    define: async (d: WorkflowDef) =>
      expect(await call('workflow_define', { yaml: JSON.stringify(d), persist: false })).toMatchObject({ ok: true }),
    runs,
    /** 跑过的工作流 id，按 id 排 */
    ran: async () => (await runs()).map(run => run.workflowId).sort(),
    /** 运行历史文件里的 once 记录（还没落盘视为空） */
    onceFired: (): Record<string, number> => JSON.parse(String(files.get(RUNS) ?? '{}')).onceFired ?? {},
    files,
    subscriptions: () => [...subscribed.values()].sort(),
    tick: () => {
      for (const fn of [...subscribed.keys()]) fn();
    },
  };
}

describe('工作流：定时与事件触发不等别的插件', () => {
  it('一个插件初始化一直不结束时：过期的 once 补触发一次、记下 firedAt，cron 与 interval 到点触发，事件来了照样触发', async () => {
    // 事件名 'zz:plain' 经 declaration merging 登记在 test/fixtures/zz-events.ts
    const booted = await boot(
      dir(
        def('zz-once', { type: 'once', runAt: PAST }),
        def('zz-cron', { type: 'cron', expr: '* * * * *' }),
        def('zz-every', { type: 'interval', seconds: 60 }),
        def('zz-on', { type: 'event', event: 'zz:plain' }),
      ),
      true,
    );
    expect(await waitUntil(async () => (await booted.runs()).length >= 1)).toBe(true);
    expect(await waitUntil(() => typeof booted.onceFired()['zz-once'] === 'number')).toBe(true);

    booted.tick();
    await booted.app.bind({ events }).events.use.emit('zz:plain');
    expect(await waitUntil(async () => (await booted.runs()).length >= 4)).toBe(true);
    await settle();
    expect(await booted.ran()).toEqual(['zz-cron', 'zz-every', 'zz-on', 'zz-once']);
    expect(booted.app.plugins.getPlugin('zz-slow')?.state).toBe('activating');
  });

  it('停用的定义到点不触发；停用再启用的照常触发，只排一份', async () => {
    const off = def('zz-off', { type: 'cron', expr: '* * * * *' });
    const back = def('zz-back', { type: 'interval', seconds: 60 });
    const booted = await boot(dir(off, back));
    await booted.define({ ...off, enabled: false });
    await booted.define({ ...back, enabled: false });
    await booted.define(back);

    expect(booted.subscriptions()).toEqual(['@every 60s']);
    booted.tick();
    expect(await waitUntil(async () => (await booted.runs()).length >= 1)).toBe(true);
    await settle();
    expect(await booted.ran()).toEqual(['zz-back']);
  });

  it('载入和保存的 cron 各校验一次，覆盖后每个工作流只按当前的触发器触发', async () => {
    const booted = await boot(
      dir(
        def('zz-later', { type: 'once', runAt: '2099-01-01T00:00:00.000Z' }),
        def('zz-cron', { type: 'cron', expr: '0 * * * *' }),
      ),
    );
    await booted.define(def('zz-later', { type: 'cron', expr: '* * * * *' }));
    await booted.define(def('zz-cron', { type: 'interval', seconds: 60 }));
    expect(booted.validate.mock.calls).toEqual([['0 * * * *'], ['* * * * *']]);
    expect(booted.subscriptions()).toEqual(['* * * * *', '@every 60s']);

    booted.tick();
    expect(await waitUntil(async () => (await booted.runs()).length >= 2)).toBe(true);
    await settle();
    const sources = (await booted.runs()).map(run => `${run.workflowId} ${run.triggerSource}`);
    expect(sources.sort()).toEqual(['zz-cron interval:60s', 'zz-later cron:* * * * *']);
  });

  it('本插件停用之后不触发任何流程，不留 cron 订阅', async () => {
    const booted = await boot(
      dir(def('zz-cron', { type: 'cron', expr: '* * * * *' }), def('zz-every', { type: 'interval', seconds: 60 })),
    );
    expect(booted.subscriptions()).toHaveLength(2);
    expect(await booted.app.plugins.disable(subagentPlugin.name)).toBe(true);

    booted.tick();
    await settle();
    expect(booted.subscriptions()).toHaveLength(0);
    expect(JSON.parse(String(booted.files.get(RUNS) ?? '{"runs":[]}')).runs).toEqual([]);
  });
});
