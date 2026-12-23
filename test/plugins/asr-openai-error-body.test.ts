import { afterEach, expect, it, vi } from 'vitest';
import { asr } from '../../packages/api-asr/src/index.js';
import { App } from '../../packages/core/src/index.js';
import asrOpenai from '../../packages/plugin-asr-openai/src/index.js';
import { registerNetwork } from '../fixtures/network.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 转写请求的应答不是 2xx、或回 200 却没有转写文字（有的网关把错误写在 200 的应答里）时报错，报错里的响应体只带前 200
// 个字：上游常回整页 HTML 错误页，整段进报错会把一页标记拼进识别失败的原因里。fetch 用替身，不发真实请求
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

/** 转写请求回 response 时，转写的结果 */
async function transcribe(response: Response) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => response),
  );
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerNetwork(app);
  await app.plugins.register(asrOpenai, { apiKey: 'k', baseUrl: 'https://gw.invalid/v1' });
  return app.bind({ asr }).asr.use.transcribe({ attachment: AUDIO });
}

it('应答不是 2xx：报错里的响应体截到 200 字', async () => {
  const page = `<html>${'x'.repeat(5_000)}</html>`;
  await expect(transcribe(new Response(page, { status: 502 }))).rejects.toThrow(
    new Error(`Whisper API 失败 502：${page.slice(0, 200)}`),
  );
});

it.each([
  ['错误写在 200 的应答里', { error: { message: 'x'.repeat(5_000) } }],
  ['应答是 null', null],
  ['text 是 null', { text: null }],
])('回 200 却没有转写文字（%s）：报认不出这个应答，不当成没有人声', async (_what, body) => {
  await expect(transcribe(Response.json(body))).rejects.toThrow(
    new Error(`Whisper API 的应答里没有 text：${JSON.stringify(body).slice(0, 200)}`),
  );
});

it('转写文字是空串：照样交回空串，由调用方当成没有人声', async () => {
  expect((await transcribe(Response.json({ text: '' }))).text).toBe('');
});
