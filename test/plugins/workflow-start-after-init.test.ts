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
import { deferred } from '../helpers/deferred.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

// ════════════════════════════════════════════════════════════
// cron、interval、once 触发从没有正在初始化的插件那一刻开始：运行要调别的插件的工具、往会话里发消息，它们可能
// 比本插件晚初始化完，重启中的也要关完再起。之前到点的 cron 与 interval 不触发；过期的 once（定义目录里的与初始化期间定义的）
// 等到那一刻触发一次，之前不记下 firedAt：那之前停机或重载本插件的，之后照常触发。定义从本插件激活起就在列表里。
// 真 tools 与 workflow + 初始化停在半途的插件（放行之前一直在初始化）+ 内存 storage + 记下订阅的假 cron-engine。
// ════════════════════════════════════════════════════════════

const RUNS = 'pluginData:/workflow-runs.json';
const PAST = '2026-01-01T00:00:00.000Z';

const def = (id: string, trigger: WorkflowDef['trigger']): WorkflowDef => ({
  id,
  trigger,
  nodes: [{ id: 'a', type: 'tool', tool: 'zz_count' }],
});
/** 定义目录里一个过期的 once（JSON 也是合法的 YAML） */
const seeded = (): MemoryFiles =>
  new Map([['workspace:/workflows/zz-once.yaml', JSON.stringify(def('zz-once', { type: 'once', runAt: PAST }))]]);

/** 过期的 once 排 0ms 定时器，运行是异步的：等一个更晚的定时器 */
const settle = () => new Promise(r => setTimeout(r, 50));
/** 让出两轮宏任务：只绕微任务的通知与开始触发在这之前都已做完 */
const turns = () => new Promise<void>(r => setImmediate(() => setImmediate(r)));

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
 * slow 为真时先登记一个初始化停在半途的插件，finishInit 放行它
 */
