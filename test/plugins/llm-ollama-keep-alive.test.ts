import { describe, expect, it } from 'vitest';
import ollamaPlugin from '../../packages/plugin-llm-ollama/src/index.js';
import { summarizeError } from '../../packages/schema-log/src/index.js';
import { providerFixture } from '../fixtures/llm-provider.js';

// ════════════════════════════════════════════════════════════
// keepAlive 是带单位的时长，原样作为字符串发给 Ollama，Ollama 按 Go 的时长写法解析。无单位的数（-1、3600）经配置表成了
// "-1"、"3600"，Ollama 解析不了、每次对话都失败：配置校验不收，拒绝激活。fetch 用替身，不连本机的 Ollama。
// ════════════════════════════════════════════════════════════

const { start } = providerFixture();

/** 替身记下每个请求的路径与对话请求体 */
function stubOllama() {
  const paths: string[] = [];
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    paths.push(pathname);
    if (pathname === '/api/tags') return Response.json({ models: [{ name: 'zz-chat:1' }] });
    if (pathname === '/api/show') return Response.json({ capabilities: ['completion'] });
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ message: { role: 'assistant', content: '好的' }, done: true });
  }) as typeof fetch;
  return { paths, bodies };
}

describe('plugin-llm-ollama: keepAlive', () => {
  it.each([
    '5m',
    '-1m',
    '+5m',
    '1h30m',
    '1.5h',
    '.5h',
    '30s',
    '250ms',
    '500us',
    '500µs',
    '500μs',
    '500ns',
    '0',
    0,
  ])('写成 %j：照字符串发出', async keepAlive => {
    const { bodies } = stubOllama();
    const { model } = await start(ollamaPlugin, { baseUrl: 'https://example.invalid', keepAlive });
    await model('zz-chat:1').chat({ messages: [{ role: 'user', content: '在吗' }] });
    expect(bodies[0]?.keep_alive).toBe(String(keepAlive));
  });

  it.each([
    -1,
    3600,
    '3600',
    '5 m',
    '5mm',
    '',
  ])('写成无单位的数或不是时长的 %j：实例转为出错，原因点出 keepAlive，不发请求', async keepAlive => {
    const { paths } = stubOllama();
    const { app } = await start(ollamaPlugin, { baseUrl: 'https://example.invalid', keepAlive });
    const instance = app.plugins.getPlugin(ollamaPlugin.name);
    expect(instance?.state).toBe('error');
    expect(summarizeError(instance?.failure)).toContain('keepAlive');
    expect(paths).toEqual([]);
  });
});
