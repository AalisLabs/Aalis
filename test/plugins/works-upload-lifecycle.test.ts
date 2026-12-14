import { expect, it, onTestFinished, vi } from 'vitest';
import { contentTypeOf, sitePathProblem } from '../../packages/api-publish/src/index.js';
import publishReview from '../../packages/plugin-publish-review/src/index.js';
import { createUploadPage } from '../../packages/plugin-publish-review/src/upload.js';
import { deferred } from '../helpers/deferred.js';

function useUploadTimers() {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

function setup() {
  useUploadTimers();
  type Action = { handler(call: unknown): string | undefined | Promise<unknown> };
  let actions!: Record<string, Action>;
  let current!: (call: object) => Promise<unknown>;
  const publish = vi.fn(async () => ({ url: 'https://example.invalid/', version: 'v1' }));
  const site = {
    management: { identity: 'site', get: async () => undefined, publish },
    pathProblem: (_path: string): string | undefined => undefined,
  };
  const entries = [{ id: 'demo', use: site }];
  createUploadPage(
    {
      definePage(page: { actions: typeof actions; sources: { current: { data: typeof current } } }) {
        current = page.sources.current.data;
        actions = page.actions;
      },
    } as never,
    () => entries as never,
    () => [],
  );
  const target = { name: 'work', destination: 'demo', identity: 'site' };
  const act = async (key: string, input: object) =>
    actions[key].handler({ input, ctx: { caller: { platform: 'webui', userId: 'console' } } });
  const startUpload = async () => {
    const uploadId = await act('begin', target);
    await act('empty', { uploadId, path: 'index.html' });
    return uploadId;
  };
  const publishPending = (uploadId: unknown) => {
    const read = deferred<undefined>();
    site.management.get = () => read.promise;
    return { read, done: act('publish', { uploadId, ...target }) };
  };
  return { act, startUpload, publishPending, target, site, publish, current, entries };
}

it('九个同时开始的上传至多成功八个', async () => {
  const { act, target } = setup();
  const results = await Promise.allSettled(Array.from({ length: 9 }, () => act('begin', target)));
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(8);
});

it('未列出的扩展名 constructor 没有 MIME 类型也不能发布', () => {
  expect([typeof contentTypeOf('note.constructor'), !!sitePathProblem('note.constructor')]).toEqual([
    'undefined',
    true,
  ]);
});

it('上传完成前站点更改了路径限制时只交付最终仍合规的文件', async () => {
  const { act, startUpload, target, site, publish } = setup();
  const uploadId = await startUpload();
  await act('empty', { uploadId, path: 'asset.js' });
  site.pathProblem = path => (path === 'asset.js' ? '不收这个路径' : undefined);
  await expect(act('publish', { uploadId, ...target })).rejects.toThrow('不收这个路径');
  expect(publish).not.toHaveBeenCalled();
});

it('取消正在查询版本的上传不能回报已取消后继续发布', async () => {
  const { act, startUpload, publishPending, publish } = setup();
  const uploadId = await startUpload();
  const { read, done } = publishPending(uploadId);
  await expect(act('cancelUpload', { uploadId })).rejects.toThrow('正在完成');
  read.resolve(undefined);
  await done;
  expect(publish).toHaveBeenCalledOnce();
});

async function installReview() {
  const dispose: Array<() => unknown> = [];
  const stop = async () => {
    for (const fn of dispose.splice(0)) await fn();
  };
  onTestFinished(stop);
  let actions!: Record<string, { handler: (arg: object) => Promise<string> }>;
  let create!: (args: object, ctx: object) => Promise<string>;
  const saved: string[] = [];
  const url = 'https://example.invalid/';
  let remote: string | undefined;
  const management = {
    identity: 'site',
    get: async () => (remote ? { version: remote, name: 'work', url } : undefined),
    async publish() {
      remote = 'created';
      queueMicrotask(() => {
        remote = 'other';
      });
      return { url, version: 'created' };
    },
  };
  await publishReview.apply({
    webui: {
      use: {
        definePage(page: { key: string; actions: typeof actions }) {
          if (page.key === 'works-upload') actions = page.actions;
          return { invalidate() {} };
        },
      },
    },
    tools: {
      use: {
        registerGroup() {},
        register(t: { definition: { function: { name: string } }; handler: typeof create }) {
          if (t.definition.function.name === 'site_publish') create = t.handler;
        },
      },
    },
    site: { list: () => [{ id: 'demo', use: { management, urlOf: async () => url } }] },
    services: { use: { preferred: () => undefined } },
    lifecycle: { use: { id: publishReview.name, onDispose: (fn: () => unknown) => dispose.push(fn) } },
    contributions: { present: false },
    logger: { use: { warn: () => {} } },
    reach: { use: { forCall: async () => ({ at: (path: string) => path, require: async () => ({ allowed: true }) }) } },
    storage: {
      use: {
        local: () => ({
          stat: async (path: string) => ({ path }),
          list: async () => [{ path: '/demo/index.html', name: 'index.html', size: 1, isDirectory: false }],
          readFile: async () => Buffer.from('a'),
        }),
        own: {
          writeFile: async (_path: string, text: string) => {
            saved.push(JSON.parse(text).version);
          },
        },
      },
    },
  } as never);
  const ctx = { caller: { platform: 'webui', userId: 'console' } };
  const begin = () => actions.begin.handler({ input: { name: 'work', destination: 'demo', identity: 'site' }, ctx });
  return { stop, actions, ctx, begin, create, saved };
}

it('停用插件时撤下正在暂存文件的批次计时器', async () => {
  useUploadTimers();
  const before = vi.getTimerCount();
  const { actions, ctx, begin, stop } = await installReview();
  const uploadId = await begin();
  await actions.append.handler({ input: { uploadId, path: 'index.html', offset: 0, data: 'YQ==' }, ctx });
  await stop();
  expect(vi.getTimerCount()).toBe(before);
});

it('停用后等待版本查询的请求不能再建上传批次', async () => {
  useUploadTimers();
  const { begin, stop } = await installReview();
  const start = begin();
  await stop();
  await expect(start).rejects.toThrow();
  expect(vi.getTimerCount()).toBe(0);
});

it('创建完成后其他写入者换了版本时不能把它记在原创建者名下', async () => {
  const { create, saved } = await installReview();
  const result = await create(
    { name: 'work', path: '/demo' },
    { people: [{ platform: 'test', userId: 'a' }], approveFor: async () => ({ ok: true }) },
  );
  expect(JSON.parse(result).files).toBe(1);
  expect(saved).toEqual(['created']);
});

it('查询版本期间批次过期不交付文件', async () => {
  const { startUpload, publishPending, publish } = setup();
  const { read, done } = publishPending(await startUpload());
  vi.advanceTimersByTime(600001);
  read.resolve(undefined);
  await expect(done).rejects.toThrow('过期');
  expect(publish).not.toHaveBeenCalled();
});

it('等待版本查询时目的地被替换不能继续发布', async () => {
  const { act, startUpload, target, site, publish } = setup();
  const uploadId = await startUpload();
  const done = act('publish', { uploadId, ...target });
  site.management.identity = 'other';
  await expect(done).rejects.toThrow('目的地已改变');
  expect(publish).not.toHaveBeenCalled();
});

it('同一目的地有多个提供者时无法读取版本或创建批次', async () => {
  const { act, target, entries, current } = setup();
  entries.push({ ...entries[0] });
  await expect(current({ input: target })).rejects.toThrow('目的地不可用');
  await expect(act('begin', target)).rejects.toThrow('目的地已改变');
});
