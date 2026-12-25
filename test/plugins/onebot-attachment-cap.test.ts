import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Network } from '../../packages/api-network/src/index.js';
import { readBodyCapped } from '../../packages/plugin-adapter-onebot/src/attachment-cache.js';
import { MAX_INLINE_BYTES, materializeAttachments } from '../../packages/plugin-adapter-onebot/src/attachments.js';
import { t as networkText } from '../../packages/plugin-network/src/texts.js';
import { TextError, toSource } from '../../packages/schema-i18n/src/index.js';
import { noNetwork } from '../fixtures/no-network.js';
import { PNG_BYTES, PNG_DATA_URL } from '../fixtures/service-ref.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 入站附件下载流式限额：无 Content-Length 时也不会全量缓冲耗尽内存。
// ════════════════════════════════════════════════════════════

function fakeRes(chunks: Uint8Array[], contentLength?: number): Response {
  let i = 0;
  return {
    ok: true,
    headers: {
      get: (k: string) =>
        k.toLowerCase() === 'content-length' && contentLength != null ? String(contentLength) : null,
    },
    body: {
      getReader: () => ({
        read: async () => (i < chunks.length ? { value: chunks[i++], done: false } : { value: undefined, done: true }),
        cancel: async () => undefined,
      }),
    },
  } as unknown as Response;
}

describe('readBodyCapped 流式限额', () => {
  it('成功响应没有正文时读到零字节，声明长度超限仍拒绝', async () => {
    expect(await readBodyCapped(new Response(null, { status: 204 }), 0)).toEqual(Buffer.alloc(0));
    expect(await readBodyCapped(new Response(null, { headers: { 'Content-Length': '1' } }), 0)).toBeNull();
  });

  it('流式累计超 maxBytes → 早退返回 null（不全量缓冲）', async () => {
    expect(await readBodyCapped(fakeRes([new Uint8Array(600), new Uint8Array(600)]), 1000)).toBeNull();
  });

  it('Content-Length 头即超限 → 立即拒，不拉取', async () => {
    expect(await readBodyCapped(fakeRes([], 99999), 1000)).toBeNull();
  });

  it('在 maxBytes 内 → 返回完整 buffer', async () => {
    const buf = await readBodyCapped(fakeRes([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])]), 1000);
    expect(buf?.length).toBe(5);
  });
});

// ── SILK 短路：QQ 语音原生格式 ffmpeg 无解码器，转码前就地跳过，不 spawn 子进程 ──

import type { AttachmentInput } from '../../packages/api-media/src/index.js';
import { cacheOneAttachment } from '../../packages/plugin-adapter-onebot/src/attachment-cache.js';

/** 交给存法的各份：存法是替身，交回 `zz-stored:<种类>` */
const stored: AttachmentInput[] = [];

/** 没存下的原因，按交出的先后 */
const reasons: string[] = [];
beforeEach(() => void reasons.splice(0));

/** 落盘一个附件：name 是附件的原文件名；没存下的原因记进 reasons */
const cache = (
  storage: unknown,
  proc: unknown,
  kind: 'image' | 'audio' | 'video' | 'file',
  source: string,
  maxBytes: number,
  signal: AbortSignal,
  name?: string,
  network: Pick<Network, 'fetchUntrusted'> = noNetwork,
) =>
  cacheOneAttachment(
    storage as never,
    proc as never,
    network,
    kind,
    source,
    name,
    async file => {
      stored.push(file);
      return `zz-stored:${file.kind}`;
    },
    maxBytes,
    signal,
    reason => void reasons.push(toSource(reason)),
  );

describe('cacheOneAttachment SILK 短路', () => {
  it('SILK 音频：不尝试转码（makeTempDir 零调用）、返回 null 保留原 URL', async () => {
    const silk = Buffer.concat([Buffer.from('#!SILK_V3'), Buffer.alloc(16)]);
    const source = `data:audio/silk;base64,${silk.toString('base64')}`;
    const storage = { writeFile: async () => {} };
    const proc = {
      makeTempDir: async () => {
        throw new Error('不应触发转码（SILK 应在 ffmpeg 之前短路）');
      },
    };
    const out = await cache(
      storage as never,
      proc as never,
      'audio',
      source,
      1024 * 1024,
      new AbortController().signal,
    );
    expect(out).toBeNull();
    expect(reasons).toEqual(['不支持 SILK 语音转码']);
  });
});

// ── 转码的输入：ffmpeg 按内容探测格式，临时文件一律叫 in.bin ──

