import { afterEach, expect, it } from 'vitest';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { sessionAttachments } from '../../packages/api-media/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import fileReaderPlugin from '../../packages/plugin-file-reader/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { sessionAttachmentsOver } from '../fixtures/session-attachments.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { type FakeEgress, fakeEgress } from '../helpers/fake-egress.js';

// ════════════════════════════════════════════════════════════
// file-reader 下载附件的网址经网络服务取不可信网址，走本实例的出口。目标写文档用地址 192.0.2.1，由假出口应答；只放行
// 公网地址为此关掉，否则这个地址按策略拒绝
// ════════════════════════════════════════════════════════════

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

it('file-reader 的连接经它的出口', async () => {
  const proxy: FakeEgress = await fakeEgress({ body: 'via egress' });
  cleanups.push(proxy.close);
  const app = new App({ logLevel: 'error' });
  cleanups.unshift(() => app.stop());
  await registerHubs(app);
  const host = app.bind({ provide, hooks });
  const store = memoryStorage(new Map());
  host.provide.use(storage, store);
  host.provide.use(sessionAttachments, sessionAttachmentsOver(store));
  host.provide.use(sessionManager, sessionTableManager([]));
  await registerNetwork(app, {
    egresses: [{ name: 'fake', url: proxy.url }],
    instanceEgress: [{ instance: fileReaderPlugin.name, egress: 'fake' }],
    policy: { blockPrivate: false },
  });
  await app.plugin(fileReaderPlugin, {});

  const message: IncomingMessage = {
    content: '看看这个',
    sessionId: 's',
    platform: 'test',
    attachments: [{ kind: 'file', name: 'notes.txt', data: 'http://192.0.2.1/notes.txt' }],
  };
  await host.hooks.use.run('agent:input:before', { message }, async () => undefined);

  expect(proxy.hits.map(hit => hit.target)).toEqual(['192.0.2.1:80']);
  expect(message._attachmentDescriptions?.[0]).toContain('via egress');
});
