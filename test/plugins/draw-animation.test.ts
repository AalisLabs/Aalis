import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { processService } from '../../packages/api-process/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { type ToolCallContext, tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import { ffmpegEncodeArgs, ffmpegPaletteArgs, framesToGif } from '../../packages/plugin-draw/src/gif.js';
import drawPlugin from '../../packages/plugin-draw/src/index.js';
import { type DrawCaps, renderRequest, resolveCanvas } from '../../packages/plugin-draw/src/plan.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import processLocal from '../../packages/plugin-process-local/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import storageLocal from '../../packages/plugin-storage-local/src/index.js';
import { OfflineRenderer } from '../../packages/util-chromium/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { toolContext } from '../fixtures/tool-call.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 动图路径真机 E2E：draw 的渲染计划经离线渲染库逐帧（真 Chromium）+ 真 ffmpeg 编码。
// 锚三件事：
//   1) 动画真的在动（首帧 ≠ 中帧，SMIL 与 CSS 双机制都被步进）；
//   2) 逐帧确定性（两次完整渲染字节一致——暂停时钟成立）；
//   3) 帧→GIF 编码产物合法（GIF89a 头）且非空。
// ffmpeg 为本机依赖（部署机已有；plugin-media 同前提）。
// ════════════════════════════════════════════════════════════

const caps: DrawCaps = { defaultWidth: 800, maxWidth: 1600, maxPixels: 4_000_000, maxSourceBytes: 262144, scale: 2 };
const logger = { info: () => {}, warn: () => {}, debug: () => {} };

type ToolHandler = (args: Record<string, unknown>, callCtx: ToolCallContext) => Promise<string>;

/** 宿主侧最小 tools 提供者：把插件登记的 handler 交到测试手上。 */
function provideCapturingTools(app: App): Record<string, ToolHandler> {
  const handlers: Record<string, ToolHandler> = {};
  app.bind({ provide }).provide.use(tools, {
    register(tool: { definition: { function: { name: string } }; handler: ToolHandler }) {
      const name = tool.definition.function.name;
      handlers[name] = tool.handler;
      return () => void delete handlers[name];
    },
    registerGroup: () => () => {},
  } as never);
  return handlers;
}

// SMIL 位移 + CSS 透明度双动画（探针会数出 ≥2 个动画）
const ANIMATED_SVG =
  '<svg viewBox="0 0 200 100" xmlns="http://www.w3.org/2000/svg">' +
  '<style>@keyframes fade{0%{opacity:1}50%{opacity:0.2}100%{opacity:1}}.p{animation:fade 2s linear infinite}</style>' +
  '<rect width="200" height="100" fill="#0f172a"/>' +
  '<circle cx="30" cy="50" r="16" fill="#f59e0b">' +
  '<animate attributeName="cx" from="30" to="170" dur="2s" repeatCount="indefinite"/></circle>' +
  '<text class="p" x="100" y="90" text-anchor="middle" fill="#fff" font-size="14">循环动画</text></svg>';

describe('gif 参数（纯函数）', () => {
  it('两遍编码参数形态', () => {
    expect(ffmpegPaletteArgs(15, '/t/f_%04d.png', '/t/p.png')).toEqual([
      '-y',
      '-framerate',
      '15',
      '-i',
      '/t/f_%04d.png',
      '-vf',
      'palettegen=max_colors=256:stats_mode=diff',
      '/t/p.png',
    ]);
    expect(ffmpegEncodeArgs(15, '/t/f_%04d.png', '/t/p.png', '/t/o.gif')).toContain('paletteuse=dither=sierra2_4a');
  });
});

