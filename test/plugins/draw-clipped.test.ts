import { afterEach, expect, it, vi } from 'vitest';
import { sessionAttachments } from '../../packages/api-media/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import drawPlugin from '../../packages/plugin-draw/src/index.js';
import { recordTools } from '../fixtures/bound-tools.js';
import { sizedPng } from '../fixtures/file-heads.js';
import { toolContext } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 画出来的内容高过上限、被裁掉一截时，两个绘图工具的结果写明裁到多高、原来多高；没裁的不写。离线渲染与 ffmpeg 是替身，
// 裁没裁由离线渲染交回，它自己怎么裁见 test/utils/offline-render-clip.test.ts。
// ════════════════════════════════════════════════════════════

const fake = vi.hoisted(() => ({ png: new Uint8Array(0), clippedFrom: undefined as number | undefined }));
vi.mock(import('../../packages/util-chromium/src/index.js'), async importOriginal => ({
  ...(await importOriginal()),
  OfflineRenderer: class {
    renderPng = async () => ({ png: fake.png, clippedFrom: fake.clippedFrom });
    renderFrames = async () => ({
      frames: [fake.png, fake.png],
      durationMs: 1000,
      animationCount: 1,
      clippedFrom: fake.clippedFrom,
    });
    dispose = async () => {};
  } as never,
}));

let app: App;
afterEach(() => app.stop());

it.each([
  ['draw_image', 2],
  ['draw_animation', 1],
])('%s：内容被裁掉一截时写明裁到多高、原来多高，没裁的不带 warnings', async (name, scale) => {
  app = new App({ logger: silentLogger() });
  const { service, handlers } = recordTools();
  const host = app.bind({ provide });
  host.provide.use(tools, service);
  host.provide.use(sessionAttachments, { write: async () => 'attachments:/s/draw.x.png' } as never);
  host.provide.use(storage, { writeFile: async () => {}, readFile: async () => new Uint8Array([1]) } as never);
  host.provide.use(processService, {
    makeTempDir: async () => ({ uri: 'tmp:/zz', path: '/zz-tmp', cleanup: async () => {} }),
    execFile: async () => ({ code: 0, signal: null, stdout: '', stderr: '' }),
  } as never);
  await app.plugins.register(drawPlugin, {});
  await vi.waitFor(() => expect(handlers.has(name)).toBe(true));
  const draw = async () =>
    JSON.parse(String(await handlers.get(name)!({ source: '<p>长卡片</p>' }, toolContext({ sessionId: 's' }))));

  fake.png = sizedPng(800 * scale, 1250 * scale);
  fake.clippedFrom = 3000;
  const clipped = await draw();
  expect(clipped).toMatchObject({ ref: expect.any(String), height: 1250, warnings: [expect.any(String)] });
  expect(clipped.warnings[0]).toContain('3000px');
  expect(clipped.warnings[0]).toContain('1250px');

  fake.clippedFrom = undefined;
  expect(await draw()).toMatchObject({ ref: expect.any(String), height: 1250 });
  expect(await draw()).not.toHaveProperty('warnings');
});
