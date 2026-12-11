import { afterEach, describe, expect, it } from 'vitest';
import { definePlugin, defineService, Kernel, lifecycle, provide, services } from '../../packages/kernel/src/index.js';
import type { Logger } from '../../packages/schema-log/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { knotIds } from '../helpers/knot-ids.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { reportTo } from '../helpers/report-to.js';

// ════════════════════════════════════════════════════════════
// 关闭数据链：Agent 把最后的数据交给 Memory，Memory 等异步落盘，Storage 最后关。
// 排序正确与业务持久化完成分别验证：用可控 Promise 阻塞写入，证明阻塞期间下层仍可用。
// 链上的依赖都是 required：提供者等 required 它所发布服务的使用方关完才开始关，使用方清理时下层都在。
// ════════════════════════════════════════════════════════════

interface Storage {
  write(data: string): Promise<void>;
}
interface Memory {
  save(data: string): Promise<void>;
}
const storage = defineService<Storage>('zz-storage');
const memory = defineService<Memory>('zz-memory');

interface World {
  log: string[];
  persisted: string[];
  warnings: string[];
  /** 挡住写入的 Promise：默认放行 */
  gate: Promise<void>;
  /** 头一次写入开始时落定 */
  writing: ReturnType<typeof deferred<void>>;
  storageClosed: boolean;
}

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

function makeApp(w: World) {
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (...a: unknown[]) => void w.warnings.push(a.map(String).join(' ')),
    error: (...a: unknown[]) => void w.warnings.push(a.map(String).join(' ')),
    child: () => logger,
  };
  const app = new Kernel({ report: reportTo(logger) });
  apps.push(app);
  return app;
}
const world = (): World => ({
  log: [],
  persisted: [],
  warnings: [],
  gate: Promise.resolve(),
  writing: deferred(),
  storageClosed: false,
});

const storagePlugin = (w: World) =>
  definePlugin({
    name: 'storage',
    uses: { provide, lifecycle },
    apply({ provide, lifecycle }) {
      provide.use(storage, {
        async write(data) {
          if (w.storageClosed) throw new Error('storage 已关闭');
          w.writing.resolve();
          await w.gate;
          if (w.storageClosed) throw new Error('storage 在写入途中被关闭');
          w.persisted.push(data);
        },
      });
      lifecycle.use.onDispose(() => {
        w.storageClosed = true;
        w.log.push('close:storage');
      });
    },
  });

const memoryPlugin = (w: World, name = 'memory', options?: { priority?: number }) =>
  definePlugin({
    name,
    uses: { storage, provide, lifecycle },
    apply({ storage, provide, lifecycle }) {
      const buffer: string[] = [];
      provide.use(memory, { save: async data => void buffer.push(data) }, options);
      lifecycle.use.onDispose(() => void w.log.push(`close:${name}`));
      // 清理按登记的逆序：先把缓冲落到下层并等它确认，此刻 storage 必须还活着
      lifecycle.use.onDispose(async () => {
        for (const data of buffer.splice(0)) await storage.use.write(`${name}:${data}`);
        w.log.push(`flushed:${name}`);
      }, `${name}:flush`);
    },
  });

const agentPlugin = (w: World) =>
  definePlugin({
    name: 'agent',
    uses: { memory, lifecycle },
    apply({ memory, lifecycle }) {
      lifecycle.use.onDispose(async () => {
        await memory.use.save('last-words');
        w.log.push('close:agent');
      });
    },
  });

