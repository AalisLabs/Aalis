import { afterEach, describe, expect, it } from 'vitest';
import { definePlugin, defineService, Kernel, optional, provide } from '../../packages/kernel/src/index.js';
import type { Logger } from '../../packages/schema-log/src/index.js';
import { reportTo } from '../helpers/report-to.js';

// ════════════════════════════════════════════════════════════
// follow 统一错误政策：attach 抛错 = warn + 订阅保持，首挂与重挂同一策略。
// 半注册态（抛错逃出 follow 调用、无人持有退订）会让选中的那一家变了也再唤不醒回调。
// ════════════════════════════════════════════════════════════

const svc = defineService<{ v: number }>('__t:ws-err');
const flush = () => new Promise(r => setTimeout(r, 0));

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop().catch(() => {});
});

function makeWorld() {
  const lines: string[] = [];
  const logger: Logger = {
    warn: (m, e?) => {
      lines.push(`warn|${String(m)} ${e instanceof Error ? e.message : ''}`);
    },
    debug: () => {},
    info: () => {},
    error: () => {},
    child: () => logger,
  };
  const app = new Kernel({ report: reportTo(logger) });
  apps.push(app);
  return { app, host: app.bind({ provide }), lines };
}

describe('follow 统一错误政策', () => {
  it('首挂抛错：不逃逸出注册调用、返回可用 disposer、warn 点名、订阅保持（规则 4）', async () => {
    const { app, host, lines } = makeWorld();
    const offP = host.provide.use(svc, { v: 1 }, { entryId: 'p1' });

    let calls = 0;
    let off!: () => void;
    await app.plugins.register(
      definePlugin({
        name: 'watcher',
        uses: { x: optional(svc) },
        apply({ x }) {
          expect(() => {
            off = x.follow(() => {
              calls++;
              if (calls === 1) throw new Error('首挂爆炸');
            });
          }).not.toThrow();
        },
      }),
    );
    expect(app.plugins.getPlugin('watcher')?.state).toBe('active');
    expect(off).toBeTypeOf('function');
    expect(lines.find(l => l.includes('跟随回调抛错'))).toMatch(/^warn\|/);

    offP();
    host.provide.use(svc, { v: 2 }, { entryId: 'p2' });
    await flush();
    expect(calls).toBe(2);

    expect(() => off()).not.toThrow();
  });

  it('服务变更驱动的挂载抛错：记一条 warn（点出服务名与原因），订阅保持，下一次换人照常再挂（规则 4）', async () => {
    const { app, host, lines } = makeWorld();
    let calls = 0;
    await app.plugins.register(
      definePlugin({
        name: 'watcher',
        uses: { x: optional(svc) },
        apply({ x }) {
          x.follow(() => {
            calls++;
            if (calls === 1) throw new Error('重挂爆炸');
          });
        },
      }),
    );
    expect(app.plugins.getPlugin('watcher')?.state).toBe('active');
    expect(calls).toBe(0);

    const offP = host.provide.use(svc, { v: 1 }, { entryId: 'p1' });
    await flush();
    expect(calls).toBe(1);
    const warned = lines.filter(l => l.includes('跟随回调抛错'));
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatch(/^warn\|.*__t:ws-err 跟随回调抛错.*重挂爆炸$/);

    offP();
    host.provide.use(svc, { v: 2 }, { entryId: 'p2' });
    await flush();
    expect(calls).toBe(2);
  });

  it('成功路径回归：cleanup 在关闭时照常执行（规则 11）', async () => {
    const { app, host } = makeWorld();
    host.provide.use(svc, { v: 1 });
    const seen: string[] = [];
    await app.plugins.register(
      definePlugin({
        name: 'watcher',
        uses: { x: optional(svc) },
        apply({ x }) {
          x.follow(provider => {
            seen.push(`attach:${provider.v}`);
            return () => {
              seen.push('cleanup');
            };
          });
        },
      }),
    );
    expect(app.plugins.getPlugin('watcher')?.state).toBe('active');
    expect(seen).toEqual(['attach:1']);
    await app.plugins.unload('watcher');
    expect(seen).toEqual(['attach:1', 'cleanup']);
  });
});