describe('cacheOneAttachment 语音转码', () => {
  it('交给 ffmpeg 的临时文件叫 in.bin，不按判定的格式起扩展名；存下的是转出的 WAV，带着原文件名', async () => {
    const mp3 = Buffer.concat([Buffer.from('ID3'), Buffer.from([4, 0, 0, 0, 0, 0, 0]), Buffer.alloc(16)]);
    const written: string[] = [];
    const inputs: string[] = [];
    stored.length = 0;
    const out = await cache(
      {
        writeFile: async (uri: string) => void written.push(uri),
        readFile: async () => Buffer.alloc(300),
      } as never,
      {
        makeTempDir: async () => ({ uri: 'tmp:/t', path: '/zz-tmp/t', cleanup: async () => {} }),
        execFile: async (_cmd: string, args: string[]) => {
          inputs.push(args[args.indexOf('-i') + 1]);
          return { stdout: '', stderr: '' };
        },
      } as never,
      'audio',
      `data:audio/mpeg;base64,${mp3.toString('base64')}`,
      1024 * 1024,
      new AbortController().signal,
      'voice.mp3',
    );
    expect(out).toBe('zz-stored:audio');
    expect(stored).toEqual([{ kind: 'audio', bytes: Buffer.alloc(300), name: 'voice.mp3' }]);
    expect(written[0]).toBe('tmp:/t/in.bin');
    expect(inputs).toEqual(['/zz-tmp/t/in.bin']);
  });

  it.each([
    ['到了时限被停掉的写超时，不拿 ffmpeg 的进度当原因', true, '语音转码超过 60 秒没做完，已停下'],
    ['没到时限的写 ffmpeg 最后说的', false, '语音转码失败：size= 12288KiB time=00:06:33.21'],
  ])('转码没成：%s', async (_label, late, reason) => {
    const limit = new AbortController();
    const clock = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
    reasons.length = 0;
    const out = await cache(
      { writeFile: async () => {} } as never,
      {
        makeTempDir: async () => ({ uri: 'tmp:/t', path: '/zz-tmp/t', cleanup: async () => {} }),
        execFile: async (_cmd: string, _args: string[], { timeout }: { timeout: number }) => {
          expect(clock).toHaveBeenLastCalledWith(timeout);
          if (late) limit.abort();
          throw Object.assign(new Error('ffmpeg 退出码 null (signal SIGKILL)'), {
            result: { code: null, signal: 'SIGKILL', stdout: '', stderr: 'size= 12288KiB time=00:06:33.21\n' },
          });
        },
      } as never,
      'audio',
      `data:audio/amr;base64,${Buffer.alloc(10).toString('base64')}`,
      1024 * 1024,
      new AbortController().signal,
    );
    clock.mockRestore();
    expect(out).toBeNull();
    expect(reasons).toEqual([reason]);
  });
});

// ── 大小闸必须覆盖全部来源：此前只有 http 分支真限额 ──

describe('cacheOneAttachment 大小闸覆盖全部来源', () => {
  it('storage 来源：先 stat 再决定，超限不读进内存', async () => {
    let readCalled = false;
    const storage = {
      stat: async () => ({ size: 50 * 1024 * 1024 }),
      readFile: async () => {
        readCalled = true;
        return new Uint8Array(0);
      },
      writeFile: async () => {},
    };
    const out = await cache(
      storage as never,
      {} as never,
      'file',
      'data:/files/big.bin',
      1024 * 1024,
      new AbortController().signal,
    );
    expect(out).toBeNull();
    expect(readCalled, '超限文件被整份读进内存 = 无谓地占用一次峰值内存，正是这条要挡的').toBe(false);
  });

  it('storage 来源：未超限照常读取', async () => {
    const storage = {
      stat: async () => ({ size: 3 }),
      readFile: async () => new Uint8Array([1, 2, 3]),
      writeFile: async () => {},
    };
    const out = await cache(
      storage as never,
      {} as never,
      'file',
      'data:/files/small.bin',
      1024 * 1024,
      new AbortController().signal,
    );
    expect(out, '正常大小不该被误拒').not.toBeNull();
  });

  it('OS 绝对路径来源：maxBytes 透传给 readExternalFile', async () => {
    const seen: Array<number | undefined> = [];
    const proc = {
      readExternalFile: async (_path: string, maxBytes?: number) => {
        seen.push(maxBytes);
        throw new Error('外部文件超过上限');
      },
    };
    const out = await cache(
      { writeFile: async () => {} } as never,
      proc as never,
      'file',
      '/var/napcat/cache/big.mp4',
      1024 * 1024,
      new AbortController().signal,
    );
    expect(out).toBeNull();
    expect(seen, '不透传上限的话，实现侧无从预检，只能整份读完再判').toEqual([1024 * 1024]);
  });
});

