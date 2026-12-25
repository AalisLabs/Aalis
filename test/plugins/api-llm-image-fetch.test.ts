import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { fetchImageAsDataUrl } from '../../packages/api-llm/src/index.js';

// ════════════════════════════════════════════════════════════
// 服务商取回消息里网址形式的图片，内联成 data URL 交给模型服务：经调用方给的 fetchUntrusted 取，信号接这次请求的；类型取应答
// 的 Content-Type，不是图片类型的按 image/png 写。应答不是 2xx、正文超过 20 MiB 的抛出：Content-Length 先报超限的不读正文，
// 没报的边读边计、超限即断，超大或恶意的资源耗不尽内存。
// ════════════════════════════════════════════════════════════

const MAX = 20 * 1024 * 1024;
const IMAGE_URL = 'http://192.0.2.1/cat.png';

function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(chunks[i++]);
      else controller.close();
    },
  });
}

/** 只答一次的 fetchUntrusted 替身，记下收到的网址与选项 */
function answer(res: Response) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchUntrusted = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return res;
  };
  return { fetchUntrusted, calls };
}

describe('fetchImageAsDataUrl', () => {
  it('取回的图内联成 data URL，类型取 Content-Type；不是图片类型的按 image/png 写', async () => {
    const bytes = Buffer.from('jpeg-bytes');
    const jpeg = answer(new Response(bytes, { headers: { 'content-type': 'image/jpeg; charset=binary' } }));
    expect(await fetchImageAsDataUrl(jpeg.fetchUntrusted, IMAGE_URL, new AbortController().signal)).toBe(
      `data:image/jpeg;base64,${bytes.toString('base64')}`,
    );
    expect(jpeg.calls.map(call => call.url)).toEqual([IMAGE_URL]);

    const untyped = answer(new Response(bytes, { headers: { 'content-type': 'application/octet-stream' } }));
    expect(await fetchImageAsDataUrl(untyped.fetchUntrusted, IMAGE_URL, new AbortController().signal)).toBe(
      `data:image/png;base64,${bytes.toString('base64')}`,
    );
  });

  it('任意长度、任意字节都写成标准的 base64，末尾不满三个字节的补等号', async () => {
    const all = Uint8Array.from({ length: 256 + 2 }, (_, i) => i * 7);
    for (const length of [1, 2, 3, 4, 5, 256, 257, 258]) {
      const { fetchUntrusted } = answer(new Response(all.slice(0, length)));
      expect(await fetchImageAsDataUrl(fetchUntrusted, IMAGE_URL, new AbortController().signal)).toBe(
        `data:image/png;base64,${Buffer.from(all.slice(0, length)).toString('base64')}`,
      );
    }
  });

  it('取的请求接这次请求的信号：它中止时取图随之中止', async () => {
    const { fetchUntrusted, calls } = answer(new Response('x'));
    const caller = new AbortController();
    await fetchImageAsDataUrl(fetchUntrusted, IMAGE_URL, caller.signal);
    const signal = calls[0]?.init.signal;
    expect(signal?.aborted).toBe(false);
    caller.abort();
    expect(signal?.aborted).toBe(true);
  });

  it('应答不是 2xx：抛出，写明状态码', async () => {
    const { fetchUntrusted } = answer(new Response('gone', { status: 404 }));
    await expect(fetchImageAsDataUrl(fetchUntrusted, IMAGE_URL, new AbortController().signal)).rejects.toThrow('404');
  });

  it('Content-Length 超过 20 MiB：抛出，不读正文', async () => {
    let pulled = false;
    // highWaterMark 为 0：流不预先取，只在有人读时才调 pull
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled = true;
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const { fetchUntrusted } = answer(new Response(body, { headers: { 'content-length': String(MAX + 1) } }));
    await expect(fetchImageAsDataUrl(fetchUntrusted, IMAGE_URL, new AbortController().signal)).rejects.toThrow(
      String(MAX),
    );
    expect(pulled).toBe(false);
  });

  it('没报 Content-Length、边读边计超过 20 MiB：中途断开并抛出', async () => {
    const mib = new Uint8Array(1024 * 1024);
    const { fetchUntrusted } = answer(new Response(streamOf(Array.from({ length: 21 }, () => mib))));
    await expect(fetchImageAsDataUrl(fetchUntrusted, IMAGE_URL, new AbortController().signal)).rejects.toThrow(
      String(MAX),
    );
  });

  it('正好 20 MiB：照常内联', async () => {
    const mib = new Uint8Array(1024 * 1024);
    const { fetchUntrusted } = answer(new Response(streamOf(Array.from({ length: 20 }, () => mib))));
    const dataUrl = await fetchImageAsDataUrl(fetchUntrusted, IMAGE_URL, new AbortController().signal);
    expect(Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64').byteLength).toBe(MAX);
  });
});
