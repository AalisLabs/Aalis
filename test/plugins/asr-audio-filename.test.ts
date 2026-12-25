import { Buffer } from 'node:buffer';
import { App } from '@aalis/core';
import { afterEach, expect, it, vi } from 'vitest';
import { asr } from '../../packages/api-asr/src/index.js';
import asrOpenai from '../../packages/plugin-asr-openai/src/index.js';
import { registerNetwork } from '../fixtures/network.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// asr-openai 交给 Whisper 接口的文件名后缀取按内容判定的格式（接口按后缀认格式），不按 data URL 里写的类型猜；接口不接受的
// 格式（如 AMR）明确报错，不改名硬传。只收内联数据。fetch 是替身
// ════════════════════════════════════════════════════════════

const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.from([4, 0, 0, 0, 0, 0, 0]), Buffer.alloc(16)]);
const AMR = Buffer.concat([Buffer.from('#!AMR\n'), Buffer.alloc(16)]);

const apps: App[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const a of apps.splice(0)) await a.stop();
});

/** 转写 data，交回上传的文件名与类型（没上传时没有） */
async function upload(data: string) {
  const files: Array<{ name: string; type: string }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: unknown, init?: { body?: FormData }) => {
      const { name, type } = init?.body?.get('file') as File;
      files.push({ name, type });
      return Response.json({ text: '转写文本' });
    }),
  );
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  await registerNetwork(app);
  await app.plugins.register(asrOpenai, { apiKey: 'k' });
  const transcribe = () => app.bind({ asr }).asr.use.transcribe({ attachment: { kind: 'audio', data } });
  return { transcribe, files };
}

it('data URL 写的类型是 audio/opus、内容是 MP3：上传 audio.mp3，类型 audio/mpeg', async () => {
  const { transcribe, files } = await upload(`data:audio/opus;base64,${MP3.toString('base64')}`);
  expect(await transcribe()).toEqual({ text: '转写文本' });
  expect(files).toEqual([{ name: 'audio.mp3', type: 'audio/mpeg' }]);
});

it('接口不接受的格式（AMR）：报错写明格式，不改名硬传', async () => {
  const { transcribe, files } = await upload(`data:audio/mpeg;base64,${AMR.toString('base64')}`);
  await expect(transcribe()).rejects.toThrow('Whisper 接口不接受 AMR 音频');
  expect(files).toEqual([]);
});

it.each([
  'https://a.invalid/a.mp3',
  'data:/audios/a.mp3',
  'file:///zz/a.mp3',
  '/zz/a.mp3',
])('不是内联数据的来源（%s）：不上传，写明只收内联的', async data => {
  const { transcribe, files } = await upload(data);
  await expect(transcribe()).rejects.toThrow('只收内联的音频');
  expect(files).toEqual([]);
});
