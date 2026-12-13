import { afterEach, describe, expect, it } from 'vitest';
import { definePlugin, defineService, Kernel, lifecycle, optional, provide } from '../../packages/kernel/src/index.js';
import type { Logger } from '../../packages/schema-log/src/index.js';
import { reportTo } from '../helpers/report-to.js';

// 宿主的根与插件互用：根等全部插件关完才开始关，插件清理时根的服务都还在；根经 app.bind 用插件的服务（required 也一样）
// 不让插件等它，根清理时插件都已关完、用不到它们的服务。

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

interface Store {
  save(data: string): void;
}
interface Sink {
  push(data: string): void;
}

function world() {
  const log: string[] = [];
  const saved: string[] = [];
  const lines: string[] = [];
  const record = (...a: unknown[]) => void lines.push(a.map(String).join(' '));
  const logger: Logger = { debug: record, info() {}, warn: record, error: record, child: () => logger };
  const app = new Kernel({ report: reportTo(logger) });
  apps.push(app);
  return { app, log, saved, knots: () => lines.filter(line => line.includes('互相等')) };
}

describe('关闭先后：宿主的根与插件互用（规则 13、14）', () => {
  it('根 required 用插件的服务：插件同样不等根，根清理时用不到它；不记互相等', async () => {
    const w = world();
    const store = defineService<Store>('ck-req-store');
    const root = w.app.bind({ store, lifecycle });
    await w.app.plugins.register(
      definePlugin({
        name: 'box',
        uses: { provide, lifecycle },
        apply({ provide, lifecycle }) {
          provide.use(store, { save: data => void w.saved.push(`box:${data}`) });
          lifecycle.use.onDispose(() => void w.log.push('plugin-close'));
        },
      }),
    );
    root.lifecycle.use.onDispose(() => void w.log.push(`root-close，store ${root.store.present ? '在' : '不在'}`));
    expect(w.app.plugins.getPlugin('box')?.state).toBe('active');
    await w.app.stop();
    expect(w.knots()).toEqual([]);
    expect(w.log).toEqual(['plugin-close', 'root-close，store 不在']);
  });

  it('根 optional 用插件、插件 required 根的服务：插件清理时根的服务还在，根清理时插件已关完；不记互相等', async () => {
    const w = world();
    const store = defineService<Store>('ck-pair-store');
    const sink = defineService<Sink>('ck-pair-sink');
    const box = definePlugin({
      name: 'box',
      uses: { sink, provide, lifecycle },
      apply({ sink, provide, lifecycle }) {
        provide.use(store, { save: data => void w.saved.push(`box:${data}`) });
        lifecycle.use.onDispose(() => {
          sink.use.push('box:last');
          w.log.push('plugin-close');
        });
      },
    });
    const root = w.app.bind({ store: optional(store), provide, lifecycle });
    root.provide.use(sink, { push: data => void w.saved.push(`sink:${data}`) });
    await w.app.plugins.register(box);
    root.lifecycle.use.onDispose(() => void w.log.push(`root-close，store ${root.store.present ? '在' : '不在'}`));
    expect(w.app.plugins.getPlugin('box')?.state).toBe('active');
    await w.app.stop();
    expect(w.knots()).toEqual([]);
    expect(w.saved).toEqual(['sink:box:last']);
    expect(w.log).toEqual(['plugin-close', 'root-close，store 不在']);
  });
});

describe('关闭先后：根、left、right 连成一条链，插件之间只有 left 对 right 的一条 optional（规则 13、14）', () => {
  it('根 optional 用 left、left optional 用 right、right required 根的服务：right 清理时根的服务还在，根清理时插件都已关完；不记互相等', async () => {
    const w = world();
    const g = defineService<Store>('ck-3-g');
    const l = defineService<Store>('ck-3-l');
    const r = defineService<Store>('ck-3-r');
    const left = definePlugin({
      name: 'left',
      uses: { r: optional(r), provide, lifecycle },
      apply({ provide, lifecycle }) {
        provide.use(l, { save: data => void w.saved.push(`L:${data}`) });
        lifecycle.use.onDispose(() => void w.log.push('left-close'));
      },
    });
    const right = definePlugin({
      name: 'right',
      uses: { g, provide, lifecycle },
      apply({ g, provide, lifecycle }) {
        provide.use(r, { save: data => void w.saved.push(`R:${data}`) });
        lifecycle.use.onDispose(() => {
          g.use.save('right:last');
          w.log.push('right-close');
        });
      },
    });
    const root = w.app.bind({ l: optional(l), provide, lifecycle });
    root.provide.use(g, { save: data => void w.saved.push(`G:${data}`) });
    await w.app.plugins.register(left);
    await w.app.plugins.register(right);
    root.lifecycle.use.onDispose(() => void w.log.push(`root-close，l ${root.l.present ? '在' : '不在'}`));
    expect(w.app.plugins.getPlugin('left')?.state).toBe('active');
    expect(w.app.plugins.getPlugin('right')?.state).toBe('active');
    await w.app.stop();
    expect(w.knots()).toEqual([]);
    expect(w.saved).toEqual(['G:right:last']);
    expect(w.log.slice(0, 2).sort()).toEqual(['left-close', 'right-close']);
    expect(w.log.slice(2)).toEqual(['root-close，l 不在']);
  });
});
