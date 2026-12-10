import { afterEach, describe, expect, it } from 'vitest';
import { commands as commandsService } from '../../packages/api-commands/src/index.js';
import { gateway } from '../../packages/api-gateway/src/index.js';
import { reach } from '../../packages/api-reach/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import commandsPlugin from '../../packages/plugin-commands/src/index.js';
import toolSystem from '../../packages/plugin-tool-system/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-storage.js';
import { registerNetwork } from '../fixtures/network.js';
import { makeToolRegistry } from '../fixtures/tool-registry.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// /tools 列开着的工具组：缺 storage、process 的照列（调用时才报服务不可用），回复不带表情与勾。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

describe('/tools', () => {
  it('shell 开着但没有 process 服务：照列 shell', async () => {
    const app = new App({ logger: silentLogger() });
    apps.push(app);
    await registerHubs(app);
    const host = app.bind({ provide, commands: commandsService });
    host.provide.use(gateway, { ingressMessage: async () => {}, dispatchOutbound: async () => {} });
    host.provide.use(tools, makeToolRegistry(app.logger));
    host.provide.use(storage, memoryStorage().service as never);
    // tool-system 的必需依赖，只为让它激活
    host.provide.use(reach, {} as never);
    host.provide.use(sessionManager, {} as never);
    await app.plugins.register(commandsPlugin, {});
    await registerNetwork(app);
    await app.plugins.register(toolSystem);

    const cmd = host.commands.use.getAll().find(c => c.name === 'tools');
    if (!cmd?.handler) throw new Error('/tools 未注册');
    const out = await cmd.handler({
      session: {
        sessionId: 's',
        platform: 'webui',
        userId: 'u1',
        people: [{ platform: 'webui', userId: 'u1' }],
        sessionType: 'private',
        raw: '/tools',
      },
      options: {},
    });
    expect(String(toSource(out))).toBe(['机器交互工具：', '  shell', '  file', '  system', '  http'].join('\n'));
  });
});