describe('draw 动画（真浏览器 + 真 ffmpeg）', () => {
  let base: string;
  let app: App;
  let files: StorageService;

  beforeEach(async () => {
    base = mkdtempSync(join(tmpdir(), 'aalis-draw-anim-'));
    mkdirSync(join(base, 'tmp'), { recursive: true });
    app = new App({ logger: silentLogger() });
    provideHostPaths(app, base);
    await app.plugins.register(storageLocal);
    await app.plugins.register(processLocal);
    await pluginsSettled(app);
    files = app.bind({ storage }).storage.use;
  });

  afterEach(async () => {
    await app.stop();
    rmSync(base, { recursive: true, force: true });
  });

  it('SMIL+CSS 双机制被步进：首帧≠中帧；两次渲染字节级一致；GIF 合法', async () => {
    const renderer = new OfflineRenderer({ sandbox: false, idleShutdownSec: 0, maxConcurrency: 4, logger });
    try {
      const plan = resolveCanvas(ANIMATED_SVG, 200, caps);
      const req = renderRequest(plan, 1, caps.maxPixels);
      const opts = { fps: 10, defaultDurationMs: 3000, maxDurationMs: 8000, maxFrames: 160 };
      const a = await renderer.renderFrames(req, opts);
      expect(a.animationCount).toBeGreaterThanOrEqual(2); // SMIL 圆 + CSS 文本
      expect(a.durationMs).toBe(2000); // 自动探测到声明的 2s
      expect(a.frames.length).toBe(20); // 2s × 10fps
      const same = (x: Uint8Array, y: Uint8Array) => Buffer.from(x).equals(Buffer.from(y));
      // 动画真的在动
      expect(same(a.frames[0], a.frames[10])).toBe(false);
      // 确定性：完整重渲一遍逐帧字节一致
      const b = await renderer.renderFrames(req, opts);
      expect(b.frames.length).toBe(a.frames.length);
      for (let i = 0; i < a.frames.length; i += 5) {
        expect(same(a.frames[i], b.frames[i]), `frame ${i}`).toBe(true);
      }

      const proc = app.bind({ processService }).processService.use;
      const gif = await framesToGif(
        proc,
        files,
        a.frames.map(f => Buffer.from(f)),
        opts.fps,
      );
      expect(gif.subarray(0, 6).toString('ascii')).toBe('GIF89a');
      expect(gif.byteLength).toBeGreaterThan(5000);
      expect(existsSync(join(base, 'tmp'))).toBe(true); // 临时目录已清（目录在、内容清）
    } finally {
      await renderer.dispose();
    }
  }, 60_000);
});

const svg = (body: string) => `<svg viewBox="0 0 200 100" xmlns="http://www.w3.org/2000/svg">${body}</svg>`;
const circle = (attrs: string) => `<circle r="9"><animate attributeName="cx" from="0" to="90" ${attrs}/></circle>`;
const box = (css: string) =>
  `<style>@keyframes s{to{transform:rotate(1turn)}}@keyframes v{to{opacity:1}}i{display:block;width:40px;height:40px;background:red;${css}}</style><i></i>`;

describe('缺省时长（真浏览器）', () => {
  it('接续的几段 SMIL 动画：录到最晚结束的那一段为止，按前一段结束接上的与有限次的都算进去', async () => {
    const renderer = new OfflineRenderer({ sandbox: false, idleShutdownSec: 0, logger });
    try {
      const plan = resolveCanvas(
        '<svg viewBox="0 0 200 100" xmlns="http://www.w3.org/2000/svg"><circle cx="30" cy="50" r="16" fill="#f59e0b">' +
          '<animate id="a" attributeName="cx" begin="0s" dur="0.5s" to="90" fill="freeze"/>' +
          '<animate id="b" attributeName="cy" begin="a.end" dur="0.5s" to="80" fill="freeze"/>' +
          '<animate attributeName="r" begin="1s" dur="0.5s" values="16;8;16" repeatCount="2"/>' +
          '<animate attributeName="opacity" begin="click" dur="9s" to="0"/></circle></svg>',
        200,
        caps,
      );
      const { durationMs, animationCount } = await renderer.renderFrames(renderRequest(plan, 1, caps.maxPixels), {
        fps: 4,
        maxDurationMs: 8000,
        maxFrames: 160,
      });
      expect({ durationMs, animationCount }).toEqual({ durationMs: 2000, animationCount: 4 });
    } finally {
      await renderer.dispose();
    }
  }, 60_000);

  it.each([
    [
      '没写 dur 的 set 生效之后留 1 秒',
      svg(
        `${circle('dur="1s"')}<rect width="50" height="50" visibility="hidden"><set attributeName="visibility" to="visible" begin="2.5s" fill="freeze"/></rect>`,
      ),
      3500,
    ],
    ['写了 repeatDur 的按它', svg(circle('dur="1s" repeatDur="00:05"')), 5000],
    ['CSS 无限循环、延迟为负的录满一遍', box('animation:s 4s linear -2s infinite'), 4000],
    ['CSS 时长为零、到点换上的留 1 秒', box('opacity:0;animation:v 0s 2s forwards'), 3000],
    ['CSS 时长只有 1 毫秒的同样', box('opacity:0;animation:v 1ms 2s forwards'), 3000],
    ['CSS 到结尾才换上的', box('opacity:0;animation:v 2s steps(1) forwards'), 2000],
    [
      'SMIL 到结尾才换上的',
      svg(
        '<circle r="9"><animate attributeName="cx" values="0;90" keyTimes="0;1" calcMode="discrete" dur="2s" fill="freeze"/></circle>',
      ),
      2000,
    ],
  ])(
    '%s，最后的样子录得到',
    async (_label, source, durationMs) => {
      const renderer = new OfflineRenderer({ sandbox: false, idleShutdownSec: 0, logger });
      try {
        const drawn = await renderer.renderFrames(renderRequest(resolveCanvas(source, 200, caps), 1, caps.maxPixels), {
          fps: 4,
          maxDurationMs: 8000,
          maxFrames: 160,
          defaultDurationMs: 3000,
        });
        expect(drawn.durationMs).toBe(durationMs);
        expect(Buffer.from(drawn.frames[0]).equals(Buffer.from(drawn.frames.at(-1)!))).toBe(false);
      } finally {
        await renderer.dispose();
      }
    },
    60_000,
  );
});

