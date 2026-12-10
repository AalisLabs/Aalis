import { afterEach, expect, it } from 'vitest';
import { llm } from '../../packages/api-llm/src/index.js';
import { media } from '../../packages/api-media/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import mediaPlugin from '../../packages/plugin-media/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { fakeEgress } from '../helpers/fake-egress.js';
import { loopbackOnly } from '../helpers/loopback-only.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// plugin-media 取网址形式的图片都经网络服务、按本实例的出口走。图片网址写文档用地址 192.0.2.1，由假出口应答；用例
// 只许连本机回环，没经出口的连接当场失败，不会连出去
// ════════════════════════════════════════════════════════════

loopbackOnly();

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it('plugin-media 的连接经它的出口', async () => {
  const egress = await fakeEgress();
  cleanups.push(egress.close);
  const app = new App({ logger: silentLogger() });
  cleanups.push(() => app.stop());
  await registerHubs(app);
  const host = app.bind({ provide, services });
  host.provide.use(
    llm,
    {
      id: 'fake/vision',
      capabilities: ['vision'],
      chat: async () => ({ content: '一只猫' }),
    } as never,
    { entryId: 'fake/vision' },
  );
  // 本用例不起子进程、不读写存储：取回的正文不是图片，到不了抽帧与落盘
  host.provide.use(processService, {} as never);
  host.provide.use(sessionManager, sessionTableManager([]));
  host.provide.use(storage, {} as never);
  await registerNetwork(app, {
    egresses: [{ name: 'out', url: egress.url }],
    instanceEgress: [{ instance: mediaPlugin.name, egress: 'out' }],
    policy: { blockPrivate: false },
  });
  await app.plugins.register(mediaPlugin, { visionModel: { provider: 'fake', model: 'vision' } });
  const svc = host.services.use.get(media);
  if (!svc) throw new Error('没有登记出媒体服务');

  const msg = {
    sessionId: 's',
    platform: 'test',
    content: '',
    attachments: [{ kind: 'image', data: 'http://192.0.2.1/a.png' }],
  };
  await svc.processMessage(msg as unknown as IncomingMessage);
  await svc.describeImage('http://192.0.2.1/b.png', { noCache: true }).catch(() => undefined);

  expect(egress.hits.map(hit => hit.target)).toEqual([
    '192.0.2.1:80', // 到达时识图前取图
    '192.0.2.1:80', // 按网址识图前取图
  ]);
});
