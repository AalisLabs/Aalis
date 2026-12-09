import { afterEach, expect, it } from 'vitest';
import { reach } from '../../packages/api-reach/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import office from '../../packages/plugin-office/src/index.js';
import { localDeps } from '../fixtures/local-deps.js';
import { registerNetwork } from '../fixtures/network.js';
import { toolContext } from '../fixtures/tool-call.js';
import { type FakeEgress, fakeEgress } from '../helpers/fake-egress.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// office 插入网址图片时经网络服务取不可信网址，走本实例的出口。目标写文档用地址 192.0.2.1，由假出口应答（正文是 GIF 的
// 文件头，按图片收下）；只放行公网地址为此关掉。工具登记与存储是替身
// ════════════════════════════════════════════════════════════

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

it('office 的连接经它的出口', async () => {
  const proxy: FakeEgress = await fakeEgress({ body: 'GIF89a' });
  cleanups.push(proxy.close);
  const app = new App({ logger: silentLogger() });
  cleanups.unshift(() => app.stop());
  const host = app.bind({ provide });
  const registered = new Map<string, Omit<RegisteredTool, 'pluginName'>>();
  host.provide.use(tools, {
    register(tool: Omit<RegisteredTool, 'pluginName'>) {
      registered.set(tool.definition.function.name, tool);
      return () => {};
    },
    registerGroup: () => () => {},
  } as never);
  host.provide.use(reach, localDeps('/w').reach);
  host.provide.use(storage, {} as never);
  await registerNetwork(app, {
    egresses: [{ name: 'fake', url: proxy.url }],
    instanceEgress: [{ instance: office.name, egress: 'fake' }],
    policy: { blockPrivate: false },
  });
  await app.plugins.register(office, {});
  const call = async (name: string, args: Record<string, unknown>) => {
    const tool = registered.get(name);
    if (!tool) throw new Error(`${name} 没有登记`);
    return String(await tool.handler(args, toolContext({ sessionId: 's', selection: undefined })));
  };

  const { docId } = JSON.parse(await call('doc_create', { filename: 'a.docx' }));
  expect(await call('doc_add_image', { docId, source: 'http://192.0.2.1/pic.gif' })).toContain('图片已添加');
  expect(proxy.hits.map(hit => hit.target)).toEqual(['192.0.2.1:80']);
});
