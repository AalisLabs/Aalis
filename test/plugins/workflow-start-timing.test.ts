import { afterEach, describe, expect, it } from 'vitest';
import { cronEngine } from '../../packages/api-cron-engine/src/index.js';
import { events } from '../../packages/api-events/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools as toolsService } from '../../packages/api-tools/src/index.js';
import { type WorkflowDef, workflow } from '../../packages/api-workflow/src/index.js';
import { App, definePlugin, lifecycle, provide, services } from '../../packages/core/src/index.js';
import toolsPlugin from '../../packages/plugin-tools/src/index.js';
import workflowPlugin from '../../packages/plugin-workflow/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { type MemoryFiles, memoryStorage } from '../fixtures/memory-files.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';

// ════════════════════════════════════════════════════════════
// cron、interval、once 与事件触发从本插件激活起就开始，不等别的插件：一个插件初始化一直不结束时，到点的 cron 与 interval 照样
// 触发，过期的 once（定义目录里的）照样补触发一次、记下 firedAt，事件来了照样触发。触发器排上之后的停用、启用与同一个 id 的
// 覆盖各只排一份。
// 真 tools 与 workflow + 初始化一直不结束的插件 + 内存 storage + 记下订阅的假 cron-engine。
// ════════════════════════════════════════════════════════════

const RUNS = 'pluginData:/workflow-runs.json';
const PAST = '2026-01-01T00:00:00.000Z';

const def = (id: string, trigger: WorkflowDef['trigger']): WorkflowDef => ({
  id,
  trigger,
  nodes: [{ id: 'a', type: 'tool', tool: 'zz_count' }],
});
/** 定义目录里的几条定义（JSON 也是合法的 YAML） */
const dir = (...defs: WorkflowDef[]): MemoryFiles =>
  new Map(defs.map(d => [`workspace:/workflows/${d.id}.yaml`, JSON.stringify(d)]));

/** 过期的 once 排 0ms 定时器，运行是异步的：等一个更晚的定时器 */
const settle = () => new Promise(r => setTimeout(r, 50));

const waitUntil = async (pred: () => boolean, timeoutMs = 3000): Promise<boolean> => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (pred()) return true;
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
 * 启动一个实例：内存 storage（运行历史在 pluginData 根）、真 tools 与 workflow、假 cron-engine（tick 调一遍当前的订阅）。
 * slow 为真时先登记一个初始化一直不结束的插件
 */
async function boot(files: MemoryFiles, slow = false) {
  const instance = new App({ logLevel: 'error' });
  app = instance;
  await registerHubs(instance);
  const host = instance.bind({ provide, services, tools: toolsService });
  host.provide.use(storage, memoryStorage(files));
  const subscribed = new Set<() => void>();
  host.provide.use(cronEngine, {
    subscribe: (_expr: string, fn: () => void) => {
      subscribed.add(fn);
      return () => subscribed.delete(fn);
    },
    validate: () => ({ ok: true }),
    nextFireTime: () => null,
  } as never);
  // tools 的必需依赖：会话设置的替身，各会话没有自己的值
  await instance.plugin(sessionValuesPlugin({}));
  await instance.plugins.register(toolsPlugin, {});
  let calls = 0;
  host.tools.use.register({
    definition: {
      type: 'function',
      function: { name: 'zz_count', description: '计数', parameters: { type: 'object', properties: {} } },
    },
    handler: async () => {
      calls++;
      return { content: 'ok' };
    },
    policy: { level: 0, confirm: false },
  });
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
  await instance.plugins.register(workflowPlugin, { enableTools: false, runsFile: RUNS });
  if (instance.plugins.getPlugin(workflowPlugin.name)?.state !== 'active') throw new Error('前置：workflow 已激活');
  if (slow && instance.plugins.getPlugin('zz-slow')?.state !== 'activating') throw new Error('前置：zz-slow 在初始化');
  const service = host.services.use.get(workflow);
  if (!service) throw new Error('前置：workflow 服务已提供');
  return {
    app: instance,
    service,
    calls: () => calls,
    /** 跑过的编排 id，按 id 排 */
    ran: () =>
      service
        .listRuns()
        .map(run => run.workflowId)
        .sort(),
    /** 运行历史文件里的 once 记录（还没落盘视为空） */
    onceFired: (): Record<string, number> => JSON.parse(String(files.get(RUNS) ?? '{}')).onceFired ?? {},
    subscriptions: () => subscribed.size,
    tick: () => {
      for (const fn of [...subscribed]) fn();
    },
  };
}

describe('workflow：定时与事件触发不等别的插件', () => {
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
    expect(await waitUntil(() => booted.calls() >= 1)).toBe(true);
    expect(await waitUntil(() => typeof booted.onceFired()['zz-once'] === 'number')).toBe(true);

    booted.tick();
    await booted.app.bind({ events }).events.use.emit('zz:plain');
    expect(await waitUntil(() => booted.calls() >= 4)).toBe(true);
    await settle();
    expect(booted.ran()).toEqual(['zz-cron', 'zz-every', 'zz-on', 'zz-once']);
    expect(booted.app.plugins.getPlugin('zz-slow')?.state).toBe('activating');
  });

  it('停用的定义到点不触发；停用再启用的照常触发，只排一份', async () => {
    const off = def('zz-off', { type: 'cron', expr: '* * * * *' });
    const back = def('zz-back', { type: 'interval', seconds: 60 });
    const booted = await boot(dir(off, back));
    await booted.service.defineWorkflow({ ...off, enabled: false }, { persist: false });
    await booted.service.defineWorkflow({ ...back, enabled: false }, { persist: false });
    await booted.service.defineWorkflow(back, { persist: false });

    expect(booted.subscriptions()).toBe(1);
    booted.tick();
    expect(await waitUntil(() => booted.calls() >= 1)).toBe(true);
    await settle();
    expect(booted.ran()).toEqual(['zz-back']);
  });

  it('把同一个 id 覆盖成另一种定时触发：按新的触发器触发，旧的不触发，各只排一份', async () => {
    const booted = await boot(
      dir(
        def('zz-later', { type: 'once', runAt: '2099-01-01T00:00:00.000Z' }),
        def('zz-cron', { type: 'cron', expr: '* * * * *' }),
      ),
    );
    await booted.service.defineWorkflow(def('zz-later', { type: 'cron', expr: '* * * * *' }), { persist: false });
    await booted.service.defineWorkflow(def('zz-cron', { type: 'interval', seconds: 60 }), { persist: false });
    expect(booted.subscriptions()).toBe(2);

    booted.tick();
    expect(await waitUntil(() => booted.calls() >= 2)).toBe(true);
    await settle();
    const sources = booted.service.listRuns().map(run => `${run.workflowId} ${run.triggerSource}`);
    expect(sources.sort()).toEqual(['zz-cron interval:60s', 'zz-later cron:* * * * *']);
  });

  it('本插件停用之后不触发任何流程，不留 cron 订阅', async () => {
    const booted = await boot(
      dir(def('zz-cron', { type: 'cron', expr: '* * * * *' }), def('zz-every', { type: 'interval', seconds: 60 })),
    );
    expect(booted.subscriptions()).toBe(2);
    expect(await booted.app.plugins.disable(workflowPlugin.name)).toBe(true);

    booted.tick();
    await settle();
    expect(booted.subscriptions()).toBe(0);
    expect(booted.calls()).toBe(0);
    expect(booted.ran()).toEqual([]);
  });
});
