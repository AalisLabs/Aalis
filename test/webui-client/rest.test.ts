// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getJson, postJson, RestError } from '../../packages/plugin-webui-client/src/rest.js';

// 管理面 REST 的报错文字：入站核对的拒绝（421、403）正文是纯文本，不是 JSON 的正文就是报错文字，过长的截断；
// JSON 回应照旧取其中的 error，没有 error 的写路径与状态码

afterEach(() => {
  vi.unstubAllGlobals();
});

/** fetch 一律回这个状态与正文 */
function reply(status: number, body: string, type = 'text/plain; charset=utf-8'): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(body, { status, headers: { 'content-type': type } })),
  );
}

describe('REST 的报错文字', () => {
  it('前端收到纯文本的拒绝回应时显示正文', async () => {
    const text = '请求的主机名不在认的名单里（经反向代理或域名访问时，把它加进网络出口「入站」里的主机白名单）。';
    reply(421, text);
    const error = await postJson('/api/zz', {}).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(RestError);
    expect(error).toMatchObject({ message: text, status: 421 });
  });

  it('纯文本的正文过长时只取前 200 个字符', async () => {
    reply(403, '拒'.repeat(500));
    const error = await getJson('/api/zz', new AbortController().signal).catch((err: unknown) => err);
    expect(error).toMatchObject({ message: '拒'.repeat(200), status: 403 });
  });

  it('JSON 回应里没有 error 时写路径与状态码，不把 JSON 原文当报错', async () => {
    reply(500, JSON.stringify({ ok: false }), 'application/json');
    const error = await getJson('/api/zz', new AbortController().signal).catch((err: unknown) => err);
    expect(error).toMatchObject({ message: '/api/zz 回了 500', status: 500 });
  });
});
