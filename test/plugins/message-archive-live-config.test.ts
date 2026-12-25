import { afterEach, expect, it } from 'vitest';
import { messageArchive } from '../../packages/api-message-archive/src/index.js';
import { type App, hostConfig } from '../../packages/core/src/index.js';
import memoryInMemoryPlugin from '../../packages/plugin-memory-inmemory/src/index.js';
import messageArchivePlugin from '../../packages/plugin-message-archive/src/index.js';
import { LogHub } from '../../packages/schema-log/src/index.js';
import { hostedApp, registerFromDoc } from '../fixtures/app.js';
import { registerHubs, use } from '../fixtures/hubs.js';

// ════════════════════════════════════════════════════════════
// 归档调试日志的开关（debugLogs）改了当场生效：存档不重载，下一条就按新值记或不记。
// ════════════════════════════════════════════════════════════

const NAME = messageArchivePlugin.name;
const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

it('改归档调试日志的开关，存档不重载，下一条通知就按新值记', async () => {
  const hub = new LogHub();
  const debugged: string[] = [];
  hub.onEntry(({ message }) => {
    if (message.includes('notice 入档')) debugged.push(message);
  });
  const { app, store } = hostedApp({ logLevel: 'debug', plugins: { [NAME]: { debugLogs: false } } }, { logHub: hub });
  apps.push(app);
  await registerHubs(app);
  await use(app, memoryInMemoryPlugin);
  await registerFromDoc(app, store, messageArchivePlugin);
  const { hostConfig: host, messageArchive: archive } = app.bind({ hostConfig, messageArchive });
  /** 记一条平台通知，交回为它写了几条调试日志 */
  const notice = async (content: string) => {
    debugged.length = 0;
    await archive.use.archiveNotice?.({ sessionId: 's', noticeType: 'zz', content });
    return debugged.length;
  };
  expect(await notice('甲')).toBe(0);

  const switched = await host.use.applyPluginConfig(NAME, { debugLogs: true });
  expect(switched).toMatchObject({ status: 'applied', changed: true, reloaded: false });
  expect(await notice('乙')).toBe(1);

  await host.use.applyPluginConfig(NAME, { debugLogs: false });
  expect(await notice('丙')).toBe(0);
});