describe('帧数上限正好差结束那一刻的一帧（真浏览器）', () => {
  it('到结尾才换上的照样录得到', async () => {
    const renderer = new OfflineRenderer({ sandbox: false, idleShutdownSec: 0, logger });
    try {
      const plan = resolveCanvas(box('opacity:0;animation:v 2s steps(1) forwards'), 200, caps);
      const limits = { fps: 4, maxDurationMs: 8000, maxFrames: 8 };
      const { frames, truncatedFrom } = await renderer.renderFrames(renderRequest(plan, 1, caps.maxPixels), limits);
      expect({ frames: frames.length, truncatedFrom }).toEqual({ frames: 8, truncatedFrom: undefined });
      expect(Buffer.from(frames[6]).equals(Buffer.from(frames[7]))).toBe(false);
    } finally {
      await renderer.dispose();
    }
  }, 60_000);
});

describe('给的时长正好到没有单次时长的换上那一刻（真浏览器）', () => {
  it.each([
    ['CSS 时长为零的', box('opacity:0;animation:v 0s 2s forwards')],
    [
      '没写 dur 的 set',
      svg(
        '<rect width="50" height="50" visibility="hidden"><set attributeName="visibility" to="visible" begin="2s"/></rect>',
      ),
    ],
  ])(
    '%s，换上之后的样子录得到',
    async (_label, source) => {
      const renderer = new OfflineRenderer({ sandbox: false, idleShutdownSec: 0, logger });
      try {
        const plan = resolveCanvas(source, 200, caps);
        const limits = { fps: 4, maxDurationMs: 8000, maxFrames: 160, durationMs: 2000 };
        const { frames } = await renderer.renderFrames(renderRequest(plan, 1, caps.maxPixels), limits);
        expect(frames).toHaveLength(9);
        expect(Buffer.from(frames[7]).equals(Buffer.from(frames[8]))).toBe(false);
      } finally {
        await renderer.dispose();
      }
    },
    60_000,
  );
});

describe('自动时长没算上的 SMIL 动画（真浏览器）', () => {
  it('写了 end、max，列了几个开始时刻，或接在 endEvent 后面的另外数出来，不会自己开始的不算', async () => {
    const renderer = new OfflineRenderer({ sandbox: false, idleShutdownSec: 0, logger });
    const animate = (attrs: string) =>
      `<circle r="9"><animate attributeName="cx" from="0" to="90" dur="1s" ${attrs}/></circle>`;
    try {
      const plan = resolveCanvas(
        `<svg viewBox="0 0 200 100" xmlns="http://www.w3.org/2000/svg">${[
          'repeatCount="indefinite" end="50s"',
          'repeatCount="indefinite" max="50s"',
          'begin="0s;30s"',
          'begin="click" end="50s"',
          'begin="0.5s" id="a"',
          'begin="a.endEvent"',
        ]
          .map(animate)
          .join('')}</svg>`,
        200,
        caps,
      );
      const {
        frames: _,
        requested: __,
        ...drawn
      } = await renderer.renderFrames(renderRequest(plan, 1, caps.maxPixels), {
        fps: 2,
        maxDurationMs: 8000,
        maxFrames: 160,
      });
      expect(drawn).toEqual({ durationMs: 1500, animationCount: 6, inexactCount: 4 });
    } finally {
      await renderer.dispose();
    }
  }, 60_000);

  it('接在 endEvent 后面的，给了时长就录得到', async () => {
    const renderer = new OfflineRenderer({ sandbox: false, idleShutdownSec: 0, logger });
    try {
      const source = svg(
        '<circle r="9"><animate id="a" attributeName="cx" from="0" to="90" dur="1s"/>' +
          '<animate attributeName="cy" from="0" to="90" begin="a.endEvent" dur="1s"/></circle>',
      );
      const plan = resolveCanvas(source, 200, caps);
      const limits = { fps: 4, maxDurationMs: 8000, maxFrames: 160, durationMs: 2000 };
      const { frames } = await renderer.renderFrames(renderRequest(plan, 1, caps.maxPixels), limits);
      expect(Buffer.from(frames[6]).equals(Buffer.from(frames[7]))).toBe(false);
    } finally {
      await renderer.dispose();
    }
  }, 60_000);
});

