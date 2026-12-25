import { afterEach, describe, expect, it } from 'vitest';
import { asr } from '../../packages/api-asr/src/index.js';
import { hooks } from '../../packages/api-hooks/src/index.js';
import { fetchImageAsDataUrl } from '../../packages/api-llm/src/index.js';
import { sessionAttachments } from '../../packages/api-media/src/index.js';
import { type Network, network } from '../../packages/api-network/src/index.js';
import { processService } from '../../packages/api-process/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { storage } from '../../packages/api-storage/src/index.js';
import type { RegisteredTool } from '../../packages/api-tools/src/index.js';
import { App, type PluginDefinition, provide } from '../../packages/core/src/index.js';
import { cacheOneAttachment } from '../../packages/plugin-adapter-onebot/src/attachment-cache.js';
import { downloadForInline, MAX_INLINE_BYTES } from '../../packages/plugin-adapter-onebot/src/attachments.js';
import asrOpenai from '../../packages/plugin-asr-openai/src/index.js';
import asrWhisper from '../../packages/plugin-asr-whisper-cpp/src/index.js';
import fileReader from '../../packages/plugin-file-reader/src/index.js';
import { setMediaRuntime } from '../../packages/plugin-media/src/runtime.js';
import { safeFetchBuffer } from '../../packages/plugin-media/src/safe-fetch.js';
import { loadImage } from '../../packages/plugin-office/src/utils.js';
import { registerHttpTools } from '../../packages/plugin-tool-system/src/tools/http.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import type { IncomingMessage } from '../../packages/schema-message/src/index.js';
import { stubBoundTools } from '../fixtures/bound-tools.js';
import { registerHubs } from '../fixtures/hubs.js';
import { localDeps } from '../fixtures/local-deps.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { sessionAttachmentsOver } from '../fixtures/session-attachments.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { toolContext } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// 各处限长下载在没有正文、正好等于上限、累计超限、声明超限、错误状态时交出什么。后三种一律断开正文，断开失败（对方的流
// 已经坏了）不盖过原来的原因：这里的流都断不开，断开时抛错。应答是内存里的，网络服务是替身，不联网
// ════════════════════════════════════════════════════════════

const FILE_URL = 'https://example.invalid/a';
const MIB = 1024 * 1024;
const LIMIT = 20 * MIB;

type FetchUntrusted = Network['fetchUntrusted'];

