import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { type SessionAttachmentsService, sessionAttachments } from '../../packages/api-media/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { type BoundStorage, storage } from '../../packages/api-storage/src/index.js';
import { type ToolCallContext, tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import { cacheOneAttachment } from '../../packages/plugin-adapter-onebot/src/attachment-cache.js';
import { materializeAttachment } from '../../packages/plugin-adapter-onebot/src/attachments.js';
import type { ParsedSegment } from '../../packages/plugin-adapter-onebot/src/types.js';
import drawPlugin from '../../packages/plugin-draw/src/index.js';
import imageSender from '../../packages/plugin-image-sender/src/index.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import processLocal from '../../packages/plugin-process-local/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import storageLocal from '../../packages/plugin-storage-local/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { noNetwork } from '../fixtures/no-network.js';
import { toolContext } from '../fixtures/tool-call.js';
import { pluginsSettled } from '../helpers/plugins-settled.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 画→出站请求→编码 链路测试（真 App/storage/process/Chromium/ffmpeg，会话附件由真的会话管理提供）：
//   draw_animation 出 GIF 的 ref
//   → send_attachment(ref) 解析并 emit outbound:message（平台确认由 fixture 模拟）
//   → adapter 出站两步（cacheOneAttachment 经会话附件落盘改写 + 物化成 base64:// 内联的消息段）
//   → 消息段里的 base64 解出来是合法 GIF89a。
// 这是进入 OneBot WebSocket 之前的本地编码链路，不验证实际平台送达。
// ════════════════════════════════════════════════════════════

const logger = { info: () => {}, warn: () => {}, debug: () => {}, error: () => {}, child: () => logger } as never;

type ToolHandler = (args: Record<string, unknown>, callCtx: ToolCallContext) => Promise<string>;

const SPIN_SVG =
  '<svg viewBox="0 0 120 120" xmlns="http://www.w3.org/2000/svg"><rect width="120" height="120" rx="10" fill="#0f172a"/>' +
  '<g transform="translate(60,60)"><circle r="8" fill="#38bdf8">' +
  '<animateMotion dur="1s" repeatCount="indefinite" path="M 30 0 A 30 30 0 1 1 29.99 0"/></circle></g></svg>';

describe('绘图产物 → OneBot WebSocket 前的出站编码链路', () => {
  let base: string;
  let app: App;
  let files: BoundStorage;
  let attachments: SessionAttachmentsService;
  let handlers: Record<string, ToolHandler>;

  beforeEach(async () => {
    base = mkdtempSync(join(tmpdir(), 'aalis-draw-chain-'));
    for (const d of ['state', 'tmp']) mkdirSync(join(base, d), { recursive: true });
    app = new App({ logger: silentLogger() });
    await registerHubs(app);
    provideHostPaths(app, base);
    await app.plugins.register(storageLocal, {});
    await app.plugins.register(processLocal);
    await app.plugins.register(memoryInMemory);
    await app.plugins.register(sessionManagerPlugin);
    ({
      storage: { use: files },
      sessionAttachments: { use: attachments },
    } = app.bind({ storage, sessionAttachments }));

    // 宿主侧最小 tools 提供者：把两个插件登记的 handler 交到测试手上
    handlers = {};
    app.bind({ provide }).provide.use(tools, {
      register(tool: { definition: { function: { name: string } }; handler: ToolHandler }) {
        const name = tool.definition.function.name;
        handlers[name] = tool.handler;
        return () => void delete handlers[name];
      },
      registerGroup: () => () => {},
    } as never);
    await app.plugins.register(drawPlugin, { idleShutdownSec: 0 });
    await app.plugins.register(imageSender);
    await pluginsSettled(app);
  });

  afterEach(async () => {
    await app.stop();
    rmSync(base, { recursive: true, force: true });
  });

  it('draw_animation → send_attachment → 出站附件编码为 base64:// 内联 GIF', async () => {
    const session = 'onebot:t:group:7';

    // 1. 画
    const drawn = JSON.parse(
      await handlers.draw_animation(
        { source: SPIN_SVG, fps: 8, duration_seconds: 1 },
        toolContext({ sessionId: session }),
      ),
    );
    expect(drawn.error).toBeUndefined();
    expect(drawn.ref).toMatch(/^attachments:\/onebot_t_group_7\/draw\.[0-9a-f]{16}\.gif$/);

    // 2. 捕获出站请求；模拟适配器确认，让本测试继续验证后续本地编码。
    const outbound: Array<{ sessionId: string; attachments?: Array<{ kind: string; data: string; name?: string }> }> =
      [];
    app.bind({ events }).events.use.on('outbound:message', msg => {
      outbound.push(msg as (typeof outbound)[number]);
      msg.delivery = Promise.resolve({ ok: true });
    });
    const sent = JSON.parse(
      await handlers.send_attachment({ kind: 'image', ref: drawn.ref }, toolContext({ sessionId: session })),
    );
    expect(sent.ok).toBe(true);
    expect(outbound).toHaveLength(1);
    const att = outbound[0].attachments?.[0];
    expect(att?.kind).toBe('image');

    // 3. adapter 出站两步：落盘改写 → 物化成内联的消息段（与 index.ts 出站监听同一套调用）
    const proc = app.bind({ processService }).processService.use;
    const local = await cacheOneAttachment(
      files,
      proc,
      noNetwork,
      'image',
      att?.data ?? '',
      att?.name,
      file => attachments.write(session, file, { from: 'onebot' }),
      10 * 1024 * 1024,
      new AbortController().signal,
      () => {},
    );
    expect(local, '发出的附件带着原文件名，落盘落成的就是画出来的那一份').toBe(drawn.ref);
    const segment = (await materializeAttachment(
      { kind: 'image', data: local ?? '' },
      files,
      // 动图不超过内联上限，用不到分块上传
      { unsupported: () => true, send: async () => undefined },
      new AbortController().signal,
      logger,
    )) as ParsedSegment;
    expect(segment.type).toBe('image');
    const file = String(segment.data.url);
    expect(file.startsWith('base64://'), `出站消息段形态不符: ${file.slice(0, 120)}`).toBe(true);

    // 4. 内联字节 = 合法 GIF
    const bytes = Buffer.from(file.slice('base64://'.length), 'base64');
    expect(bytes.subarray(0, 6).toString('ascii')).toBe('GIF89a');
    expect(bytes.byteLength).toBeGreaterThan(2000);
  }, 60_000);
});
