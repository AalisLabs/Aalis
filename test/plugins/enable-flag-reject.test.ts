import { afterEach, describe, expect, it } from 'vitest';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import memoryHistory from '../../packages/plugin-memory-history/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import userRelation from '../../packages/plugin-user-relation/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { sessionValuesPlugin } from '../fixtures/session-settings.js';
import { makeToolRegistry } from '../fixtures/tool-registry.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function boot() {
  const app = new App({ logLevel: 'error' });
  apps.push(app);
  await registerHubs(app);
  await app.plugin(memoryInMemory);
  expect(app.plugins.getPlugin(memoryInMemory.name)?.state).toBe('active');
  // 会话设置是 user-relation 的必需依赖：替身，各会话没有自己的值
  await app.plugin(sessionValuesPlugin({}));
  const registry = makeToolRegistry(app.logger);
  app.bind({ provide }).provide.use(tools, registry);
  return { app, registry };
}

describe('启用开关写成坏值时拒绝', () => {
  it.each([
    { plugin: memoryHistory, name: 'recent_messages' },
    { plugin: userRelation, name: 'user_relation_search_persons' },
  ] as const)('$plugin.name 合法配置确实向同一个 registry 登记工具', async ({ plugin, name }) => {
    const { app, registry } = await boot();
    await app.plugin(plugin);
    expect(app.plugins.getPlugin(plugin.name)?.state).toBe('active');
    expect(registry.getAll().map(tool => tool.name)).toContain(name);
  });

  it.each([
    { plugin: memoryHistory, config: { toolEnabled: 'false' } },
    { plugin: userRelation, config: { toolsEnabled: 'false' } },
    { plugin: userRelation, config: { extractionEnabled: 'false' } },
  ])('$plugin.name 拒绝坏值且不注册工具', async ({ plugin, config }) => {
    const { app, registry } = await boot();
    await app.plugin(plugin, config);
    await pluginsSettled(app);
    expect(app.plugins.getPlugin(plugin.name)?.state).toBe('error');
    expect(registry.getAll()).toEqual([]);
  });
});
