import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { definePlugin, defineService, type Kernel, lifecycle, provide } from '../../packages/kernel/src/index.js';
import type { Logger } from '../../packages/schema-log/src/index.js';
import { closeActivations, spawnActivation } from '../helpers/activation.js';
import { deferred } from '../helpers/deferred.js';
import { activationHost, createInspectableKernel } from '../helpers/inspectable-kernel.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { reportTo } from '../helpers/report-to.js';

// ════════════════════════════════════════════════════════════
// 关闭的先后、等待 Promise、归属表与调度中复现过的契约违例，逐条转成回归测试。
// ════════════════════════════════════════════════════════════

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const tick = () => new Promise<void>(r => setImmediate(r));

const apps: Kernel[] = [];
const kernelCopies: string[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});
afterAll(() => {
  for (const dir of kernelCopies.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function world(options?: { logger?: Logger }) {
  const log: string[] = [];
  const saved: string[] = [];
  const warnings: string[] = [];
  const logger: Logger = options?.logger ?? {
    debug() {},
    info() {},
    warn: (...a: unknown[]) => void warnings.push(a.map(String).join(' ')),
    error: (...a: unknown[]) => void warnings.push(a.map(String).join(' ')),
    child: () => logger,
  };
  const app = createInspectableKernel({ report: reportTo(logger) });
  apps.push(app);
  return { app, log, saved, warnings };
}
type World = ReturnType<typeof world>;

interface Sink {
  save(data: string): void;
}
/** 关闭后 save 抛错的下层：用来证明「调用时它还活着」 */
const sinkPlugin = (w: World, descriptor: ReturnType<typeof defineService<Sink>>, name: string) =>
  definePlugin({
    name,
    uses: { provide, lifecycle },
    apply({ provide, lifecycle }) {
      let closed = false;
      provide.use(descriptor, {
        save(data) {
          if (closed) throw new Error(`${name} 已关闭`);
          w.saved.push(`${name}:${data}`);
        },
      });
      lifecycle.use.onDispose(() => {
        closed = true;
        w.log.push(`close:${name}`);
      });
    },
  });

describe('关闭的先后', () => {
  it('宿主的根最后关：插件清理时根提供的服务还在，根的清理在全部插件关完之后（规则 14）', async () => {
    const w = world();
    const store = defineService<Sink>('zz-aa-store');
    const host = w.app.bind({ provide, lifecycle });
    host.provide.use(store, { save: data => void w.saved.push(data) });
    host.lifecycle.use.onDispose(() => void w.log.push('close:root'));
    await w.app.plugins.register(
      definePlugin({
        name: 'plugin',
        uses: { store, lifecycle },
        apply({ store, lifecycle }) {
          lifecycle.use.onDispose(() => {
            store.use.save('plugin-last');
            w.log.push('close:plugin');
          });
        },
      }),
    );
    await pluginsSettled(w.app);
    await w.app.stop();
    expect(w.saved).toEqual(['plugin-last']);
    expect(w.log).toEqual(['close:plugin', 'close:root']);
  });

  it('required 依赖消失，一起被拿下的几个：使用方先于它 required 的提供者关完，与注册先后无关（规则 8、13）', async () => {
    for (const consumerFirst of [true, false]) {
      const w = world();
      const gate = defineService<object>('zz-aa-gate');
      const mem = defineService<Sink>('zz-aa-mem');
      const gatePlugin = definePlugin({
        name: 'gate',
        uses: { provide },
        apply: ({ provide }) => void provide.use(gate, {}),
      });
      const memPlugin = definePlugin({
        name: 'mem',
        uses: { gate, provide, lifecycle },
        apply({ provide, lifecycle }) {
          let closed = false;
          provide.use(mem, {
            save(data) {
              if (closed) throw new Error('mem 已关闭');
              w.saved.push(data);
            },
          });
          lifecycle.use.onDispose(() => {
            closed = true;
          });
        },
      });
      const agent = definePlugin({
        name: 'agent',
        uses: { gate, mem, lifecycle },
        apply({ mem, lifecycle }) {
          lifecycle.use.onDispose(() => mem.use.save('agent:last'));
        },
      });
      await w.app.plugins.register(gatePlugin);
      for (const plugin of consumerFirst ? [agent, memPlugin] : [memPlugin, agent])
        await w.app.plugins.register(plugin);
      await pluginsSettled(w.app);
      await w.app.plugins.disable('gate');
      await pluginsSettled(w.app);
      expect(w.saved, `consumerFirst=${consumerFirst} ${w.warnings.join(' | ')}`).toEqual(['agent:last']);
    }
  });

  it('依赖丢失、随之被拿下：站不住的插件一起被定下要关，使用方清理时它 required 的上游仍在（规则 8、13）', async () => {
    const w = world();
    const gate = defineService<object>('zz-aa-cascade-gate');
    const mem = defineService<Sink>('zz-aa-cascade-mem');
    const offGate = w.app.bind({ provide }).provide.use(gate, {});
    await w.app.plugins.register(
      definePlugin({
        name: 'mem',
        uses: { gate, provide, lifecycle },
        apply({ provide, lifecycle }) {
          let closed = false;
          provide.use(mem, {
            save(data) {
              if (closed) throw new Error('mem 已关闭');
              w.saved.push(data);
            },
          });
          lifecycle.use.onDispose(() => {
            closed = true;
          });
        },
      }),
    );
    await w.app.plugins.register(
      definePlugin({
        name: 'agent',
        uses: { mem, lifecycle },
        apply: ({ mem, lifecycle }) => void lifecycle.use.onDispose(() => mem.use.save('agent:last')),
      }),
    );
    await pluginsSettled(w.app);
    offGate(); // 非管理撤回：mem 丢了 gate，agent 自己没丢东西
    await pluginsSettled(w.app);
    expect(w.saved, w.warnings.join(' | ')).toEqual(['agent:last']);
    expect(w.app.plugins.getStatus().map(p => p.state)).toEqual(['pending', 'pending']);
  });

  it('依赖丢失、随之被拿下：已定下要关的提供者不算还在，使用方一起被定下，它清理时剩下的那一家还在（规则 8、13）', async () => {
    const w = world();
    const gate = defineService<object>('zz-aa-closing-gate');
    const mem = defineService<object>('zz-aa-closing-mem');
    const offGate = w.app.bind({ provide }).provide.use(gate, {});
    const seen: boolean[] = [];
    const memPlugin = (name: string, priority: number, cleanupMs: number) =>
      definePlugin({
        name,
        uses: { gate, provide, lifecycle },
        apply({ provide, lifecycle }) {
          provide.use(mem, {}, { priority });
          lifecycle.use.onDispose(() => sleep(cleanupMs));
        },
      });
    await Promise.all([
      w.app.plugins.register(memPlugin('backup', 0, 40)),
      w.app.plugins.register(memPlugin('main', 10, 0)),
      w.app.plugins.register(
        definePlugin({
          name: 'agent',
          uses: { mem, lifecycle },
          apply: ({ mem, lifecycle }) => void lifecycle.use.onDispose(() => void seen.push(mem.present)),
        }),
      ),
    ]);
    await pluginsSettled(w.app);
    const reloading = w.app.plugins.reload('backup');
    await sleep(2);
    offGate(); // main 丢了 gate；backup 已在关，agent 的 mem 没有站得住的提供者
    await reloading;
    await pluginsSettled(w.app);
    expect(seen, w.warnings.join(' | ')).toEqual([true]);
  });

  it('停机途中又来卸载一个提供者：被拒，提供者照旧等 required 它的使用方关完（规则 13、16）', async () => {
    const w = world();
    const store = defineService<Sink>('zz-aa-store2');
    const gate = deferred();
    await w.app.plugins.register(sinkPlugin(w, store, 'storage'));
    await w.app.plugins.register(
      definePlugin({
        name: 'consumer',
        uses: { store, lifecycle },
        apply({ store, lifecycle }) {
          lifecycle.use.onDispose(async () => {
            await gate.promise;
            store.use.save('last');
          });
        },
      }),
    );
    await pluginsSettled(w.app);
    const stopping = w.app.stop();
    await tick();
    const unloading = w.app.plugins.unload('storage');
    await sleep(10);
    expect(w.log, '使用方还卡在清理上，提供者不得先关').toEqual([]);
    gate.resolve();
    expect(await unloading).toBe(false);
    await stopping;
    expect(w.saved).toEqual(['storage:last']);
    expect(w.log).toEqual(['close:storage']);
  });
});

describe('等待业务交出来的 Promise', () => {
  it('清理回调里才登记的清理：就地执行，同样被等到', async () => {
    const w = world();
    const host = activationHost(w.app);
    const activation = spawnActivation(host, 'p');
    let finished = false;
    activation.resources.onDispose(() => {
      activation.resources.onDispose(async () => {
        await sleep(20);
        finished = true;
      });
    });
    await closeActivations(host, activation);
    expect(finished).toBe(true);
  });
});

describe('归属表（规则 3、11）', () => {
  it('register 回调里重入 add：换提供者重挂时每条只登记一次，关闭后枢纽清空', async () => {
    const w = world();
    interface Item {
      name: string;
      onRegister?: () => void;
    }
    const makeHub = () => {
      const live = new Map<number, string>();
      let seq = 0;
      return {
        names: () => [...live.values()].sort(),
        register(item: Item) {
          const id = ++seq;
          live.set(id, item.name);
          item.onRegister?.();
          return () => void live.delete(id);
        },
      };
    };
    type Hub = ReturnType<typeof makeHub>;
    const hub = defineService<Hub, { add(item: Item): () => void }>('zz-aa-hub', port => {
      const book = port.registrar<Item>({ key: item => item.name, register: (h, item) => h.register(item) });
      return { add: item => book.add(item) };
    });
    const host = w.app.bind({ provide }).provide;
    const hubA = makeHub();
    const hubB = makeHub();
    host.use(hub, hubA, { priority: 1, entryId: 'root/a' });
    let n = 0;
    await w.app.plugins.register(
      definePlugin({
        name: 'consumer',
        uses: { h: hub },
        apply({ h }) {
          h.use.add({ name: 'x', onRegister: () => void h.use.add({ name: `y${++n}` }) });
        },
      }),
    );
    await pluginsSettled(w.app);
    host.use(hub, hubB, { priority: 2, entryId: 'root/b' });
    await tick();
    const names = hubB.names();
    expect(new Set(names).size, `重复登记：${names}`).toBe(names.length);
    await w.app.plugins.unload('consumer');
    expect(hubA.names()).toEqual([]);
    expect(hubB.names()).toEqual([]);
  });
});

describe('调度与类型面（规则 15；接口约定「描述符」）', () => {
  it('另一份内核造的描述符与 optional 包装：注册时按 error 拒绝，定义时直接抛错，报错带装了两份内核的排查地址；provide 只按服务名登记、照常可用', async () => {
    type KernelNs = typeof import('../../packages/kernel/src/index.js');
    const srcRoot = fileURLToPath(new URL('../../packages/kernel/src', import.meta.url));
    const dir = mkdtempSync(join(tmpdir(), 'aalis-kernel-copy-'));
    kernelCopies.push(dir);
    cpSync(srcRoot, dir, { recursive: true });
    const B = (await import(`${pathToFileURL(join(dir, 'index.ts')).href}?copy=2`)) as KernelNs;
    const errors: string[] = [];
    const warns: string[] = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn: (...a: unknown[]) => void warns.push(a.map(String).join(' ')),
      error: (...a: unknown[]) => void errors.push(a.map(String).join(' ')),
      child: () => logger,
    };
    const w = world({ logger });
    // 另一份内核的 definePlugin 认得它自己造的描述符，能造出定义；交到宿主注册时被拒
    expect(
      w.app.plugins.register(B.definePlugin({ name: 'mixed', uses: { lifecycle: B.lifecycle }, apply() {} })),
    ).toBe(false);
    expect(
      w.app.plugins.register(
        B.definePlugin({ name: 'mixed-opt', uses: { x: B.optional(B.defineService('x')) }, apply() {} }),
      ),
    ).toBe(false);
    await tick(); // 管理器的日志推迟一个微任务交给宿主
    expect(errors.filter(l => l.includes('不是服务描述符') && l.includes('装了两份 @aalis/kernel'))).toHaveLength(2);
    expect(warns).toEqual([]);
    expect(w.app.plugins.getStatus()).toEqual([]);
    // 本份内核的 definePlugin 在定义时就拒绝另一份的描述符；排查指引给文档站地址：npm 装的项目里没有仓库的 docs/ 目录
    expect(() => definePlugin({ name: 'ours', uses: { lifecycle: B.lifecycle }, apply() {} })).toThrow(
      'https://aalis.acenyan.com/guide/third-party-plugin#two-cores',
    );
    // 外来描述符经 provide 发布：按服务名登记，本份的消费者照常用到
    const { provide: publish } = w.app.bind({ provide });
    publish.use(B.defineService<{ v: number }>('copy-svc'), { v: 1 });
    const ours = defineService<{ v: number }>('copy-svc');
    expect(w.app.bind({ ours }).ours.use.v).toBe(1);
  });
});
