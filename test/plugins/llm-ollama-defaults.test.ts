import { afterEach, describe, expect, it } from 'vitest';
import { llm } from '../../packages/api-llm/src/index.js';
import { App } from '../../packages/core/src/index.js';
import ollamaPlugin from '../../packages/plugin-llm-ollama/src/index.js';
import { provideEvents } from '../fixtures/hubs.js';
import { registerNetwork } from '../fixtures/network.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 没配回复上限与上下文长度时：回复上限 8192、上下文 32768，自带的后台抽取（关系图一次读约一万多、写两千多 token）照缺省装得下。
// 模型条目报的与发给 /api/chat 的 num_predict、num_ctx 是同一对数。fetch 用替身，不连本机的 Ollama。
// ════════════════════════════════════════════════════════════

const realFetch = globalThis.fetch;
const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  globalThis.fetch = realFetch;
});

describe('plugin-llm-ollama: 回复上限与上下文的缺省', () => {
  it('回复上限 8192、上下文 32768：模型条目与请求的 options 一致', async () => {
    const sent: Array<{ options: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/api/tags') return Response.json({ models: [{ name: 'zz-chat:1' }] });
      if (pathname === '/api/show') return Response.json({ capabilities: ['completion'] });
      sent.push(JSON.parse(String(init?.body)));
      return Response.json({ message: { role: 'assistant', content: '好的' }, done: true });
    }) as typeof fetch;
    const app = new App({ logger: silentLogger() });
    provideEvents(app);
    await registerNetwork(app);
    apps.push(app);
    await app.plugins.register(ollamaPlugin, { baseUrl: 'http://127.0.0.1:11434' });
    const model = app.bind({ llm }).llm.list()[0]?.use;
    if (!model) throw new Error('未注册出 llm model entry');

    expect({ maxOutputTokens: model.maxOutputTokens, contextLength: model.contextLength }).toEqual({
      maxOutputTokens: 8192,
      contextLength: 32768,
    });
    await model.chat({ messages: [{ role: 'user', content: '在吗' }] });
    expect(sent[0]?.options).toMatchObject({ num_predict: 8192, num_ctx: 32768 });
  });
});
