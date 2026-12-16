import { afterEach, describe, expect, it, vi } from 'vitest';
import { network } from '../../packages/api-network/src/index.js';
import {
  type App,
  type BoundOf,
  definePlugin,
  defineService,
  provide,
  type ServiceSelection,
} from '../../packages/core/src/index.js';
import webuiServerPlugin from '../../packages/plugin-webui-server/src/index.js';
import * as routes from '../../packages/plugin-webui-server/src/route.js';
import { hostedApp } from '../fixtures/app.js';
import { provideEvents } from '../fixtures/hubs.js';
import { provideMemoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { captureRoutes } from '../fixtures/webui-routes.js';
import { freePort, waitListening, webuiCookie } from '../helpers/net.js';

// ════════════════════════════════════════════════════════════
// 本插件偏好的管理面：POST / DELETE /api/plugins/:instanceId/services/:name/prefer 与全局偏好的路由同一套校验，
// 改运行态（只对那个插件）并写进配置文档落盘；插件列表的每项带它的本插件偏好
// ════════════════════════════════════════════════════════════

const TOKEN = 'plugin-prefer-test-token-00000000';

interface Who {
  who(): string;
}
const svc = defineService<Who>('zz-svc');
const providers = [
  ['zz-a', 10],
  ['zz-b', 0],
].map(([name, priority]) =>
  definePlugin({
    name: name as string,
    uses: { provide },
    apply({ provide }) {
      provide.use(svc, { who: () => name as string }, { priority: priority as number });
    },
  }),
);

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function start() {
  const saved: unknown[] = [];
  const { app, store } = hostedApp({}, { provider: { save: doc => void saved.push(doc) } });
  provideEvents(app);
  provideMemoryStorage(app);
  apps.push(app);
  for (const definition of providers) await app.plugins.register(definition);
  const selections: Record<string, ServiceSelection<Who>> = {};
  for (const name of ['zz-picky', 'zz-plain']) {
    const uses = { svc };
    await app.plugins.register(
      definePlugin({
        name,
        uses,
        apply(caps: BoundOf<typeof uses>) {
          selections[name] = caps.svc;
        },
      }),
    );
  }
  const port = await freePort();
  await registerNetwork(app);
  await app.plugins.register(webuiServerPlugin, {
    host: '127.0.0.1',
    port,
    autoOpen: false,
    tokenMode: 'fixed',
    fixedToken: TOKEN,
  });
  await waitListening(port);
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { cookie: webuiCookie(port, TOKEN), 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const chosen = (name: string) => selections[name].list().find(p => p.selected)?.id;
  /** 插件列表里这个插件的本插件偏好（或给的另一项） */
  const listed = async (name: string, field = 'servicePreferences') =>
    ((await call('GET', '/api/plugins')).body.plugins as Array<Record<string, unknown>>).find(
      p => p.instanceId === name,
    )?.[field];
  return { store, saved, call, chosen, listed };
}

describe('本插件偏好的 REST', () => {
  it('全局和实例偏好只收非空字符串，数组不能选中同名提供者', async () => {
    const save = vi.fn();
    const { app, store } = hostedApp({}, { provider: { save } });
    apps.push(app);
    provideMemoryStorage(app);
    for (const definition of providers) await app.plugins.register(definition);
    const { expressApp, invoke } = captureRoutes();
    const register = routes.route;
    const spy = vi
      .spyOn(routes, 'route')
      .mockImplementation((_app, key, ...handlers) => register(expressApp, key, ...handlers));
    try {
      app.bind({ provide }).provide.use(network, {
        serve: async () => {
          throw new Error('不监听端口');
        },
      } as never);
      await app.plugins.register(webuiServerPlugin, { autoOpen: false });
    } finally {
      spy.mockRestore();
    }
    for (const prefix of ['', '/plugins/:instanceId']) {
      const key = `POST /api${prefix}/services/:name/prefer`;
      const params = { name: 'zz-svc', ...(prefix ? { instanceId: 'zz-a' } : {}) };
      const scope = prefix ? { for: 'zz-a' } : {};
      save.mockClear();
      for (const contextId of [['zz-b'], 1, null, '   ']) {
        expect((await invoke(key, { params, body: { contextId } })).status).toBe(400);
      }
      expect(store.getServicePreferences(scope)).toEqual({});
      expect(save).not.toHaveBeenCalled();
      expect((await invoke(key, { params, body: { contextId: ' zz-b ' } })).status).toBe(200);
      expect(store.getServicePreferences(scope)).toEqual({ 'zz-svc': 'zz-b' });
    }
  });

  it('设：只对那个插件生效，写进文档并落盘，插件列表里看得到；清：回到全局的选择', async () => {
    const { store, saved, call, chosen, listed } = await start();
    const path = '/api/plugins/zz-picky/services/zz-svc/prefer';

    expect(await call('POST', path, { contextId: 'zz-b' })).toEqual({ status: 200, body: { ok: true } });
    expect([chosen('zz-picky'), chosen('zz-plain')]).toEqual(['zz-b', 'zz-a']);
    expect(store.getServicePreferences({ for: 'zz-picky' })).toEqual({ 'zz-svc': 'zz-b' });
    expect(store.getServicePreferences()).toEqual({});
    expect(saved).toHaveLength(1);
    expect(await listed('zz-picky')).toEqual({ 'zz-svc': 'zz-b' });
    expect(await listed('zz-plain')).toEqual({});

    expect(await call('DELETE', path)).toEqual({ status: 200, body: { ok: true } });
    expect(chosen('zz-picky')).toBe('zz-a');
    expect(store.getServicePreferences({ for: 'zz-picky' })).toEqual({});
    expect(saved).toHaveLength(2);
    expect(await listed('zz-picky')).toEqual({});
  });

  it('插件列表的每项带它声明的服务此刻落到的那一家与依据', async () => {
    const { call, listed } = await start();
    await call('POST', '/api/plugins/zz-picky/services/zz-svc/prefer', { contextId: 'zz-b' });
    expect(await listed('zz-picky', 'serviceSelections')).toEqual({ 'zz-svc': { contextId: 'zz-b', basis: 'plugin' } });
    expect(await listed('zz-plain', 'serviceSelections')).toEqual({ 'zz-svc': { contextId: 'zz-a', basis: 'rank' } });
    // 再设全局偏好指向同一家：没有本插件偏好的那个改按全局的选；有本插件偏好的，依据仍是它自己的
    await call('POST', '/api/services/zz-svc/prefer', { contextId: 'zz-b' });
    expect(await listed('zz-plain', 'serviceSelections')).toEqual({ 'zz-svc': { contextId: 'zz-b', basis: 'global' } });
    expect(await listed('zz-picky', 'serviceSelections')).toEqual({ 'zz-svc': { contextId: 'zz-b', basis: 'plugin' } });
  });

  it('没给 contextId 回 400；插件或提供者不在回 404，运行态与文档都不动', async () => {
    const { store, call, chosen } = await start();
    expect((await call('POST', '/api/plugins/zz-picky/services/zz-svc/prefer', {})).status).toBe(400);
    expect((await call('POST', '/api/plugins/zz-gone/services/zz-svc/prefer', { contextId: 'zz-b' })).status).toBe(404);
    expect(await call('POST', '/api/plugins/zz-picky/services/zz-svc/prefer', { contextId: 'zz-c' })).toEqual({
      status: 404,
      body: { error: '服务 zz-svc 没有 id 为 zz-c 的提供者' },
    });
    expect(chosen('zz-picky')).toBe('zz-a');
    expect(store.getAll().pluginServicePreferences).toBeUndefined();
  });
});