async function boot(files: MemoryFiles, slow: boolean) {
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
  });
  let release = () => {};
  if (slow) {
    const released = new Promise<void>(resolve => {
      release = resolve;
    });
    void instance.plugins.register(
      definePlugin({
        name: 'zz-slow',
        uses: { lifecycle },
        apply: caps =>
          new Promise<void>(resolve => {
            void released.then(resolve);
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
    async finishInit() {
      release();
      await pluginsSettled(instance);
    },
  };
}

describe('workflow：cron、interval、once 等别的插件都初始化完才开始触发', () => {
  it('过期的 once 在别的插件初始化完之前不触发、不记下，之后触发一次', async () => {
    const booted = await boot(seeded(), true);
    await settle();
    expect(booted.calls()).toBe(0);
    expect(booted.ran()).toEqual([]);
    expect(booted.onceFired()).toEqual({});

    await booted.finishInit();
    expect(await waitUntil(() => booted.calls() >= 1)).toBe(true);
    await settle();
    expect(booted.ran()).toEqual(['zz-once']);
    expect(await waitUntil(() => typeof booted.onceFired()['zz-once'] === 'number')).toBe(true);
  });

  it('别的插件初始化完之前停机：过期的 once 不记为触发过，下次启动触发一次', async () => {
    const files = seeded();
    const first = await boot(files, true);
    await settle();
    await first.app.stop();
    expect(first.calls()).toBe(0);
    expect(first.onceFired()).toEqual({});

    const second = await boot(files, false);
    expect(await waitUntil(() => second.calls() >= 1)).toBe(true);
    await settle();
    expect(second.ran()).toEqual(['zz-once']);
  });

  it('别的插件初始化完之前重载本插件：过期的 once 不记为触发过，新实例在那一刻触发一次', async () => {
    const booted = await boot(seeded(), true);
    await booted.app.plugins.reload(workflowPlugin.name);
    await settle();
    expect(booted.calls()).toBe(0);
    expect(booted.onceFired()).toEqual({});

    await booted.finishInit();
    expect(await waitUntil(() => booted.calls() >= 1)).toBe(true);
    await settle();
    expect(booted.calls()).toBe(1);
  });

  it('有插件停用之后清理不返回、一直显示正在关：重载的本插件照常开始，不被它挡住', async () => {
    const booted = await boot(
      new Map([
        ['workspace:/workflows/zz-cron.yaml', JSON.stringify(def('zz-cron', { type: 'cron', expr: '* * * * *' }))],
      ]),
      false,
    );
    await pluginsSettled(booted.app);
    if (booted.subscriptions() !== 1) throw new Error('前置：cron 已排上');
    const closing = deferred();
    const stuck = definePlugin({
      name: 'zz-stuck',
      uses: { lifecycle },
      apply({ lifecycle }) {
        lifecycle.use.onDispose(() => closing.promise);
      },
    });
    await booted.app.plugins.register(stuck, {});
    const disabling = booted.app.plugins.disable(stuck.name);
    await booted.app.plugins.reload(workflowPlugin.name);
    await turns();
    const whileClosing = [booted.app.plugins.getPlugin(stuck.name)?.state, booted.subscriptions()];

    closing.resolve();
    await disabling;
    expect(whileClosing).toEqual(['deactivating', 1]);
  });

  it('定义从本插件激活起就在列表里：别的插件还在初始化时照样列出', async () => {
    const { service } = await boot(seeded(), true);
    expect(service.listWorkflows().map(d => d.id)).toEqual(['zz-once']);
  });

  it('手动运行不等别的插件：还有插件在初始化时照常运行', async () => {
    const booted = await boot(new Map(), true);
    await booted.service.defineWorkflow(def('zz-cron', { type: 'cron', expr: '* * * * *' }), { persist: false });
    expect((await booted.service.runWorkflow('zz-cron')).status).toBe('success');
    expect(booted.calls()).toBe(1);
  });

  it('cron 与 interval 在别的插件初始化完之前到点不触发，之后照常', async () => {
    const files: MemoryFiles = new Map([
      ['workspace:/workflows/zz-cron.yaml', JSON.stringify(def('zz-cron', { type: 'cron', expr: '* * * * *' }))],
      ['workspace:/workflows/zz-every.yaml', JSON.stringify(def('zz-every', { type: 'interval', seconds: 60 }))],
    ]);
    const booted = await boot(files, true);
    booted.tick();
    await settle();
    expect(booted.calls()).toBe(0);

    await booted.finishInit();
    booted.tick();
    expect(await waitUntil(() => booted.calls() >= 2)).toBe(true);
    await settle();
    expect(booted.ran()).toEqual(['zz-cron', 'zz-every']);
  });

  it('初始化期间经服务定义的 once 同样等到那一刻触发；那之前删掉的不触发，之后同 id 重建照常触发', async () => {
    const booted = await boot(new Map(), true);
    await booted.service.defineWorkflow(def('zz-late', { type: 'once', runAt: PAST }), { persist: false });
    await booted.service.defineWorkflow(def('zz-removed', { type: 'once', runAt: PAST }), { persist: false });
    expect(await booted.service.removeWorkflow('zz-removed')).toBe(true);
    await settle();
    expect(booted.calls()).toBe(0);

    await booted.finishInit();
    expect(await waitUntil(() => booted.calls() >= 1)).toBe(true);
    await settle();
    expect(booted.ran()).toEqual(['zz-late']);

    // 删掉的没有留下 once 记录：同 id 重建算新工作流，照常触发一次
    await booted.service.defineWorkflow(def('zz-removed', { type: 'once', runAt: PAST }), { persist: false });
    expect(await waitUntil(() => booted.calls() >= 2)).toBe(true);
    expect(booted.ran()).toEqual(['zz-late', 'zz-removed']);
  });

  it('开始之前停用的定义开始之后到点不触发；停用再启用的照常触发，只排一份', async () => {
    const off = def('zz-off', { type: 'cron', expr: '* * * * *' });
    const back = def('zz-back', { type: 'interval', seconds: 60 });
    const booted = await boot(
      new Map([
        ['workspace:/workflows/zz-off.yaml', JSON.stringify(off)],
        ['workspace:/workflows/zz-back.yaml', JSON.stringify(back)],
      ]),
      true,
    );
    await booted.service.defineWorkflow({ ...off, enabled: false }, { persist: false });
    await booted.service.defineWorkflow({ ...back, enabled: false }, { persist: false });
    await booted.service.defineWorkflow(back, { persist: false });

    await booted.finishInit();
    expect(booted.subscriptions()).toBe(1);
    booted.tick();
    expect(await waitUntil(() => booted.calls() >= 1)).toBe(true);
    await settle();
    expect(booted.ran()).toEqual(['zz-back']);
  });

  it('开始之前把同一个 id 覆盖成另一种定时触发：开始之后按新的触发器触发，旧的不触发，各只排一份', async () => {
    const files = seeded();
    files.set('workspace:/workflows/zz-cron.yaml', JSON.stringify(def('zz-cron', { type: 'cron', expr: '* * * * *' })));
    const booted = await boot(files, true);
    await booted.service.defineWorkflow(def('zz-once', { type: 'cron', expr: '* * * * *' }), { persist: false });
    await booted.service.defineWorkflow(def('zz-cron', { type: 'interval', seconds: 60 }), { persist: false });

    await booted.finishInit();
    await settle();
    expect(booted.calls()).toBe(0);
    expect(booted.onceFired()).toEqual({});
    expect(booted.subscriptions()).toBe(2);

    booted.tick();
    expect(await waitUntil(() => booted.calls() >= 2)).toBe(true);
    await settle();
    const sources = booted.service.listRuns().map(run => `${run.workflowId} ${run.triggerSource}`);
    expect(sources.sort()).toEqual(['zz-cron interval:60s', 'zz-once cron:* * * * *']);
  });

  it('开始之后别的插件再进入初始化（一直不返回）：cron 与 interval 照常触发，不撤掉也不重复排', async () => {
    const booted = await boot(
      new Map([
        ['workspace:/workflows/zz-cron.yaml', JSON.stringify(def('zz-cron', { type: 'cron', expr: '* * * * *' }))],
        ['workspace:/workflows/zz-every.yaml', JSON.stringify(def('zz-every', { type: 'interval', seconds: 60 }))],
      ]),
      true,
    );
    await booted.finishInit();
    void booted.app.plugins.register(
      definePlugin({
        name: 'zz-later',
        uses: { lifecycle },
        apply: caps =>
          new Promise<void>(resolve => {
            caps.lifecycle.use.signal.addEventListener('abort', () => resolve(), { once: true });
          }),
      }),
      {},
    );
    await settle();
    expect(booted.app.plugins.getPlugin('zz-later')?.state).toBe('activating');
    expect(booted.subscriptions()).toBe(2);

    booted.tick();
    expect(await waitUntil(() => booted.calls() >= 2)).toBe(true);
    await settle();
    expect(booted.ran()).toEqual(['zz-cron', 'zz-every']);
  });

  it('开始之前本插件被停用：别的插件初始化完之后不触发任何流程，不留 cron 订阅与定时器，不记下 once', async () => {
    // 过期的 once 排的是 0ms 定时器：留下的话这期间就会触发
    const files = seeded();
    files.set('workspace:/workflows/zz-cron.yaml', JSON.stringify(def('zz-cron', { type: 'cron', expr: '* * * * *' })));
    files.set('workspace:/workflows/zz-every.yaml', JSON.stringify(def('zz-every', { type: 'interval', seconds: 60 })));
    const booted = await boot(files, true);
    expect(await booted.app.plugins.disable(workflowPlugin.name)).toBe(true);

    await booted.finishInit();
    booted.tick();
    await settle();
    expect(booted.subscriptions()).toBe(0);
    expect(booted.calls()).toBe(0);
    expect(booted.ran()).toEqual([]);
    expect(booted.onceFired()).toEqual({});
  });

  it('事件触发不等别的插件：还有插件在初始化时，事件来了照常触发', async () => {
    // 事件名 'zz:plain' 经 declaration merging 登记在 test/fixtures/zz-events.ts
    const booted = await boot(
      new Map([
        ['workspace:/workflows/zz-on.yaml', JSON.stringify(def('zz-on', { type: 'event', event: 'zz:plain' }))],
      ]),
      true,
    );
    await booted.app.bind({ events }).events.use.emit('zz:plain');
    expect(await waitUntil(() => booted.calls() >= 1)).toBe(true);
    expect(booted.app.plugins.getPlugin('zz-slow')?.state).toBe('activating');
    expect(booted.ran()).toEqual(['zz-on']);
  });
});
