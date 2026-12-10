import { afterEach, expect, it, vi } from 'vitest';
import { type ChatModelRequest, llm } from '../../packages/api-llm/src/index.js';
import { type MediaProcessor, media } from '../../packages/api-media/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, provide, services } from '../../packages/core/src/index.js';
import mediaPlugin from '../../packages/plugin-media/src/index.js';
import type { MediaServiceImpl } from '../../packages/plugin-media/src/service.js';
import { DefaultLogger, LogHub } from '../../packages/schema-log/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { loopbackOnly } from '../helpers/loopback-only.js';

// ════════════════════════════════════════════════════════════
// 网址形式的图片由 media 在本机经网络服务取回，读到图片的字节才交给模型；读不到的不把网址交给识别模型或主模型的提供方
// 去取（取的地方不受出口策略管），这张丢掉并告警。网址是私网地址，被网络服务的出口策略直接拒，不产生连接：网络服务判过之后
// 才调的全局 fetch 换成只记不连的替身，一次也不该被调到
// ════════════════════════════════════════════════════════════

const URL_IMAGE = 'http://10.0.0.1/cat.png';

loopbackOnly();

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllGlobals();
});

async function mediaWithVision() {
  const fetched = vi.fn(async () => {
    throw new Error('替身不连网');
  });
  vi.stubGlobal('fetch', fetched);
  const hub = new LogHub();
  const warns: string[] = [];
  hub.onEntry(entry => {
    if (entry.level === 'warn') warns.push(entry.message);
  });
  const app = new App({ logger: new DefaultLogger('app', 'warn', hub) });
  cleanups.push(() => app.stop());
  await registerHubs(app);
  const host = app.bind({ provide, services });
  const requests: ChatModelRequest[] = [];
  host.provide.use(
    llm,
    {
      id: 'fake/vision',
      capabilities: ['vision'],
      chat: async (request: ChatModelRequest) => {
        requests.push(request);
        return { content: '一只猫' };
      },
    } as never,
    { entryId: 'fake/vision' },
  );
  // 本用例不起子进程、不读写存储：网址图读不到字节，到不了抽帧与落盘
  host.provide.use(processService, {} as never);
  host.provide.use(sessionManager, sessionTableManager([]));
  host.provide.use(storage, {} as never);
  await registerNetwork(app);
  await app.plugins.register(mediaPlugin, { visionModel: { provider: 'fake', model: 'vision' } });
  const svc = host.services.use.get(media);
  if (!svc) throw new Error('没有登记出媒体服务');
  return { svc, requests, warns, fetched };
}

it('media 读不到字节的网址图不交给模型', async () => {
  const { svc, requests, warns, fetched } = await mediaWithVision();

  // 到达时识图：这张记成识别失败
  const msg = { sessionId: 's', platform: 'test', content: '', attachments: [{ kind: 'image', data: URL_IMAGE }] };
  const report = await svc.processMessage(msg as unknown as IncomingMessage);
  expect(report.successCount).toBe(0);
  expect((msg as { _attachmentDescriptions?: string[] })._attachmentDescriptions?.[0]).toMatch(/获取或识别失败/);
  // 直通主模型：这张丢掉
  const direct = svc as unknown as MediaServiceImpl;
  expect(await direct.transformModelImages([URL_IMAGE])).toEqual({
    images: [],
    failures: [{ reason: expect.stringContaining(URL_IMAGE), source: URL_IMAGE }],
  });
  // 按网址识图：报失败
  await expect(svc.describeImage(URL_IMAGE, { noCache: true })).rejects.toThrow();

  expect(requests).toEqual([]);
  expect(fetched).not.toHaveBeenCalled();
  // 到达识图告警一次；直通交回原因（由调用方写进正文、记 error）；按网址识图的失败抛给调用方
  expect(warns.filter(message => message.includes(URL_IMAGE))).toHaveLength(1);
});

it('识别处理器取网址图时随调用方的中止信号停下，抛中止原因', async () => {
  const { svc, requests } = await mediaWithVision();
  const vision = (svc as unknown as { pickProcessor(cap: 'vision'): MediaProcessor | undefined }).pickProcessor(
    'vision',
  );
  const reason = new Error('调用方不等了');
  await expect(
    vision?.describe?.({
      attachments: [{ kind: 'image', data: URL_IMAGE }],
      mode: 'single',
      signal: AbortSignal.abort(reason),
    }),
  ).rejects.toBe(reason);
  expect(requests).toEqual([]);
});
