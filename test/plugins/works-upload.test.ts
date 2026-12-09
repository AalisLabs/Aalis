import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { PublishedWork, WorksSite } from '../../packages/api-publish/src/index.js';
import type { BoundWebui } from '../../packages/api-webui/src/index.js';
import type { ProviderEntry } from '../../packages/core/src/index.js';
import { t } from '../../packages/plugin-publish-review/src/texts.js';
import { createUploadPage } from '../../packages/plugin-publish-review/src/upload.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';

type Input = Record<string, string | number>;
type Context = { caller: { platform: string; userId: string } };
type Action = { handler: (args: { input: Input; ctx: Context }) => Promise<string | undefined> | string | undefined };
interface TestPage {
  frame: { module: string };
  sources: Record<string, unknown>;
  actions: Record<string, Action>;
}

function fixture() {
  let page: TestPage | undefined;
  let current: PublishedWork | undefined;
  const publish = vi.fn(async () => 'https://example.test/demo');
  const management = {
    identity: 'account/site',
    get: async () => current,
    list: async () => [],
    publish,
    unpublish: async () => ({ entry: 'removed' as const, remainingUrls: [] }),
  };
  const entry = {
    id: 'pages:one',
    label: 'Pages',
    priority: 0,
    selected: true,
    use: { management, urlOf: async () => '', deploy: async () => '' },
  } satisfies ProviderEntry<WorksSite>;
  const webui = {
    definePage: (value: unknown) => {
      page = value as TestPage;
      return { invalidate: vi.fn() };
    },
  } as unknown as BoundWebui;
  createUploadPage(webui, () => [entry]);
  if (!page) throw new Error('上传页没有登记');
  const actions = page.actions;
  const ctx = { caller: { platform: 'webui', userId: 'console' } };
  const call = (name: string, input: Input, caller = ctx) => actions[name].handler({ input, ctx: caller });
  return {
    page,
    call,
    publish,
    setCurrent: (work: PublishedWork | undefined) => {
      current = work;
    },
  };
}

