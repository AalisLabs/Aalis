import { afterEach, expect, it, vi } from 'vitest';
import { asr } from '../../packages/api-asr/src/index.js';
import { App } from '../../packages/core/src/index.js';
import asrOpenai from '../../packages/plugin-asr-openai/src/index.js';
import { registerNetwork } from '../fixtures/network.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 转写请求的应答不是 2xx 时，报错带上状态码与响应体的前 200 个字：上游常回整页 HTML 错误页，整段进报错会把一页
// 标记拼进识别失败的原因里。fetch 用替身，不发真实请求
// ════════════════════════════════════════════════════════════

const apps: App[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const app of apps.splice(0)) await app.stop();
});

/** 内容是 WAV 文件头：上传的格式按内容认 */
const AUDIO = {
  kind: 'audio',
  data: `data:audio/wav;base64,${Buffer.from('RIFF\0\0\0\0WAVEfmt ').toString('base64')}`,
} as const;

it('应答不是 2xx：报错里的响应体截到 200 字', async () => {
  const page = `<html>${'x'.repeat(5_000)}</html>`;
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(page, { status: 502 })),
  );
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerNetwork(app);
  await app.plugins.register(asrOpenai, { apiKey: 'k', baseUrl: 'https://gw.invalid/v1' });
  const service = app.bind({ asr }).asr.use;

  await expect(service.transcribe({ attachment: AUDIO })).rejects.toThrow(
    new Error(`Whisper API 失败 502: ${page.slice(0, 200)}`),
  );
});
