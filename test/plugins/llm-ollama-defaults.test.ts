import { describe, expect, it } from 'vitest';
import ollamaPlugin from '../../packages/plugin-llm-ollama/src/index.js';
import { providerFixture } from '../fixtures/llm-provider.js';

// ════════════════════════════════════════════════════════════
// 没配回复上限与上下文长度时：回复上限 8192、上下文 32768，自带的后台抽取（关系图一次读约一万多、写两千多 token）照缺省装得下。
// 模型条目报的与发给 /api/chat 的 num_predict、num_ctx 是同一对数。fetch 用替身，不连本机的 Ollama。
// ════════════════════════════════════════════════════════════

const { start } = providerFixture();

describe('plugin-llm-ollama: 回复上限与上下文的缺省', () => {
  it.each([
    undefined,
    1024,
  ])('上下文设置为 %s 时，模型条目与请求的回复上限都独立取缺省值，只有原生请求带 num_ctx', async contextLength => {
    const sent: Array<{ options: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/api/tags') return Response.json({ models: [{ name: 'zz-chat:1' }] });
      if (pathname === '/api/show') return Response.json({ capabilities: ['completion', 'audio'] });
      sent.push(JSON.parse(String(init?.body)));
      if (pathname === '/v1/chat/completions') return Response.json({ choices: [{ message: { content: '听到了' } }] });
      return Response.json({ message: { role: 'assistant', content: '好的' }, done: true });
    }) as typeof fetch;
    const { model } = await start(ollamaPlugin, { baseUrl: 'https://example.invalid', contextLength });
    const chat = model('zz-chat:1');

    expect({ maxOutputTokens: chat.maxOutputTokens, contextLength: chat.contextLength }).toEqual({
      maxOutputTokens: 8192,
      contextLength: contextLength ?? 32768,
    });
    await chat.chat({ messages: [{ role: 'user', content: '在吗' }] });
    expect(sent[0]?.options).toMatchObject({ num_predict: 8192, num_ctx: contextLength ?? 32768 });
    const reply = await chat.chat({
      messages: [{ role: 'user', content: '听听', audios: ['data:audio/wav;base64,AAAA'] }],
    });
    expect(reply.content).toBe('听到了');
    expect(JSON.stringify(sent[1])).not.toContain('num_ctx');
  });
});