// ── 交给存法的是原样的字节、附件种类与原文件名：扩展名由会话附件按内容判出 ──

describe('cacheOneAttachment 交给存法的', () => {
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24)]);

  it.each([
    ['带原文件名', 'a.png'],
    ['没有原文件名', undefined],
  ])('%s：原样的字节、种类与名字，交回存法给的地址', async (_label, name) => {
    stored.length = 0;
    const out = await cache(
      {} as never,
      {} as never,
      'image',
      `data:application/octet-stream;base64,${PNG.toString('base64')}`,
      1024 * 1024,
      new AbortController().signal,
      name,
    );
    expect(out).toBe('zz-stored:image');
    expect(stored).toEqual([{ kind: 'image', bytes: PNG, name }]);
  });
});

// ── 中止：下载与转码途中中止时抛中止原因，不按取不到、转不了处理 ──

describe('cacheOneAttachment 中止', () => {
  it('读取途中中止、随后读取出错：抛中止原因，不当成取不到', async () => {
    const ac = new AbortController();
    const pending = cache(
      { writeFile: async () => {} } as never,
      {
        readExternalFile: async () => {
          ac.abort(new Error('zz-停用'));
          throw new Error('读到一半断了');
        },
      } as never,
      'file',
      '/zz-napcat/cache/a.bin',
      1024 * 1024,
      ac.signal,
    );
    await expect(pending).rejects.toThrow('zz-停用');
  });

  it('转码途中中止：抛中止原因，不当成转码失败', async () => {
    const mp3 = Buffer.concat([Buffer.from('ID3'), Buffer.from([4, 0, 0, 0, 0, 0, 0]), Buffer.alloc(16)]);
    const ac = new AbortController();
    let transcoding = false;
    const pending = cache(
      { writeFile: async () => {} } as never,
      {
        makeTempDir: async () => ({ uri: 'tmp:/t', path: '/zz-tmp/t', cleanup: async () => {} }),
        execFile: (_cmd: string, _args: string[], opts: { signal?: AbortSignal }) =>
          new Promise((_, reject) => {
            transcoding = true;
            const stopped = new Error('execFile ffmpeg 退出码 null (signal SIGTERM)');
            opts.signal?.addEventListener('abort', () => reject(stopped), { once: true });
          }),
      } as never,
      'audio',
      `data:audio/mpeg;base64,${mp3.toString('base64')}`,
      1024 * 1024,
      ac.signal,
    );
    await expect.poll(() => transcoding).toBe(true);
    ac.abort(new Error('zz-停用'));
    await expect(pending).rejects.toThrow('zz-停用');
    expect(reasons).toEqual([]);
  });
});

// ── 没存下的原因：每次一条，下载失败写对方或网络服务的原话，超过上限写生效的上限，两种不混 ──

