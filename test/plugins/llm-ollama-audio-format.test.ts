import { describe, expect, it } from 'vitest';
import type { ChatModelRequest } from '../../packages/api-llm/src/index.js';
import ollamaPlugin from '../../packages/plugin-llm-ollama/src/index.js';
import { providerFixture } from '../fixtures/llm-provider.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 带音频的请求走 Ollama 的 OpenAI 兼容接口，input_audio 的 format 按 data URL 里写明的音频类型给：只收兼容接口认得的 wav 与
// mp3，别的类型与不是 data URL 的（本地路径、链接、裸 base64）在发请求前报错、写明是哪种，不猜成 wav（猜错时上游只回一句解码
// 失败，看不出是格式的事）。
// fetch 用替身，不连本机的 Ollama。
// ════════════════════════════════════════════════════════════

const { start: startProvider } = providerFixture();

/** 桩 fetch：报一个能听音频的模型；兼容接口的请求体记进 sent，回一句话 */
async function start(logger?: ReturnType<typeof silentLogger>) {
  const sent: Array<{ messages: Array<{ content: unknown }> }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/api/tags') return Response.json({ models: [{ name: 'zz-audio:1' }] });
    if (pathname === '/api/show') return Response.json({ capabilities: ['completion', 'audio'] });
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({ choices: [{ message: { content: '听到了' }, finish_reason: 'stop' }] });
  }) as typeof fetch;
  const { model } = await startProvider(ollamaPlugin, { baseUrl: 'https://example.invalid' }, logger);
  return { model: model('zz-audio:1'), sent };
}

const ask = (audio: string): ChatModelRequest => ({ messages: [{ role: 'user', content: '听听', audios: [audio] }] });

describe('Ollama 兼容接口的音频格式', () => {
  it('音频应答只在信息日志记录长度，正文仍交给调用方', async () => {
    const logs: string[] = [];
    const logger = silentLogger();
    logger.child = () => logger;
    logger.info = (...args) => {
      logs.push(args.join(' '));
    };
    const { model } = await start(logger);
    expect((await model.chat(ask('data:audio/wav;base64,AAAA'))).content).toBe('听到了');
    expect(logs.join(' ')).toContain('ollama-audio');
    expect(logs.join(' ')).not.toContain('听到了');
  });
  it.each([
    ['data:audio/mpeg;base64,AAAA', 'mp3'],
    ['data:audio/wav;base64,AAAA', 'wav'],
    // 类型后面可以带参数（RFC 2397）
    ['data:audio/wav;rate=16000;base64,AAAA', 'wav'],
  ])('%s：format 是 %s', async (audio, format) => {
    const { model, sent } = await start();
    await model.chat(ask(audio));
    expect(sent[0]?.messages[0]?.content).toEqual([
      { type: 'input_audio', input_audio: { data: 'AAAA', format } },
      { type: 'text', text: '听听' },
    ]);
  });

  it('没有字的消息正文写成空串：兼容接口只在带工具调用时收 null，否则整份请求按 400 拒', async () => {
    const { model, sent } = await start();
    const call = { id: 'c1', type: 'function' as const, function: { name: 'zz_t', arguments: '{}' } };
    await model.chat({
      messages: [
        { role: 'user', content: '' },
        { role: 'assistant', content: null, toolCalls: [call] },
        { role: 'tool', content: '', toolCallId: 'c1' },
        ...ask('data:audio/wav;base64,AAAA').messages,
      ],
    });
    expect(sent[0]?.messages.slice(0, 3).map(m => m.content)).toEqual(['', '', '']);
  });

  const DATA_URL_ONLY = 'Ollama 兼容接口的音频只收 data:audio/<格式>;base64, 形式（插件不读本地路径与链接）';
  it.each([
    ['认不出的音频类型', 'data:audio/flac;base64,AAAA', 'Ollama 兼容接口不接受 flac 音频'],
    ['兼容接口不认的 ogg', 'data:audio/ogg;base64,AAAA', 'Ollama 兼容接口不接受 ogg 音频'],
    ['兼容接口不认的 mp4', 'data:audio/mp4;base64,AAAA', 'Ollama 兼容接口不接受 mp4 音频'],
    ['不带 data: 前缀', 'AAAA', DATA_URL_ONLY],
    ['本地路径', '/tmp/zz-voice.mp3', DATA_URL_ONLY],
    ['file 地址', 'file:///tmp/zz-voice.mp3', DATA_URL_ONLY],
    ['网址', 'https://example.invalid/zz-voice.mp3', DATA_URL_ONLY],
  ])('%s：发请求前报错，写明是哪种，不猜成 wav', async (_label, audio, error) => {
    const { model, sent } = await start();
    await expect(model.chat(ask(audio))).rejects.toThrow(error);
    expect(sent, '仍然发出了请求').toEqual([]);
  });
});
