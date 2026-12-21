import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { events } from '../../packages/api-events/src/index.js';
import { media } from '../../packages/api-media/src/index.js';
import { sessionManager } from '../../packages/api-session-manager/src/index.js';
import { toolFailed, tools } from '../../packages/api-tools/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import imageSenderPlugin from '../../packages/plugin-image-sender/src/index.js';
import { recordTools } from '../fixtures/bound-tools.js';
import { provideEvents } from '../fixtures/hubs.js';
import { sessionTableManager } from '../fixtures/session-table.js';
import { toolContext } from '../fixtures/tool-call.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// preview_image 随 media 在场注册：识别全靠 media，media 缺席时这个工具只会返回
// 「未启用 media 服务」，挂着只是让 agent 做一次无效尝试。media 上线才挂、离场即撤。
// ════════════════════════════════════════════════════════════

const tick = () => new Promise(r => setTimeout(r, 0));

describe('preview_image 跟随 media 在场', () => {
  let app: App;
  let provideMedia: () => () => void;
  const registered = new Set<string>();

  beforeEach(async () => {
    registered.clear();
    app = new App({ logger: silentLogger() });
    provideEvents(app);
    const host = app.bind({ provide, events });
    host.provide.use(sessionManager, sessionTableManager([]));
    host.provide.use(tools, {
      register: (t: { definition: { function: { name: string } } }) => {
        const name = t.definition.function.name;
        registered.add(name);
        return () => registered.delete(name);
      },
      registerGroup: () => () => {},
    } as never);
    provideMedia = () => host.provide.use(media, { describeImage: async () => '一只猫' } as never);
    await app.plugins.register(imageSenderPlugin, {});
  });

  afterEach(async () => {
    await app.stop();
  });

  it('media 缺席不挂；media 上线补挂；media 下线撤回（send_attachment 始终在）', async () => {
    expect(registered.has('send_attachment')).toBe(true);
    expect(registered.has('preview_image'), 'media 缺席时不该挂 preview_image').toBe(false);

    const withdraw = provideMedia();
    await tick();
    expect(registered.has('preview_image'), 'media 上线后应补挂 preview_image').toBe(true);

    withdraw();
    await tick();
    expect(registered.has('preview_image'), 'media 下线后应撤回 preview_image').toBe(false);
    expect(registered.has('send_attachment')).toBe(true);
  });
});

/** 记录每次识图的信号，默认等到中止才返回。 */
async function bootPreview(describe?: (url: string, hint?: string) => Promise<string>) {
  const app = new App({ logger: silentLogger() });
  provideEvents(app);
  const host = app.bind({ provide });
  host.provide.use(sessionManager, sessionTableManager([]));
  const { service, handlers } = recordTools();
  host.provide.use(tools, service);
  const signals: Array<AbortSignal | undefined> = [];
  host.provide.use(media, {
    describeImage: (_url: string, opts?: { signal?: AbortSignal; hint?: string }) => {
      signals.push(opts?.signal);
      if (describe) return describe(_url, opts?.hint);
      if (opts?.signal?.aborted) return Promise.reject(opts.signal.reason);
      return new Promise<string>((_, reject) =>
        opts?.signal?.addEventListener('abort', () => reject(opts.signal?.reason), { once: true }),
      );
    },
  } as never);
  await app.plugins.register(imageSenderPlugin, {});
  const preview = handlers.get('preview_image');
  if (!preview) throw new Error('preview_image 没有登记');
  return { app, preview, signals };
}

describe('preview_image 的识图接这次调用的中止信号与时限', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('预览跳过无法解析的网址，只识别有效的候选图', async () => {
    const { app, preview, signals } = await bootPreview(async () => '图片');
    try {
      const urls = ['https://', 'HTTPS://example.invalid/a'];
      const out = String(await preview({ urls }, toolContext({ sessionId: 's' })));
      expect(toolFailed(out), '看成了一张就不算失败').toBe(false);
      expect(JSON.parse(out).results).toMatchObject([
        { ok: false, url: urls[0] },
        { ok: true, url: urls[1] },
      ]);
      expect(signals).toHaveLength(1);
    } finally {
      await app.stop();
    }
  });

  it('一张都没看成算失败：error 里逐张写原因，识图异常的消息和非异常的拒绝原因都在', async () => {
    const describeImage = vi.fn().mockRejectedValueOnce(new Error('无法解码')).mockRejectedValueOnce('读取失败');
    const { app, preview } = await bootPreview(describeImage);
    try {
      const urls = ['https://example.invalid/a', 'https://example.invalid/b'];
      const out = String(await preview({ urls }, toolContext({ sessionId: 's' })));
      expect(toolFailed(out), out).toBe(true);
      expect(JSON.parse(out)).toEqual({ error: '一张都没看成。第 1 张：无法解码；第 2 张：读取失败' });
    } finally {
      await app.stop();
    }
  });

  it('识图途中回合中止：交给识图的信号随之断开，后面的图不再识别，调用抛中止原因', async () => {
    const { app, preview, signals } = await bootPreview();
    try {
      const ac = new AbortController();
      const urls = ['https://example.invalid/a.png', 'https://example.invalid/b.png'];
      const pending = Promise.resolve(preview({ urls }, toolContext({ sessionId: 's', signal: ac.signal })));
      await expect.poll(() => signals.length).toBe(1);
      ac.abort();
      expect(signals[0]?.aborted).toBe(true);
      await expect(pending).rejects.toBe(ac.signal.reason);
      expect(signals).toHaveLength(1);
    } finally {
      await app.stop();
    }
  });

  it('识图服务正常返回时调用已中止，不再识别下一张', async () => {
    const ac = new AbortController();
    const seen: [string, string | undefined][] = [];
    const { app, preview } = await bootPreview(async (url, hint) => {
      seen.push([url, hint]);
      ac.abort();
      return '图';
    });
    try {
      const urls = ['https://example.invalid/a', 'https://example.invalid/b'];
      await expect(preview({ urls, hint: '内容' }, toolContext({ sessionId: 's', signal: ac.signal }))).rejects.toBe(
        ac.signal.reason,
      );
      expect(seen).toEqual([[urls[0], '内容']]);
    } finally {
      await app.stop();
    }
  });

  it('识图到 25 秒时限：交给识图的信号随之断开，这张的回执写 vision 超时', async () => {
    // 时限信号换成用例手里的，到时由用例断开
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    const { app, preview, signals } = await bootPreview();
    try {
      const url = 'https://example.invalid/a.png';
      const pending = preview({ urls: [url] }, toolContext({ sessionId: 's' }));
      await expect.poll(() => signals.length).toBe(1);
      expect(timeout).toHaveBeenCalledWith(25_000);
      deadline.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
      expect(signals[0]?.aborted).toBe(true);
      expect(JSON.parse(String(await pending))).toEqual({ error: '一张都没看成。第 1 张：vision 超时' });
    } finally {
      await app.stop();
    }
  });
});