describe('cacheOneAttachment 没存下时交出原因', () => {
  const url = 'https://example.invalid/a';
  const dataUrl = (bytes: number) => `data:application/octet-stream;base64,${Buffer.alloc(bytes).toString('base64')}`;
  const never = new AbortController().signal;
  const from = (fetchUntrusted: Network['fetchUntrusted'], maxBytes = 1000) =>
    cache({}, {}, 'file', url, maxBytes, never, undefined, { fetchUntrusted });

  it('出口拒绝：带出网络服务的原话', async () => {
    const refused = new TextError(networkText('localName', { host: 'localhost' }));
    expect(await from(() => Promise.reject(refused))).toBeNull();
    expect(reasons).toEqual(['附件下载失败：拒绝访问本机的主机名 localhost。']);
  });

  it('对方回 404：写状态码', async () => {
    expect(await from(async () => new Response('没有了', { status: 404 }))).toBeNull();
    expect(reasons).toEqual(['附件下载失败：HTTP 404']);
  });

  it('读到一半断流：写断流的报错', async () => {
    const broken = new ReadableStream({ pull: controller => controller.error(new Error('zz-断流')) });
    expect(await from(async () => new Response(broken))).toBeNull();
    expect(reasons).toEqual(['附件下载失败：zz-断流']);
  });

  it('连不上：写底下的原因', async () => {
    const refused = new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 192.0.2.1:443') });
    expect(await from(() => Promise.reject(refused))).toBeNull();
    expect(reasons).toEqual(['附件下载失败：fetch failed ← connect ECONNREFUSED 192.0.2.1:443']);
  });

  it('网址写坏了，网络服务的原话里带着整个网址：整个去掉', async () => {
    const fetchUntrusted = (address: string) => Promise.reject(new Error(`${address} 不是网址。`));
    const broken = 'https://bad host.invalid/a?rkey=zz-secret';
    expect(await cache({}, {}, 'file', broken, 1000, never, undefined, { fetchUntrusted })).toBeNull();
    expect(reasons).toEqual(['附件下载失败：… 不是网址。']);
  });

  it('实现端给的本机路径读不到：只写文件名，不写在哪个目录', async () => {
    const proc = { readExternalFile: (path: string) => readFile(path) };
    expect(await cache({}, proc, 'audio', '/zz-someone/App Data/zz-voice.mp3', 1000, never)).toBeNull();
    expect(reasons).toEqual(["附件下载失败：ENOENT: no such file or directory, open 'zz-voice.mp3'"]);
  });

  it('data URL 解不开：按下载失败报', async () => {
    expect(await cache({}, {}, 'image', 'data:image/png,abc', 1000, never)).toBeNull();
    expect(reasons).toEqual([expect.stringMatching(/^附件下载失败：.+/)]);
  });

  it('超过上限：写生效的上限，不说下载失败', async () => {
    const big = { stat: async () => ({ size: 1001 }) };
    const proc = {
      makeTempDir: async () => ({ uri: 'tmp:/t', path: '/virtual', cleanup: async () => {} }),
      execFile: async () => {},
    };
    const wav = { writeFile: async () => {}, readFile: async () => Buffer.alloc(1001) };
    const over = [
      await from(async () => new Response(Buffer.alloc(1001))),
      await cache(big, {}, 'file', 'data:/files/big.bin', 1000, never),
      await cache({}, {}, 'file', dataUrl(1001), 1000, never),
      await cache(wav, proc, 'audio', dataUrl(10), 1000, never), // 原音没超，转出的 WAV 超了
    ];
    expect(over).toEqual([null, null, null, null]);
    expect(reasons).toEqual(Array(4).fill('附件超过单文件上限 1,000 字节'));
  });

  it.each([
    ['没装 ffmpeg', { execFile: () => Promise.reject(new Error('spawn ffmpeg ENOENT')) }, 'spawn ffmpeg ENOENT'],
    [
      '临时音频写不进盘',
      { writeFile: () => Promise.reject(new Error("ENOSPC: no space left on device, open '/zz-a/App Data/in.bin'")) },
      "ENOSPC: no space left on device, open 'in.bin'",
    ],
    [
      'ffmpeg 读不了',
      {
        execFile: (_cmd: string, args: string[]) => {
          const stderr = `ffmpeg version 7.1\nError opening input file ${args[1]}: ${'x'.repeat(180)}\n`;
          return Promise.reject(Object.assign(new Error('execFile ffmpeg 退出码 183'), { result: { stderr } }));
        },
      },
      ` input file in.bin: ${'x'.repeat(180)}`,
    ],
    ['转出来是空的', { readFile: async () => Buffer.alloc(255) }, '转出来的音频是空的'],
  ])('语音转不了（%s）：写明为什么，不写在本机哪个目录', async (_what, broken, why) => {
    const path = '/zz-a/App Data/t';
    const both = {
      makeTempDir: async () => ({ uri: 'tmp:/t', path, cleanup: async () => {} }),
      execFile: async () => {},
      writeFile: async () => {},
      readFile: async () => Buffer.alloc(256),
      ...broken,
    };
    expect(await cache(both, both, 'audio', dataUrl(10), 1000, never)).toBeNull();
    expect(reasons).toEqual([`语音转码失败：${why}`]);
  });

  it.each([
    [
      '附件写不进盘',
      () =>
        cacheOneAttachment(
          {} as never,
          {} as never,
          noNetwork,
          'image',
          dataUrl(10),
          undefined,
          async () => {
            throw new Error("EACCES: permission denied, open '/srv/zz-someone/abc.tmp'");
          },
          1000,
          never,
          reason => void reasons.push(toSource(reason)),
        ),
      "附件保存失败：EACCES: permission denied, open 'abc.tmp'",
    ],
    [
      '转码的临时目录建不出',
      () => {
        const makeTempDir = () =>
          Promise.reject(new Error("ENOSPC: no space left on device, mkdir '/srv/zz-someone/t'"));
        return cache({}, { makeTempDir }, 'audio', dataUrl(10), 1000, never);
      },
      "附件保存失败：ENOSPC: no space left on device, mkdir 't'",
    ],
  ])('%s：原因交出一次，再抛给调用方，都不写在本机哪个目录', async (_what, run, reason) => {
    await expect(run()).rejects.toThrow(new Error(reason));
    expect(reasons).toEqual([reason]);
  });

  it('存的途中中止：抛中止原因，不交原因', async () => {
    const ac = new AbortController();
    const store = async () => {
      ac.abort(new Error('zz-停用'));
      throw new Error('写到一半断了');
    };
    const pending = cacheOneAttachment(
      {} as never,
      {} as never,
      noNetwork,
      'image',
      dataUrl(10),
      undefined,
      store,
      1000,
      ac.signal,
      reason => void reasons.push(toSource(reason)),
    );
    await expect(pending).rejects.toThrow('zz-停用');
    expect(reasons).toEqual([]);
  });

  it('存下了：不交原因', async () => {
    expect(await from(async () => new Response(Buffer.alloc(1000)))).toBe('zz-stored:file');
    expect(reasons).toEqual([]);
  });
});