const apps: App[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** 起一个只有网络服务替身的应用 */
function appWith(fetchUntrusted: FetchUntrusted) {
  const app = new App({ logger: silentLogger() });
  apps.push(app);
  const host = app.bind({ provide, hooks, asr });
  host.provide.use(network, {
    fetchUntrusted: (_caller: string, url: string, init?: RequestInit) => fetchUntrusted(url, init),
  } as never);
  return { app, host };
}

const failure = (run: Promise<unknown>) =>
  run.then(
    () => '没有报错',
    (err: unknown) => (err instanceof Error ? err.message : String(err)),
  );

const transcribe = (plugin: PluginDefinition, config: Record<string, unknown>) => async (fetch: FetchUntrusted) => {
  const { app, host } = appWith(fetch);
  host.provide.use(processService, { makeTempDir: async () => ({ cleanup: async () => {} }) } as never);
  host.provide.use(storage, {} as never);
  await app.plugins.register(plugin, config);
  return failure(host.asr.use.transcribe({ attachment: { kind: 'audio', data: FILE_URL } }));
};

/** 文件读取给这个附件写的描述 */
async function describeFile(fetch: FetchUntrusted) {
  const { app, host } = appWith(fetch);
  await registerHubs(app);
  const store = memoryStorage(new Map());
  host.provide.use(storage, store);
  host.provide.use(sessionAttachments, sessionAttachmentsOver(store));
  host.provide.use(sessionManager, sessionTableManager([]));
  await app.plugins.register(fileReader, {});
  const message: IncomingMessage = {
    content: '',
    sessionId: 's',
    platform: 'test',
    attachments: [{ kind: 'file', name: 'a.txt', data: FILE_URL }],
  };
  await host.hooks.use.run('agent:input:before', { message, signal: new AbortController().signal }, async () => {});
  return message._attachmentDescriptions?.[0];
}

const httpTool = (name: string) => async (fetch: FetchUntrusted) => {
  let handler: RegisteredTool['handler'] | undefined;
  registerHttpTools(
    stubBoundTools({
      onRegister: tool => {
        if (tool.definition.function.name === name) handler = tool.handler;
      },
    }),
    {
      defaultTimeout: 30_000,
      maxResponseSize: LIMIT,
      ...localDeps('/w', { writeFile: async path => path }),
      network: { fetchUntrusted: fetch },
    },
  );
  const { error, size, body } = JSON.parse(
    (await handler?.({ url: FILE_URL, savePath: 'a' }, toolContext({ sessionId: 's' }))) as string,
  );
  return error ?? size ?? body;
};

interface Place {
  readonly name: string;
  /** 取一次，交出看得到的结果：报错的原话，或取到的内容 */
  readonly run: (fetchUntrusted: FetchUntrusted) => Promise<unknown>;
  readonly limit?: number;
  readonly empty: unknown;
  readonly over: string;
  readonly declared: string;
  /** 省略的是把错误状态的正文照常读回来的 */
  readonly status?: string;
}

const audio = {
  empty: '下载失败：上游无响应体',
  over: `音频过大 (流式累计 > ${LIMIT})`,
  declared: `音频过大 (${LIMIT + 1} > ${LIMIT})`,
  status: '下载失败 404',
};

const PLACES: Place[] = [
  {
    name: 'fetchImageAsDataUrl',
    run: fetch => failure(fetchImageAsDataUrl(fetch, FILE_URL, new AbortController().signal)),
    empty: '图片应答正文为空',
    over: `图片超过 ${LIMIT} 字节的上限`,
    declared: `图片超过 ${LIMIT} 字节的上限`,
    status: '取图片的应答是 404',
  },
  {
    name: 'plugin-adapter-onebot 存收发的附件',
    run: async fetchUntrusted => {
      let outcome: unknown;
      await cacheOneAttachment(
        {} as never,
        {} as never,
        { fetchUntrusted },
        'file',
        FILE_URL,
        undefined,
        async file => {
          outcome = file.bytes.byteLength;
          return 'attachments:/s/a';
        },
        LIMIT,
        new AbortController().signal,
        reason => {
          outcome = toSource(reason);
        },
      );
      return outcome;
    },
    empty: 0,
    over: '附件超过单文件上限 20,971,520 字节',
    declared: '附件超过单文件上限 20,971,520 字节',
    status: '附件下载失败：HTTP 404',
  },
  {
    name: 'plugin-adapter-onebot 内联发出的附件',
    run: fetchUntrusted =>
      downloadForInline(FILE_URL, { fetchUntrusted }, new AbortController().signal, silentLogger()).then(
        bytes => bytes.byteLength,
        (err: Error) => err.message,
      ),
    limit: MAX_INLINE_BYTES,
    empty: 0,
    over: '超过内联上限，不交给实现端去下载，已拒发',
    declared: '超过内联上限，不交给实现端去下载，已拒发',
    status: `download failed (404): ${new URL(FILE_URL).hostname}`,
  },
  { name: 'plugin-asr-openai', run: transcribe(asrOpenai, { apiKey: 'k' }), ...audio },
  { name: 'plugin-asr-whisper-cpp', run: transcribe(asrWhisper, { modelPath: '/nonexistent/ggml.bin' }), ...audio },
  {
    name: 'plugin-file-reader',
    run: describeFile,
    empty: expect.stringContaining('--- 文件内容 ---'),
    over: `[文件: a.txt - 超过大小限制 (> 20 MiB) | ref:${FILE_URL}]`,
    declared: `[文件: a.txt - 超过大小限制 (20 MiB > 20 MiB) | ref:${FILE_URL}]`,
    status: '[文件: a.txt - 处理失败：下载失败：HTTP 404]',
  },
  {
    name: 'plugin-media',
    run: fetchUntrusted => {
      setMediaRuntime({ network: { fetchUntrusted } } as never);
      return failure(safeFetchBuffer(FILE_URL));
    },
    empty: '上游无响应体',
    over: '资源过大，超过网址下载上限 20 MiB',
    declared: '资源过大，超过网址下载上限 20 MiB',
    status: '上游返回 404',
  },
  {
    name: 'plugin-office',
    run: fetchUntrusted =>
      failure(loadImage(localDeps('/w'), { fetchUntrusted }, FILE_URL, toolContext({ sessionId: 's' }))),
    empty: `图片下载失败：上游无响应体 ${FILE_URL}`,
    over: `图片过大 (流式累计 > ${LIMIT})：${FILE_URL}`,
    declared: `图片过大 (${LIMIT + 1} > ${LIMIT})：${FILE_URL}`,
    status: `图片下载失败：404 ${FILE_URL}`,
  },
  {
    name: 'http_request',
    run: httpTool('http_request'),
    empty: expect.stringMatching(/\n---\n$/),
    over: `请求失败：响应体过大，超过限制 ${LIMIT} 字节`,
    declared: `响应体过大 (${LIMIT + 1} 字节)，超过限制 ${LIMIT} 字节`,
  },
  {
    name: 'http_download',
    run: httpTool('http_download'),
    empty: 0,
    over: `下载失败：响应体过大，超过限制 ${LIMIT} 字节`,
    declared: `下载内容过大 (${LIMIT + 1} 字节)，超过限制 ${LIMIT} 字节`,
    status: '下载失败：HTTP 404 ',
  },
];

/** 取一次：正文断不开（断开时抛错）。stopped 是断开过没有：取消了正文，或交给取网址的信号中止了 */
async function take(place: Place, chunks: Uint8Array[], init?: ResponseInit) {
  let stopped = false;
  const rest = [...chunks];
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = rest.shift();
      if (next) controller.enqueue(next);
      else controller.close();
    },
    cancel() {
      stopped = true;
      throw new Error('zz-断不开');
    },
  });
  const outcome = await place.run(async (_url, { signal } = {}) => {
    signal?.addEventListener('abort', () => {
      stopped = true;
    });
    return new Response(body, init);
  });
  return { outcome, stopped };
}

