// 句柄转发的调用一经发出就落在那一刻选中的提供者上：之后选中的换了人，这次调用照样在原来那一家上完成，下一次调用才到新的
// 那一家；换人不关原来那一家，也不重启使用方。

import { afterEach, describe, expect, it } from 'vitest';
import { definePlugin, defineService, Kernel, lifecycle, provide, services } from '../../packages/kernel/src/index.js';
import { deferred } from '../helpers/deferred.js';
import { reportTo } from '../helpers/report-to.js';
import { silentLogger } from '../helpers/silent-logger.js';

interface Store {
  fetch(): Promise<string>;
}
const store = defineService<Store>('zz-inflight-store');
const macrotask = () => new Promise(resolve => setTimeout(resolve, 0));

const apps: Kernel[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

const CONSUMER = 'zz-inflight-consumer';

async function world() {
  const app = new Kernel({ report: reportTo(silentLogger()) });
  apps.push(app);
  const host = app.bind({ services });
  const calls: string[] = [];
  const disposed: string[] = [];
  const gate = deferred<string>();
  const provider = (id: string, fetch: () => Promise<string>) =>
    definePlugin({
      name: `zz-inflight-${id}`,
      uses: { provide, lifecycle },
      apply({ provide, lifecycle }) {
        provide.use(
          store,
          {
            fetch() {
              calls.push(id);
              return fetch();
            },
          },
          { entryId: id },
        );
        lifecycle.use.onDispose(() => void disposed.push(id));
      },
    });
  await app.plugins.register(provider('a', () => gate.promise));
  await app.plugins.register(provider('b', async () => 'from-b'));
  host.services.use.prefer(store, 'a');
  let applies = 0;
  let handle!: Store;
  await app.plugins.register(
    definePlugin({
      name: CONSUMER,
      uses: { store },
      apply({ store }) {
        applies++;
        handle = store.use;
      },
    }),
  );
  return { app, host, calls, disposed, gate, handle, applies: () => applies };
}

describe('选中的换了人：已经开始的一次调用在原来那一家上完成，使用方不重启（规则 8；接口约定「句柄转发什么」）', () => {
  for (const [kind, switchToB] of [
    ['全局偏好', (host: Awaited<ReturnType<typeof world>>['host']) => host.services.use.prefer(store, 'b')],
    [
      '按插件偏好',
      (host: Awaited<ReturnType<typeof world>>['host']) => host.services.use.prefer(store, 'b', { for: CONSUMER }),
    ],
  ] as const) {
    it(`调用挂在 A 上时${kind}切到 B：这次的结果来自 A，下一次到 B；A 没有被关，使用方的 apply 只跑过一次`, async () => {
      const { app, host, calls, disposed, gate, handle, applies } = await world();
      const inFlight = handle.fetch();
      expect(calls).toEqual(['a']);
      switchToB(host);
      await macrotask();
      gate.resolve('from-a');
      expect(await inFlight).toBe('from-a');
      expect(await handle.fetch()).toBe('from-b');
      expect(calls).toEqual(['a', 'b']);
      expect(disposed).toEqual([]);
      expect(app.plugins.getPlugin('zz-inflight-a')?.state).toBe('active');
      expect(app.plugins.getPlugin(CONSUMER)?.state).toBe('active');
      expect(applies()).toBe(1);
    });
  }
});