it('内联音频原件超限时不进转码，正好达到上限可以存', async () => {
  const proc = {
    makeTempDir: vi.fn(async () => ({ uri: 'tmp:/t', path: '/virtual', cleanup: async () => {} })),
    execFile: async () => {},
  };
  const storage = { writeFile: async () => {}, readFile: async () => Buffer.alloc(300) };
  const run = (size: number) =>
    cache(
      storage,
      proc,
      'audio',
      `data:audio/wav;base64,${Buffer.alloc(size).toString('base64')}`,
      40000,
      new AbortController().signal,
    );
  expect(await run(96044)).toBeNull();
  expect(proc.makeTempDir).not.toHaveBeenCalled();
  expect(await run(40000)).toBe('zz-stored:audio');
});

it('大图退回宿主文件地址与本机绝对路径都能还原文件名，带参数的图片按字节内联', async () => {
  const path = '/shared/图#2%20.png';
  const inline = PNG_DATA_URL.replace(';base64', ';charset=utf-8;name=a.png;BASE64');
  const result = await materializeAttachments(
    ['data:/pic/large.png', path, inline].map(data => ({ kind: 'image', data })),
    {
      stat: async () => ({ size: 11 * 1024 * 1024 }),
      readFileRange: async (_: string, start: number, end: number) => Buffer.concat([PNG_BYTES], end - start),
      resolveLocalPath: async () => path,
    } as never,
    { unsupported: () => true, send: async () => ({}) },
    new AbortController().signal,
    silentLogger(),
  );
  expect(result.segments.slice(0, 2).map(seg => fileURLToPath(String(seg.data.url)))).toEqual([path, path]);
  expect(result.segments[2].data.url).toBe(`base64://${PNG_BYTES.toString('base64')}`);
});

it('大图退回宿主文件地址时取不到路径：拒发原因写明取路径的报错', async () => {
  const size = 11 * 1024 * 1024;
  const result = await materializeAttachments(
    [{ kind: 'image', data: 'data:/pic/large.png' }],
    {
      stat: async () => ({ size }),
      readFileRange: async (_: string, start: number, end: number) => Buffer.concat([PNG_BYTES], end - start),
      resolveLocalPath: async () => {
        throw new Error('存储提供者不支持 resolveLocalPath');
      },
    } as never,
    { unsupported: () => true, send: async () => ({}) },
    new AbortController().signal,
    silentLogger(),
  );
  expect(result.segments).toEqual([]);
  expect(result.errors.map(e => (e.error as Error).message)).toEqual([
    `${size}B 超过内联上限，实现端不支持分块上传，取不到宿主路径：存储提供者不支持 resolveLocalPath`,
  ]);
});

it('超过内联上限的 data URL 附件不发出：回报未发出，只记一条告警', async () => {
  const warns: string[] = [];
  const big = `data:image/png;base64,${Buffer.concat([PNG_BYTES], MAX_INLINE_BYTES + 1).toString('base64')}`;
  const result = await materializeAttachments(
    [{ kind: 'image', data: big }],
    {} as never,
    { unsupported: () => true, send: async () => ({}) },
    new AbortController().signal,
    { ...silentLogger(), warn: (...args: unknown[]) => void warns.push(args.join(' ')) },
  );
  expect(result.segments).toEqual([]);
  expect(result.errors.map(e => e.kind)).toEqual(['image']);
  expect(warns).toEqual(['OneBot 图片附件未发出: attachment too large for base64 inline']);
});
