import { afterEach, describe, expect, it } from 'vitest';
import { reach } from '../../packages/api-reach/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import personaPlugin from '../../packages/plugin-persona/src/index.js';
import toolSystem from '../../packages/plugin-tool-system/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { makeToolRegistry } from '../fixtures/tool-registry.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// system_time 不看人设：人设往提示词里注入了当前时间，系统工具照样登记 system_time。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

describe('system_time', () => {
  it('人设开了时间注入时照样登记', async () => {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    const registry = makeToolRegistry(app.logger);
    const host = app.bind({ provide });
    host.provide.use(tools, registry);
    // persona 的必需依赖：空的内存存储
    host.provide.use(storage, memoryStorage(new Map()));
    // tool-system 的必需依赖，只为让它激活
    host.provide.use(reach, {} as never);
    host.provide.use(sessionManager, {} as never);
    await app.plugins.register(personaPlugin, { timeInjection: true });
    await registerNetwork(app);
    await app.plugins.register(toolSystem);
    expect(app.plugins.getPlugin(personaPlugin.name)?.state).toBe('active');
    expect(app.plugins.getPlugin(toolSystem.name)?.state).toBe('active');
    expect(registry.getAll().map(tool => tool.name)).toContain('system_time');
  });
});
