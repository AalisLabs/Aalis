// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { network } from '../../packages/api-network/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { type App, provide } from '../../packages/core/src/index.js';
import browserPlugin from '../../packages/plugin-tool-browser/src/index.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { recordTools } from '../fixtures/bound-tools.js';
import { provideEvents } from '../fixtures/hubs.js';
import { toolContext } from '../fixtures/tool-call.js';
import { editConfig } from '../helpers/edit-config.js';

// ════════════════════════════════════════════════════════════
// 浏览器工具的「最大内容长度」改了当场生效，不重载插件：浏览器不关，开着的页面与登录态都在，下一次取正文按新的截。
// 浏览器是替身，正文在这份 document 上取。
// ════════════════════════════════════════════════════════════

const [launch, close] = vi.hoisted(() => [vi.fn(), vi.fn(async () => {})]);
vi.mock('../../packages/util-node-chromium/src/launch.js', async original => ({
  ...(await original<object>()),
  launchChromium: launch,
  closeChromium: close,
}));

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

it('改长度：页面还开着，下一次取正文按新的截断', async () => {
  const { app, store } = hostedApp({ plugins: { [browserPlugin.name]: { executablePath: process.execPath } } });
  apps.push(app);
  provideEvents(app);
  const { service, handlers } = recordTools();
  const host = app.bind({ provide });
  host.provide.use(tools, service);
  host.provide.use(network, { publicProxy: async () => 'stub' } as never);
  Object.defineProperty(document.body, 'innerText', { configurable: true, get: () => '一二三四五六' });
  const page = {
    mainFrame: () => ({
      isolatedRealm: () => ({
        evaluate: async (fn: (...args: unknown[]) => string, ...args: unknown[]) => fn(...args),
      }),
    }),
    on: () => {},
    setDefaultTimeout: () => {},
    goto: async () => {},
    url: () => 'https://a.invalid/',
    close: async () => {},
  };
  launch.mockResolvedValue({
    connected: true,
    on: () => {},
    createBrowserContext: async () => ({ newPage: async () => page, close: async () => {} }),
  });
  await registerFromDoc(app, store, browserPlugin);
  await editConfig(app, browserPlugin.name, {});
  const call = async (name: string, args: Record<string, unknown>) =>
    JSON.parse(await handlers.get(`browser_${name}`)!(args, toolContext({ sessionId: 's' })));

  const { pageId, text } = await call('navigate', { url: 'https://a.invalid/' });
  expect(text).toContain('一二三四五六');
  expect(await editConfig(app, browserPlugin.name, { maxContentLength: 3 }), '重载了').toBe(false);
  expect((await call('get_text', { pageId })).text).toContain('一二三\n... [内容已截断，共 6 字符]');
  expect(launch).toHaveBeenCalledTimes(1);
  expect(close).not.toHaveBeenCalled();
});