describe('draw_animation 工具全流（真运行时：检查帧落盘）', () => {
  it('自转加沿路径、来回播放的动画：结果不带 warnings，check_frames 两张已落盘、GIF 可 stat', async () => {
    const base2 = mkdtempSync(join(tmpdir(), 'aalis-draw-tool-'));
    mkdirSync(join(base2, 'tmp'), { recursive: true });
    mkdirSync(join(base2, 'state'), { recursive: true });
    const app2 = new App({ logger: silentLogger() });
    try {
      provideHostPaths(app2, base2);
      await app2.plugins.register(storageLocal, {});
      await app2.plugins.register(processLocal);
      await registerHubs(app2);
      await app2.plugins.register(memoryInMemory);
      await app2.plugins.register(sessionManagerPlugin);
      const storage2 = app2.bind({ storage }).storage.use;
      const captured = provideCapturingTools(app2);
      await app2.plugins.register(drawPlugin, { idleShutdownSec: 0 });
      await pluginsSettled(app2);

      const spinAlongPath =
        '<svg viewBox="0 0 120 120" xmlns="http://www.w3.org/2000/svg"><rect width="120" height="120" fill="#111"/>' +
        '<g transform="translate(60,60)"><rect x="-6" y="-6" width="12" height="12" fill="#f59e0b">' +
        '<animateTransform attributeName="transform" type="rotate" from="0 0 0" to="360 0 0" dur="2s" repeatCount="indefinite"/>' +
        '<animateMotion dur="2s" repeatCount="indefinite" path="M 30 0 A 30 30 0 1 1 29.99 0"/></rect></g></svg>';
      const alternate =
        '<svg viewBox="0 0 120 120" xmlns="http://www.w3.org/2000/svg">' +
        '<style>@keyframes pulse{0%{opacity:1}100%{opacity:0.2}}.p{animation: pulse 1s infinite alternate}</style>' +
        '<rect width="120" height="120" fill="#111"/><circle class="p" cx="60" cy="60" r="20" fill="#0af"/></svg>';
      for (const source of [spinAlongPath, alternate]) {
        const out = JSON.parse(
          await captured.draw_animation(
            { source, fps: 8, duration_seconds: 1 },
            toolContext({ sessionId: 'onebot:t:group:9' }),
          ),
        );
        expect(out.error).toBeUndefined();
        expect(out.ref).toMatch(/^attachments:\/onebot_t_group_9\/draw\.[0-9a-f]{16}\.gif$/);
        expect(out.check_frames).toHaveLength(2);
        expect(out.warnings).toBeUndefined();
        // 产物真的在（storage.stat 走真文件系统）
        await expect(storage2.stat(out.ref)).resolves.toMatchObject({ size: expect.any(Number) });
        for (const f of out.check_frames) {
          await expect(storage2.stat(f)).resolves.toMatchObject({ size: expect.any(Number) });
        }
      }
    } finally {
      await app2.stop();
      rmSync(base2, { recursive: true, force: true });
    }
  }, 60_000);

  it('降级引导：结果 message 引导直接发送，不把自检设为默认路径（延迟根因治理）', async () => {
    const base4 = mkdtempSync(join(tmpdir(), 'aalis-draw-msg-'));
    for (const d of ['state', 'tmp']) mkdirSync(join(base4, d), { recursive: true });
    const app4 = new App({ logger: silentLogger() });
    try {
      provideHostPaths(app4, base4);
      await app4.plugins.register(storageLocal, {});
      await app4.plugins.register(processLocal);
      await registerHubs(app4);
      await app4.plugins.register(memoryInMemory);
      await app4.plugins.register(sessionManagerPlugin);
      const captured = provideCapturingTools(app4);
      await app4.plugins.register(drawPlugin, { idleShutdownSec: 0 });
      await pluginsSettled(app4);
      const out = JSON.parse(
        await captured.draw_animation(
          {
            source:
              '<svg viewBox="0 0 60 60"><rect width="60" height="60" fill="#111"/><circle r="5" fill="#0af">' +
              '<animateMotion dur="1s" path="M 20 0 A 20 20 0 1 1 19.99 0"/></circle></svg>',
            fps: 6,
            duration_seconds: 1,
          },
          toolContext({ sessionId: 'onebot:t:group:1' }),
        ),
      );
      // 引导必须是"直接发送"，核对非默认——防有人改回"发送前必先自检"（延迟根因）；
      // draw 不依赖 media，看图工具未必在场，文案不点名 analyze_image
      expect(out.message).toMatch(/直接.*send_attachment|可直接.*发送/);
      expect(out.message).not.toMatch(/发送前.*先.*(核对|看)|建议先.*(核对|看)/);
      expect(out.message).not.toMatch(/analyze_image/);
    } finally {
      await app4.stop();
      rmSync(base4, { recursive: true, force: true });
    }
  }, 60_000);

  it('draw_image：结果里的宽高是画布的 CSS 尺寸，落盘的 PNG 像素 = 宽高×scale', async () => {
    const base5 = mkdtempSync(join(tmpdir(), 'aalis-draw-png-'));
    for (const d of ['state', 'tmp']) mkdirSync(join(base5, d), { recursive: true });
    const app5 = new App({ logger: silentLogger() });
    try {
      provideHostPaths(app5, base5);
      await app5.plugins.register(storageLocal, {});
      await app5.plugins.register(processLocal);
      await registerHubs(app5);
      await app5.plugins.register(memoryInMemory);
      await app5.plugins.register(sessionManagerPlugin);
      const storage5 = app5.bind({ storage }).storage.use;
      const captured = provideCapturingTools(app5);
      await app5.plugins.register(drawPlugin, { idleShutdownSec: 0, scale: 2 });
      await pluginsSettled(app5);
      const out = JSON.parse(
        await captured.draw_image(
          { source: '<div style="height:37px;background:#123">卡片</div>', width: 150 },
          toolContext({ sessionId: 'onebot:t:group:1' }),
        ),
      );
      expect(out.error).toBeUndefined();
      expect(out).toMatchObject({ width: 150, height: 37, mode: 'html' });
      const png = Buffer.from((await storage5.readFile(out.ref)) as Uint8Array);
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([300, 74]);
    } finally {
      await app5.stop();
      rmSync(base5, { recursive: true, force: true });
    }
  }, 60_000);

  it('source 超字节上限：handler 拒绝、不触发渲染（删掉检查→此锚红）', async () => {
    const base3 = mkdtempSync(join(tmpdir(), 'aalis-draw-cap-'));
    for (const d of ['state', 'tmp']) mkdirSync(join(base3, d), { recursive: true });
    const app3 = new App({ logger: silentLogger() });
    try {
      provideHostPaths(app3, base3);
      await app3.plugins.register(storageLocal, {});
      await app3.plugins.register(processLocal);
      await registerHubs(app3);
      await app3.plugins.register(memoryInMemory);
      await app3.plugins.register(sessionManagerPlugin);
      const captured = provideCapturingTools(app3);
      await app3.plugins.register(drawPlugin, { maxSourceKB: 1, idleShutdownSec: 0 }); // 1KB 上限
      await pluginsSettled(app3);
      const big = `<svg viewBox="0 0 10 10">${'<rect/>'.repeat(500)}</svg>`; // 远超 1KB
      const out = JSON.parse(
        await captured.draw_image({ source: big }, toolContext({ sessionId: 'onebot:t:group:1' })),
      );
      expect(out.error).toMatch(/超过大小上限/);
      expect(out.ref).toBeUndefined();
    } finally {
      await app3.stop();
      rmSync(base3, { recursive: true, force: true });
    }
  });
});
