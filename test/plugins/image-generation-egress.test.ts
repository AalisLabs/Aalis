import { afterEach, expect, it } from 'vitest';
import { sessionAttachments, sessionAttachmentsUri } from '../../packages/api-media/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { type RegisteredTool, tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import imageGeneration from '../../packages/plugin-image-generation/src/index.js';
import { sizedPng } from '../fixtures/file-heads.js';
import { provideEvents } from '../fixtures/hubs.js';
import { type MemoryFiles, memoryStorage } from '../fixtures/memory-files.js';
import { registerNetwork } from '../fixtures/network.js';
import { sessionInfoOf } from '../fixtures/rooms.js';
import { sessionAttachmentsOver } from '../fixtures/session-attachments.js';
import { toolContext } from '../fixtures/tool-call.js';
import { fakeEgress } from '../helpers/fake-egress.js';
import { loopbackOnly } from '../helpers/loopback-only.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// plugin-image-generation 的出站都经网络服务、按本实例的出口走：从零画、改图连配置里的服务地址，应答里的图写成网址时取回来。
// 服务地址与图的网址写文档用地址 192.0.2.1、192.0.2.2，由假出口应答；用例只许连本机回环，没经出口的连接当场失败，不会连出去。
// 图的网址按出口策略判，不在只允许的端口里的不去连
// ════════════════════════════════════════════════════════════

loopbackOnly();

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const ROOM = 'onebot:10000:group:20001';
const PHOTO = `${sessionAttachmentsUri(ROOM)}/a.0123456789abcdef.png`;
/** 图像服务的应答：图写成网址 */
const drawnAt = (url: string) => JSON.stringify({ data: [{ url }] });

it('plugin-image-generation 的连接经它的出口', async () => {
  const egress = await fakeEgress({
    body: [
      drawnAt('http://192.0.2.2/a.png'),
      'x',
      drawnAt('http://192.0.2.2/b.png'),
      'x',
      drawnAt('http://192.0.2.2:81/c.png'),
    ],
  });
  cleanups.push(egress.close);
  const app = new App({ logger: silentLogger() });
  cleanups.push(() => app.stop());
  provideEvents(app);
  let tool: Omit<RegisteredTool, 'pluginName'> | undefined;
  const files: MemoryFiles = new Map([[PHOTO, sizedPng(100, 50)]]);
  const store = memoryStorage(files);
  const host = app.bind({ provide }).provide;
  host.use(tools, {
    register: (registered: Omit<RegisteredTool, 'pluginName'>) => {
      tool = registered;
      return () => {};
    },
    registerGroup: () => () => {},
  } as never);
  host.use(storage, store);
  host.use(sessionAttachments, sessionAttachmentsOver(store));
  const room = sessionInfoOf(ROOM);
  host.use(sessionManager, {
    getSession: (id: string) => (id === room.id ? room : undefined),
    listSessions: () => [room],
    canAccess: () => ({ ok: true, inRange: true, passive: true }),
  } as never);
  // 重编码照抄：这里只看连到哪
  host.use(processService, {
    makeTempDir: async () => ({ uri: 'tmp:/zz', path: 'tmp:/zz', cleanup: async () => {} }),
    execFile: async (_command: string, args: string[]) => {
      files.set(String(args.at(-1)), files.get(args[args.indexOf('-i') + 1]) as Uint8Array);
      return { code: 0, signal: null, stdout: '', stderr: '' };
    },
  } as never);
  await registerNetwork(app, {
    egresses: [{ name: 'out', url: egress.url }],
    instanceEgress: [{ instance: imageGeneration.name, egress: 'out' }],
    policy: { blockPrivate: false, allowedPorts: [80] },
  });
  await app.plugins.register(imageGeneration, { apiKey: 'k', baseUrl: 'http://192.0.2.1/v1' });
  const call = async (args: Record<string, unknown>) =>
    JSON.parse(String(await tool!.handler(args, toolContext({ sessionId: ROOM })))).error;

  // 假出口给的图不是图，取回之后报错：这里只看取图走了出口
  expect(await call({ prompt: '一只猫' })).toMatch(/^图像服务交回的不是一张完整的图/);
  expect(await call({ prompt: '换背景', images: [PHOTO] })).toMatch(/^图像服务交回的不是一张完整的图/);
  expect(await call({ prompt: '一只猫' })).toMatch(/端口 81/);

  expect(egress.hits.map(hit => hit.target)).toEqual([
    '192.0.2.1:80', // 从零画
    '192.0.2.2:80', // 取画好的图
    '192.0.2.1:80', // 改图
    '192.0.2.2:80', // 取改好的图
    '192.0.2.1:80', // 从零画，图写在不许连的端口上
  ]);
});
