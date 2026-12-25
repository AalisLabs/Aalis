import { afterEach, describe, expect, it, vi } from 'vitest';
import { media as mediaService } from '../../packages/api-media/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import media from '../../packages/plugin-media/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { describedBy, descriptionsOf } from '../fixtures/service-ref.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { deferred } from '../helpers/deferred.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 描述缓存随激活走：先读回快照再登记媒体服务，写入后隔一阵存一次，关掉时再存一次，下一次激活读回来。存储是内存替身，
// 防抖用假时钟。
// ════════════════════════════════════════════════════════════

const SNAPSHOT = 'data:/media/descriptions.json';
const M = 'p/eye';
const image = (hash: string) => `attachments:/onebot_t_group_A/image.${hash}.jpg`;

const apps: App[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const app of apps.splice(0)) await app.stop();
});

/** 装上真插件；reading 给了时读快照等它 */
async function boot(reading?: Promise<void>) {
  const files = new Map<string, string>();
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, services });
  host.provide.use(processService, {} as never);
  host.provide.use(sessionManager, sessionTableManager([]));
  host.provide.use(storage, {
    readFile: async (uri: string) => {
      await reading;
      const saved = files.get(uri);
      if (saved === undefined) throw Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
      return saved;
    },
    writeFile: async (uri: string, data: string) => void files.set(uri, data),
  } as never);
  await registerNetwork(app);
  const registered = app.plugins.register(media, {});
  const service = () => host.services.use.get(mediaService);
  return { app, files, registered, service, descriptions: () => describedBy(descriptionsOf(service())) };
}

describe('描述缓存随激活走', () => {
  it('写入后隔一阵存一次；关掉时存下没存的，再启用读回来', async () => {
    const { app, files, registered, descriptions } = await boot();
    await registered;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    descriptions().remember(M, image('aaaa1111aaaa1111'), '第一张');
    expect(files.has(SNAPSHOT)).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(files.get(SNAPSHOT)).toContain('第一张');
    vi.useRealTimers();

    descriptions().remember(M, image('bbbb2222bbbb2222'), '第二张');
    await app.plugins.disable(media.name);
    expect(files.get(SNAPSHOT)).toContain('第二张');
    await app.plugins.enable(media.name);
    expect(descriptions().lookup(M, image('aaaa1111aaaa1111'))).toBe('第一张');
    expect(descriptions().lookup(M, image('bbbb2222bbbb2222'))).toBe('第二张');
  });

  it('快照读完才有媒体服务：第一条消息来时已经用得上', async () => {
    const reading = deferred();
    const { app, files, service, descriptions } = await boot(reading.promise);
    files.set(SNAPSHOT, JSON.stringify([[`${M}\ncccc3333cccc3333`, '上次识别的']]));
    await new Promise(resolve => setImmediate(resolve));
    expect(service()).toBeUndefined();
    reading.resolve();
    await vi.waitFor(() => expect(app.plugins.getPlugin(media.name)?.state).toBe('active'));
    expect(descriptions().lookup(M, image('cccc3333cccc3333'))).toBe('上次识别的');
  });
});