describe('关闭数据链：使用方先关完、下层后开始关', () => {
  it('写入被阻塞期间下层依赖仍可用；放行后数据落盘，关闭顺序 agent → memory → storage（规则 3、12、13、16）', async () => {
    const w = world();
    const gate = deferred();
    w.gate = gate.promise;
    const app = makeApp(w);
    await app.plugins.register(storagePlugin(w));
    await app.plugins.register(memoryPlugin(w));
    await app.plugins.register(agentPlugin(w));
    expect(app.plugins.getStatus().map(status => status.state)).toEqual(['active', 'active', 'active']);
    const host = app.bind({ services });

    let stopped = false;
    const stopping = app.stop().then(() => {
      stopped = true;
    });
    await w.writing.promise;
    expect(stopped, '停机等业务交出来的 Promise').toBe(false);
    expect(w.storageClosed, '阻塞期间 storage 未关').toBe(false);
    expect(host.services.use.get(storage), '阻塞期间 storage 仍经容器可用').toBeDefined();
    expect(w.log, 'agent 已交出最后一笔并关完；memory 卡在落盘上').toEqual(['close:agent']);
    gate.resolve();
    await stopping;
    expect(w.persisted, 'agent 的最后一笔经 memory 落到了 storage').toEqual(['memory:last-words']);
    expect(w.log).toEqual(['close:agent', 'flushed:memory', 'close:memory', 'close:storage']);
  });

  it('落盘被拒绝：停机照常完成，失败出现在诊断里，不谎称已保存（规则 4）', async () => {
    const w = world();
    const gate = deferred();
    w.gate = gate.promise;
    const app = makeApp(w);
    await app.plugins.register(agentPlugin(w));
    await app.plugins.register(memoryPlugin(w));
    await app.plugins.register(storagePlugin(w));
    await pluginsSettled(app);
    const stopping = app.stop();
    await w.writing.promise;
    gate.reject(new Error('磁盘已满'));
    await stopping;
    expect(w.persisted).toEqual([]);
    expect(
      w.warnings.some(x => x.includes('memory:flush') && x.includes('磁盘已满')),
      w.warnings.join('\n'),
    ).toBe(true);
    expect(w.log.at(-1)).toBe('close:storage');
  });

  it('提供者换过人：同名服务的新旧两家提供者都等 required 它的消费者关完（规则 8、10、13）', async () => {
    const w = world();
    const app = makeApp(w);
    await app.plugins.register(agentPlugin(w));
    await app.plugins.register(storagePlugin(w));
    await app.plugins.register(memoryPlugin(w, 'memory-old', { priority: 1 }));
    // 让 writer 在运行期真的用到旧提供者，再让新提供者上线、成为选中的那一家
    await app.plugins.register(
      definePlugin({
        name: 'writer',
        uses: { memory, lifecycle },
        apply({ memory, lifecycle }) {
          void memory.use.save('via-old');
          lifecycle.use.onDispose(async () => {
            await memory.use.save('via-new');
            w.log.push('close:writer');
          });
        },
      }),
    );
    await app.plugins.register(memoryPlugin(w, 'memory-new', { priority: 9 }));
    await app.stop();
    const at = (x: string) => w.log.indexOf(x);
    expect(at('close:writer')).toBeGreaterThanOrEqual(0);
    expect(at('close:writer')).toBeLessThan(at('close:memory-old'));
    expect(at('close:writer')).toBeLessThan(at('close:memory-new'));
    expect(w.persisted.sort()).toEqual(['memory-new:last-words', 'memory-new:via-new', 'memory-old:via-old']);
  });

  it('required 互相等（选中的那一家换了造成）：a、b 合成一组一起开始关、记一条 warn，各自清理时对方的服务已不在；环外的 seed 等这一组关完，a 清理时 ping 仍由 seed 提供（规则 12、13）', async () => {
    const w = world();
    const app = makeApp(w);
    const ping = defineService<{ hit(): void }>('zz-rping');
    const pong = defineService<{ hit(): void }>('zz-rpong');
    await app.plugins.register(
      definePlugin({
        name: 'seed',
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          provide.use(ping, { hit() {} });
          lifecycle.use.onDispose(() => void w.log.push('close:seed'));
        },
      }),
    );
    await app.plugins.register(
      definePlugin({
        name: 'a',
        uses: { ping, provide, lifecycle },
        apply({ ping, provide, lifecycle }) {
          provide.use(pong, { hit() {} });
          lifecycle.use.onDispose(() => void w.log.push(`close:a ping=[${ping.list().map(entry => entry.id)}]`));
        },
      }),
    );
    // b 要 a 的 pong，又以更高优先级顶替了 a 所依赖的 ping：a ↔ b 两边都是 required
    await app.plugins.register(
      definePlugin({
        name: 'b',
        uses: { pong, provide, lifecycle },
        apply({ pong, provide, lifecycle }) {
          provide.use(ping, { hit() {} }, { priority: 10 });
          lifecycle.use.onDispose(() => void w.log.push(`close:b pong ${pong.present ? '在' : '不在'}`));
        },
      }),
    );
    await app.stop();
    const knots = w.warnings.filter(x => x.includes('互相等'));
    expect(knots).toHaveLength(1);
    expect(knotIds(knots[0])).toEqual(['a', 'b']);
    expect(w.log.slice(0, 2).sort()).toEqual(['close:a ping=[seed]', 'close:b pong 不在']);
    expect(w.log.slice(2)).toEqual(['close:seed']);
  });
});

describe('清理时自己经 registrar 登记到下层的条目已撤回（规则 1、12）', () => {
  it('上层清理时它 required 的下层还在、调用照常落到下层，但它登记在下层的确认回调已摘掉，收不到确认', async () => {
    const w = world();
    const app = makeApp(w);
    type Ack = (data: string) => void;
    /** 下层：保存后回调登记在它那里的确认函数；上层的登记经归属表，随它的激活撤回 */
    interface Saver {
      onSaved(ack: Ack): () => void;
      save(data: string): void;
    }
    const saver = defineService<Saver, Saver>('zz-saver', port => {
      const acks = port.registrar<Ack>({ key: () => 'ack', register: (lower, ack) => lower.onSaved(ack) });
      return { onSaved: ack => acks.add(ack), save: data => port.provider.save(data) };
    });
    const saves: string[] = [];
    await app.plugins.register(
      definePlugin({
        name: 'lower',
        uses: { provide },
        apply({ provide }) {
          const acks = new Set<Ack>();
          provide.use(saver, {
            onSaved: ack => {
              acks.add(ack);
              return () => void acks.delete(ack);
            },
            save: data => {
              saves.push(data);
              for (const ack of acks) ack(data);
            },
          });
        },
      }),
    );
    const acked: string[] = [];
    await app.plugins.register(
      definePlugin({
        name: 'upper',
        uses: { saver, lifecycle },
        apply({ saver, lifecycle }) {
          saver.use.onSaved(data => void acked.push(data));
          saver.use.save('while-active');
          lifecycle.use.onDispose(() => saver.use.save('in-dispose'));
        },
      }),
    );
    await app.plugins.unload('upper');
    expect(saves).toEqual(['while-active', 'in-dispose']);
    expect(acked, '在跑时收得到确认；清理时自己的登记已撤回').toEqual(['while-active']);
  });
});
