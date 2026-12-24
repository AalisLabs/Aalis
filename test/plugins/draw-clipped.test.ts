import { afterEach, expect, it, vi } from 'vitest';
import { sessionAttachments } from '../../packages/api-media/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import { tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import drawPlugin from '../../packages/plugin-draw/src/index.js';
import type { RenderRequest } from '../../packages/util-chromium/src/index.js';
import { recordTools } from '../fixtures/bound-tools.js';
import { sizedPng } from '../fixtures/file-heads.js';
import { toolContext } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 画出来的与标记里写的对不上时，绘图工具的结果在 warnings 里写明：
// - 内容高过上限、被裁掉一截时，两个工具都写明裁到多高、原来多高，画面跟着宽度缩放的把宽写成多少就画得全；比画布宽、右边没画
//   进去的，写明画到多宽、原来多宽，图要写 width:100%；
// - 动图被时长或帧数的上限截短时，写明原来多长、录了多长；
// - 动图没给时长、又有自动时长没算上的动画时，写明有几个、要录全就给时长。
// 都没有的不带 warnings。离线渲染与 ffmpeg 是替身，裁没裁、有几个没算上由离线渲染交回，它自己怎么裁、怎么数见
// test/utils/offline-render-clip.test.ts 与 chromium-animation.test.ts。
// ════════════════════════════════════════════════════════════

const fake = vi.hoisted(() => ({
  png: new Uint8Array(0),
  clippedFrom: undefined as number | undefined,
  clippedFromWidth: undefined as number | undefined,
  inexactCount: 0,
  truncatedFrom: undefined as number | undefined,
}));
vi.mock(import('../../packages/util-chromium/src/index.js'), async importOriginal => ({
  ...(await importOriginal()),
  OfflineRenderer: class {
    renderPng = async ({ entry }: RenderRequest) => ({
      png: fake.png,
      clippedFrom: fake.clippedFrom,
      clippedFromWidth: fake.clippedFromWidth,
      requested: [entry],
    });
    renderFrames = async ({ entry }: RenderRequest, { durationMs = 1000 }: { durationMs?: number }) => ({
      frames: [fake.png, fake.png],
      durationMs,
      animationCount: 1,
      inexactCount: fake.inexactCount,
      truncatedFrom: fake.truncatedFrom,
      clippedFrom: fake.clippedFrom,
      clippedFromWidth: fake.clippedFromWidth,
      requested: [entry],
    });
    dispose = async () => {};
  } as never,
}));

let app: App;
afterEach(() => app.stop());

/** 起绘图插件，交回调 name 这个工具的函数 */
async function setup(name: string) {
  app = new App({ logger: silentLogger() });
  const { service, handlers } = recordTools();
  const host = app.bind({ provide });
  host.provide.use(tools, service);
  host.provide.use(sessionAttachments, { write: async () => 'attachments:/s/draw.x.png' } as never);
  host.provide.use(sessionManager, {} as never);
  host.provide.use(storage, { writeFile: async () => {}, readFile: async () => new Uint8Array([1]) } as never);
  host.provide.use(processService, {
    makeTempDir: async () => ({ uri: 'tmp:/zz', path: '/zz-tmp', cleanup: async () => {} }),
    execFile: async () => ({ code: 0, signal: null, stdout: '', stderr: '' }),
  } as never);
  await app.plugins.register(drawPlugin, {});
  await vi.waitFor(() => expect(handlers.has(name)).toBe(true));
  return async (args: Record<string, unknown> = {}) =>
    JSON.parse(
      String(await handlers.get(name)!({ source: '<p>长卡片</p>', ...args }, toolContext({ sessionId: 's' }))),
    );
}

it.each([
  ['draw_image', 2],
  ['draw_animation', 1],
])('%s：内容被裁掉一截时写明裁到多高、原来多高，没裁的不带 warnings', async (name, scale) => {
  const draw = await setup(name);
  fake.png = sizedPng(800 * scale, 1250 * scale);
  fake.clippedFrom = 3000;
  const clipped = await draw();
  expect(clipped).toMatchObject({ ref: expect.any(String), height: 1250, warnings: [expect.any(String)] });
  expect(clipped.warnings[0]).toContain('3000px');
  expect(clipped.warnings[0]).toContain('1250px');
  // 宽 510 时内容高 1912.5，按同样的像素上限能画到 1960；宽 520 时 1950 对 1923，画不全
  expect(clipped.warnings[0]).toMatch(/width 写成 510 .*缩短内容/);

  fake.clippedFrom = undefined;
  expect(await draw()).toMatchObject({ ref: expect.any(String), height: 1250 });
  expect(await draw()).not.toHaveProperty('warnings');
});

it.each([
  ['draw_image', 2],
  ['draw_animation', 1],
])('%s：右边没画进去时写明画到多宽、原来多宽、怎么改；高也超了的，宽写成多少按图缩到画布宽之后算', async (name, scale) => {
  const draw = await setup(name);
  fake.png = sizedPng(800 * scale, 1250 * scale);
  fake.clippedFromWidth = 1080;
  const { warnings } = await draw();
  expect(warnings).toEqual([expect.stringMatching(/宽 1080px.*左边 800px.*width:100%.*至多 1600/)]);

  // 图 1080×3100：缩到宽 590 时高 1694，按同样的像素上限正好画得到；宽 600 时高 1723，只画得到 1666
  fake.clippedFrom = 3100;
  expect((await draw()).warnings).toEqual([...warnings, expect.stringMatching(/高 3100px.*width 写成 590 /)]);
  fake.clippedFrom = undefined;
  fake.clippedFromWidth = undefined;
});

it('draw_animation：没给时长、又有自动时长没算上的动画时写明有几个、要录全就给 duration_seconds；给了的不写', async () => {
  const draw = await setup('draw_animation');
  fake.png = sizedPng(800, 100);
  fake.inexactCount = 2;
  const { warnings } = await draw();
  expect(warnings).toEqual([expect.stringMatching(/2 个.*录了 1 秒.*duration_seconds/)]);
  // 给得不对的（0、负数）照没给算
  expect((await draw({ duration_seconds: 0 })).warnings).toEqual(warnings);
  const given = await draw({ duration_seconds: 4 });
  expect(given).toMatchObject({ duration_seconds: 4 });
  expect(given).not.toHaveProperty('warnings');
  fake.inexactCount = 0;
});

it('draw_animation：被上限截短的写明原来多长、录了多长、上限是多少，给没给时长都写', async () => {
  const draw = await setup('draw_animation');
  fake.png = sizedPng(800, 100);
  fake.truncatedFrom = 12_000;
  const short = [expect.stringMatching(/12 秒.*8 秒、160 帧.*前 1 秒/)];
  expect((await draw()).warnings).toEqual(short);
  expect((await draw({ duration_seconds: 1 })).warnings).toEqual(short);
  fake.truncatedFrom = undefined;
  expect(await draw()).not.toHaveProperty('warnings');
});
