import { Buffer } from 'node:buffer';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { I18nService } from '../../packages/api-i18n/src/index.js';
import type { LLMModel } from '../../packages/api-llm/src/index.js';
import {
  type MediaService,
  type SessionAttachmentsService,
  sessionAttachments,
} from '../../packages/api-media/src/index.js';
import type { MemoryService } from '../../packages/api-memory/src/index.js';
import type { ProcessService } from '../../packages/api-process/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { App, type Logger, type ServiceSelection } from '../../packages/core/src/index.js';
import { createForwardExpander, type ForwardConfig } from '../../packages/plugin-adapter-onebot/src/forward-expand.js';
import memoryInMemory from '../../packages/plugin-memory-inmemory/src/index.js';
import sessionManagerPlugin from '../../packages/plugin-session-manager/src/index.js';
import storageLocalPlugin from '../../packages/plugin-storage-local/src/index.js';
import { withForwards } from '../../packages/schema-message/src/index.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { registerHubs } from '../fixtures/hubs.js';
import { noNetwork } from '../fixtures/no-network.js';
import { fixedRef } from '../fixtures/service-ref.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 合并转发媒体落盘按 URI 路由到 attachments 根。
//
// 展开器曾只拿到 workspace 根去写附件：写入抛错被下载阶段的 try 吞掉，回退原始 src——转发里的图片仍按会过期的 rkey URL
// 排队识别。单根假 storage 接受任意 URI，测不出这条；这里用真实 storage-local（有 attachments、workspace 等多个根）与真的
// 会话附件服务（会话管理提供）。
// ════════════════════════════════════════════════════════════

const CFG: ForwardConfig = {
  enabled: true,
  maxDepth: 3,
  maxNodesPerLevel: 30,
  imageRecognitionConcurrency: 2,
  recognitionMaxItems: 32,
  summarize: false,
  summaryMaxChars: 500,
  summaryInputLimit: 0,
};

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const PNG_DATA_URI = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;

const logger: Logger = {
  info() {},
  warn() {},
  debug() {},
  error() {},
  child: () => logger,
};

describe('合并转发媒体落盘按 URI 路由（真实 storage-local 多根）', () => {
  let base: string;
  let app: App;
  let storageRef: ServiceSelection<StorageService>;
  let attachmentsRef: ServiceSelection<SessionAttachmentsService>;

  beforeEach(async () => {
    base = mkdtempSync(join(tmpdir(), 'aalis-onebot-fwd-roots-'));
    app = new App({ logger: silentLogger() });
    provideHostPaths(app, base);
    await registerHubs(app);
    // attachments 根映射到数据目录的 attachments/
    await app.plugins.register(storageLocalPlugin);
    expect(app.plugins.getPlugin(storageLocalPlugin.name)?.state, 'storage-local 未激活').toBe('active');
    await app.plugins.register(memoryInMemory);
    await app.plugins.register(sessionManagerPlugin);
    ({ storage: storageRef, sessionAttachments: attachmentsRef } = app.bind({ storage, sessionAttachments }));
  });

  afterEach(async () => {
    await app.stop();
    rmSync(base, { recursive: true, force: true });
  });

  it('转发内图片落盘到 attachments 根，识别拿到落盘 ref 而非原始 src', async () => {
    const described: string[] = [];
    const media: Partial<MediaService> = {
      recognitionTimeoutMs: 60_000,
      describeImage: async (src: string) => {
        described.push(src);
        return '述';
      },
    };
    const expander = createForwardExpander<null>({
      logger,
      memory: fixedRef<MemoryService>(undefined),
      media: fixedRef(media as MediaService),
      llm: fixedRef<LLMModel>(undefined),
      i18n: fixedRef<I18nService>(undefined),
      storage: storageRef.use,
      // data URI 源的落盘不经 process，只需在场
      processService: fixedRef({} as ProcessService),
      network: noNetwork,
      forwardCfg: CFG,
      attachmentMaxBytes: 1024 * 1024,
      signal: new AbortController().signal,
      sendAction: async () => ({
        messages: [
          {
            type: 'node',
            data: { nickname: '甲', user_id: '1', content: [{ type: 'image', data: { url: PNG_DATA_URI } }] },
          },
        ],
      }),
    });

    const out = withForwards(
      '<forward id="F1">[合并转发消息]</forward>',
      await expander.expandForwards(
        null,
        [{ type: 'forward', data: { id: 'F1' } }],
        'onebot:t:group:1',
        // 与收消息时一样，经这一条消息的附件的存法存
        attachmentsRef.use.receive('onebot:t:group:1', { from: 'onebot' }).store,
      ),
    );

    expect(described, '识别应拿到落盘后的 ref，而非原始 src').toHaveLength(1);
    expect(described[0]).toMatch(/^attachments:\/onebot_t_group_1\/image\.[0-9a-f]{16}\.png$/);
    expect(readdirSync(join(base, 'attachments', 'onebot_t_group_1'))).toContain(described[0].split('/').pop());
    expect(existsSync(join(base, 'workspace', 'onebot_t_group_1'))).toBe(false);
    expect(out).toContain(`[图片: 述 | ref:${described[0]}]`);
  });
});
