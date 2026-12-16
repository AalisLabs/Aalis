import { Buffer } from 'node:buffer';
import { afterEach, describe, expect, it } from 'vitest';
import { type ChatModelRequest, type LLMModel, llm } from '../../packages/api-llm/src/index.js';
import { type MediaService, media } from '../../packages/api-media/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { type StorageService, storage } from '../../packages/api-storage/src/index.js';
import { App, definePlugin, provide, services } from '../../packages/core/src/index.js';
import mediaPlugin from '../../packages/plugin-media/src/index.js';
import { registerHubs } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 识图与转写的输出上限：配置里不填时请求不带 maxTokens，用模型自己的输出上限（会思考的模型把思考也算在上限里，另设的小上限
// 会被思考用光、正文为空）；填了照填的发。
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('output-cap')]);
/** 最小的 WAV 头加一点数据 */
const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt '), Buffer.alloc(32)]);

/**
 * 装上 media（配置 config）与一个既能看图又能听音频的模型替身：替身思考先用掉 3000 token，上限不到 3000 时正文为空、报 length。
 * 交回 media 服务与替身收到的请求
 */
async function boot(config: Record<string, unknown>) {
  const calls: ChatModelRequest[] = [];
  const model: LLMModel = {
    id: 'senses',
    providerId: 'p',
    contextLength: 64000,
    maxOutputTokens: 8192,
    capabilities: ['chat', 'vision', 'audio'],
    async chat(req: ChatModelRequest) {
      calls.push(req);
      const limit = req.maxTokens ?? 8192;
      return limit <= 3000 ? { content: '', finishReason: 'length' } : { content: '一只猫', finishReason: 'stop' };
    },
  };
  const files = new Map<string, Buffer>();
  const store = {
    async readFile(uri: string) {
      const data = files.get(uri);
      if (!data) throw Object.assign(new Error(`ENOENT: ${uri}`), { code: 'ENOENT' });
      return data;
    },
    async writeFile(uri: string, data: string | Buffer) {
      files.set(uri, Buffer.from(data));
    },
    async remove(uri: string) {
      files.delete(uri);
    },
  } as unknown as StorageService;
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerHubs(app);
  const host = app.bind({ provide, services });
  // 转写前把 data URI 落进临时目录（经存储写读）
  host.provide.use(processService, {
    makeTempDir: async () => ({ uri: 'temp:/media-att', path: '/nowhere/media-att', cleanup: async () => {} }),
  } as never);
  host.provide.use(sessionManager, sessionTableManager([]));
  host.provide.use(storage, store);
  await registerNetwork(app);
  await app.plugins.register(
    definePlugin({
      name: 'senses',
      uses: { provide },
      apply({ provide }) {
        provide.use(llm, model, { entryId: 'p/senses' });
      },
    }),
  );
  await app.plugins.register(mediaPlugin, { visionModel: { provider: 'p', model: 'senses' }, ...config });
  if (app.plugins.getPlugin(mediaPlugin.name)?.state !== 'active') throw new Error('plugin-media 没有激活');
  return { service: host.services.use.get(media) as MediaService, calls };
}

describe('识图与转写的输出上限', () => {
  it('配置里不填：识图与转写的请求都不带 maxTokens，会思考的模型照常写出正文', async () => {
    const { service, calls } = await boot({});
    expect(await service.describeImage(`data:image/png;base64,${PNG.toString('base64')}`)).toContain('一只猫');
    expect(await service.transcribe({ kind: 'audio', data: `data:audio/wav;base64,${WAV.toString('base64')}` })).toBe(
      '一只猫',
    );
    expect(calls).toHaveLength(2);
    expect(calls.map(c => c.maxTokens)).toEqual([undefined, undefined]);
  });

  it('配置里填了：请求照填的上限发', async () => {
    const { service, calls } = await boot({ vision: { maxTokens: 5000 }, audio: { maxTokens: 6000 } });
    await service.describeImage(`data:image/png;base64,${Buffer.concat([PNG, Buffer.from('2')]).toString('base64')}`);
    await service.transcribe({ kind: 'audio', data: `data:audio/wav;base64,${WAV.toString('base64')}` });
    await service.describeImage(`data:image/png;base64,${PNG.toString('base64')}`, { maxTokens: 7000, noCache: true });
    expect(calls.map(c => c.maxTokens)).toEqual([5000, 6000, 7000]);
  });
});