describe('浏览器上传页', () => {
  it('前端页用到的动作与数据源正好是这一页登记的，用到的字都在插件的字典里', () => {
    const { page } = fixture();
    const read = (name: string) =>
      readFileSync(new URL(`../../packages/plugin-publish-review/webui/${name}`, import.meta.url), 'utf8');
    const script = read('main.js');
    const used = (pattern: RegExp, text: string) => [...new Set([...text.matchAll(pattern)].map(m => m[1]))].sort();
    expect(used(/frame\.action\('([^']+)'/g, script)).toEqual(Object.keys(page.actions).sort());
    expect(used(/frame\.data\('([^']+)'/g, script)).toEqual(Object.keys(page.sources).sort());
    const keys = [...used(/frame\.t\('([^']+)'/g, script), ...used(/data-t="([^"]+)"/g, read('index.html'))];
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.filter(key => !(key in t.source))).toEqual([]);
  });

  it('几批上传各自独立：上传 ID 互不相同，取消一批不动另一批', async () => {
    const { call, publish } = fixture();
    const base = { name: 'demo', destination: 'pages:one', identity: 'account/site', version: '' };
    const first = (await call('begin', base)) as string;
    const second = (await call('begin', base)) as string;
    expect(second).not.toBe(first);
    await call('append', {
      uploadId: second,
      path: 'index.html',
      offset: 0,
      data: Buffer.from('ok').toString('base64'),
    });
    await call('cancelUpload', { uploadId: first });
    const third = (await call('begin', base)) as string;
    expect([first, second]).not.toContain(third);
    await call('publish', { uploadId: second, ...base });
    expect(publish).toHaveBeenCalledWith('demo', [{ path: 'index.html', bytes: Buffer.from('ok') }], null);
  });

  it('分批传送后才发布确认过的目的地、版本和文件', async () => {
    const { page, call, publish } = fixture();
    expect(page.frame.module).toContain('upload');
    const base = { name: 'demo', destination: 'pages:one', identity: 'account/site', version: '' };
    const uploadId = (await call('begin', base)) as string;
    await call('append', {
      uploadId,
      path: 'index.html',
      offset: 0,
      data: Buffer.from('<h1>Hi</h1>').toString('base64'),
    });
    await expect(call('publish', { uploadId, ...base, destination: 'wrong' })).rejects.toThrow(/不一致/);
    expect(toSource(await call('publish', { uploadId, ...base }))).toContain('https://example.test/demo');
    expect(publish).toHaveBeenCalledWith('demo', [{ path: 'index.html', bytes: Buffer.from('<h1>Hi</h1>') }], null);
    await expect(call('publish', { uploadId, ...base })).rejects.toThrow(/过期/);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('拒绝跨身份、非连续分片和缺少首页', async () => {
    const { call } = fixture();
    const base = { name: 'demo', destination: 'pages:one', identity: 'account/site', version: '' };
    const uploadId = (await call('begin', base)) as string;
    const data = Buffer.from('body{}').toString('base64');
    expect(() =>
      call(
        'append',
        { uploadId, path: 'style.css', offset: 0, data },
        { caller: { platform: 'webui', userId: 'other' } },
      ),
    ).toThrow(/不属于/);
    expect(() => call('append', { uploadId, path: 'style.css', offset: 1, data })).toThrow(/不连续/);
    await call('append', { uploadId, path: 'style.css', offset: 0, data });
    await expect(call('publish', { uploadId, ...base })).rejects.toThrow(/index.html/);
  });

  it('慢速发布期间拒绝重复提交与修改，同批次只能完成一次', async () => {
    const { call, publish } = fixture();
    let finish: (url: string) => void = () => {};
    publish.mockImplementation(
      () =>
        new Promise<string>(resolve => {
          finish = resolve;
        }),
    );
    const base = { name: 'demo', destination: 'pages:one', identity: 'account/site', version: '' };
    const uploadId = (await call('begin', base)) as string;
    await call('append', { uploadId, path: 'index.html', offset: 0, data: Buffer.from('ok').toString('base64') });
    const first = call('publish', { uploadId, ...base });
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    expect(() =>
      call('append', { uploadId, path: 'style.css', offset: 0, data: Buffer.from('x').toString('base64') }),
    ).toThrow(/完成/);
    await expect(call('publish', { uploadId, ...base })).rejects.toThrow(/完成/);
    finish('https://example.test/demo');
    expect(toSource(await first)).toContain('https://example.test/demo');
    await expect(call('publish', { uploadId, ...base })).rejects.toThrow(/过期/);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('超时主动回收暂存，空静态文件可随首页发布', async () => {
    vi.useFakeTimers();
    try {
      const { call, publish } = fixture();
      const base = { name: 'demo', destination: 'pages:one', identity: 'account/site', version: '' };
      const expired = (await call('begin', base)) as string;
      await vi.advanceTimersByTimeAsync(10 * 60_000 + 1);
      expect(() => call('empty', { uploadId: expired, path: 'style.css' })).toThrow(/过期/);
      const uploadId = (await call('begin', base)) as string;
      await call('empty', { uploadId, path: 'style.css' });
      await call('append', { uploadId, path: 'index.html', offset: 0, data: Buffer.from('ok').toString('base64') });
      await call('publish', { uploadId, ...base });
      expect(publish).toHaveBeenCalledWith(
        'demo',
        expect.arrayContaining([{ path: 'style.css', bytes: Buffer.alloc(0) }]),
        null,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('待清理作品不能开始或完成发布', async () => {
    const { call, setCurrent } = fixture();
    const work = { name: 'demo', url: 'https://example.test/demo', version: 'v1', state: 'cleanup-pending' as const };
    const base = { name: 'demo', destination: 'pages:one', identity: 'account/site', version: '' };
    setCurrent(work);
    await expect(call('begin', base)).rejects.toThrow(/待清理/);
    setCurrent(undefined);
    const uploadId = (await call('begin', base)) as string;
    await call('append', { uploadId, path: 'index.html', offset: 0, data: Buffer.from('ok').toString('base64') });
    setCurrent(work);
    await expect(call('publish', { uploadId, ...base })).rejects.toThrow(/待清理/);
  });
});