it('发出的网址附件取不到：日志与原因里只写主机名，不留带签名的网址', async () => {
  const lines: unknown[] = [];
  const logger = { ...silentLogger(), debug: (...args: unknown[]) => void lines.push(...args) };
  const fetchUntrusted = async () => new Response(null, { status: 403 });
  const { signal } = new AbortController();
  const failed = downloadForInline('https://h.invalid/a.png?sig=zz-secret', { fetchUntrusted }, signal, logger);
  await expect(failed).rejects.toThrow('download failed (403): h.invalid');
  expect(lines).toEqual(['OneBot 下载远程附件: h.invalid']);
  // 网络服务拒绝的，它的原话里带着整个网址
  const refused = async (url: string) => {
    throw new Error(`${url} 不是网址。`);
  };
  const broken = downloadForInline(
    'https://bad host.invalid/a.png?sig=zz-secret',
    { fetchUntrusted: refused },
    signal,
    logger,
  );
  await expect(broken).rejects.toThrow(new Error('… 不是网址。'));
});

it('发出的网址附件下到一半停用：抛中止原因', async () => {
  const stop = new AbortController();
  const fetchUntrusted = async () => {
    stop.abort(new Error('zz-停用'));
    throw new Error('断了');
  };
  const failed = downloadForInline('https://h.invalid/a.png', { fetchUntrusted }, stop.signal, silentLogger());
  await expect(failed).rejects.toThrow('zz-停用');
});

describe.each(PLACES)('$name', place => {
  const limit = place.limit ?? LIMIT;
  const mib = new Uint8Array(MIB);
  const full: Uint8Array[] = Array(limit / MIB).fill(mib);

  it('没有正文', async () => {
    expect(await place.run(async () => new Response(null))).toEqual(place.empty);
  });

  it('声明的长度与正文都正好等于上限：读完，不算超限', async () => {
    const { outcome, stopped } = await take(place, full, { headers: { 'content-length': String(limit) } });
    expect([place.over, place.declared]).not.toContain(outcome);
    expect(stopped).toBe(false);
  });

  it('正文累计超过上限：断开，断不开也照样写超限', async () => {
    expect(await take(place, [...full, new Uint8Array(1), mib, mib])).toEqual({ outcome: place.over, stopped: true });
  });

  it('声明的长度超过上限：断开，断不开也照样写超限', async () => {
    expect(await take(place, [mib, mib], { headers: { 'content-length': String(limit + 1) } })).toEqual({
      outcome: place.declared,
      stopped: true,
    });
  });

  if (place.status) {
    it('错误状态：断开，断不开也照样写状态码', async () => {
      expect(await take(place, [mib, mib], { status: 404 })).toEqual({ outcome: place.status, stopped: true });
    });
  }
});
