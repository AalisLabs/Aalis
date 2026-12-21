import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { contentTypeOf, LIMITS, sitePathProblem } from '../../packages/api-publish/src/index.js';
import { type LocalFiles, storage } from '../../packages/api-storage/src/index.js';
import publishReview from '../../packages/plugin-publish-review/src/index.js';
import { createUploadPage } from '../../packages/plugin-publish-review/src/upload.js';
import storageLocal from '../../packages/plugin-storage-local/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { fullCredential } from '../fixtures/reach.js';
import { deferred } from '../helpers/deferred.js';
import { refused } from '../helpers/refused.js';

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
    () => [...entries] as never,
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
  await refused(() => act('begin', target), '待发布上传过多，请稍后重试');
});

it('超过空闲期限时，即使计时器还没触发也不再接受上传', async () => {
  const { act, startUpload } = setup();
  const uploadId = await startUpload();
  vi.setSystemTime(Date.now() + 600001);
  await refused(() => act('empty', { uploadId, path: 'style.css' }), '过期');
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

async function installReview(local?: LocalFiles, beforeSave?: () => Promise<void>) {
  const dispose: Array<() => unknown> = [];
  const stop = async () => {
    for (const fn of dispose.splice(0)) await fn();
  };
  onTestFinished(stop);
  let actions!: Record<string, { handler: (arg: object) => Promise<string> }>;
  const tools = new Map<string, (args: object, ctx: object) => Promise<string>>();
  /** 主人记录每次写下的内容，删掉记 undefined */
  const saved: Array<{ people: string[]; version: string } | undefined> = [];
  const createReadStream = vi.fn(async (): Promise<Iterable<Buffer>> => [Buffer.from('a')]);
  const url = 'https://example.invalid/';
  let remote: string | undefined;
  const management = {
    identity: 'site',
    get: vi.fn(async () => (remote ? { version: remote, name: 'work', url } : undefined)),
    unpublish: vi.fn(),
    publish: vi.fn(async () => {
      remote = 'created';
      queueMicrotask(() => {
        remote = 'other';
      });
      return { url, version: 'created' };
    }),
  };
  const entries = [{ id: 'demo', use: { management, urlOf: async () => url } }];
  const list = vi.fn(async (path: string) => [
    { path: `${path}/index.html`, name: 'index.html', size: 1, isDirectory: false },
  ]);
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
        register(t: {
          definition: { function: { name: string } };
          handler: (args: object, ctx: object) => Promise<string>;
        }) {
          tools.set(t.definition.function.name, t.handler);
        },
      },
    },
    site: { list: () => [...entries] },
    services: { use: { preferred: () => undefined } },
    lifecycle: { use: { id: publishReview.name, onDispose: (fn: () => unknown) => dispose.push(fn) } },
    contributions: { use: { contribute() {} } },
    logger: { use: { warn: () => {} } },
    reach: { use: { forCall: async () => ({ at: (path: string) => path, require: async () => ({ allowed: true }) }) } },
    storage: {
      use: {
        local: () =>
          local ?? {
            stat: async (path: string) => ({ path }),
            list,
            createReadStream,
          },
        own: {
          readFile: async () => JSON.stringify(saved.at(-1) ?? {}),
          delete: async () => {
            saved.push(undefined);
          },
          writeFile: async (_path: string, text: string) => {
            await beforeSave?.();
            saved.push(JSON.parse(text));
          },
        },
      },
    },
  } as never);
  const ctx = { caller: { platform: 'webui', userId: 'console' } };
  const begin = () => actions.begin.handler({ input: { name: 'work', destination: 'demo', identity: 'site' }, ctx });
  const call = (tool: string, args: object, people: object[] = [], signal?: AbortSignal) =>
    tools.get(tool)!(args, { people, signal, approveFor: async () => ({ ok: true }) });
  return { stop, actions, ctx, begin, call, saved, management, entries, list, createReadStream };
}

it('存储跳过断链，能解析的符号链接阻止整个文件夹发布', async () => {
  const root = await mkdtemp(join(tmpdir(), 'works-links-'));
  const { app } = hostedApp();
  onTestFinished(async () => {
    await app.stop();
    await rm(root, { recursive: true, force: true });
  });
  provideHostPaths(app, join(root, 'data'));
  await app.plugins.register(storageLocal);
  const { call, management } = await installReview(app.bind({ storage }).storage.use.local(fullCredential()));
  const path = join(root, 'site');
  await mkdir(path);
  await writeFile(join(path, 'index.html'), '首页');
  await symlink('missing.css', join(path, 'missing-link.css'));
  const link = join(path, 'link.html');
  await symlink('index.html', link);
  const send = () => call('site_publish', { name: 'work', path });
  await expect(send()).rejects.toThrow('link.html：是符号链接');
  expect(management.publish).not.toHaveBeenCalled();
  await rm(link);
  expect(JSON.parse(await send())).toMatchObject({ files: 1 });
  expect(management.publish).toHaveBeenCalledWith(
    'work',
    [{ path: 'index.html', bytes: Buffer.from('首页') }],
    null,
    undefined,
  );
});

it.each([
  { sizes: [LIMITS.bytes - 1, 1], count: 2, publish: true },
  { sizes: [LIMITS.bytes - 1, 2, 1], count: 2, publish: false },
  { sizes: [LIMITS.bytes + 1, 1], count: 1, publish: false },
])('目录里每项标为 1 字节，实读 $sizes 时只读 $count 项', async ({ sizes, count, publish }) => {
  const { call, list, createReadStream, management } = await installReview();
  const names = ['index.html', 'style.css', 'last.js'].slice(0, sizes.length);
  list.mockResolvedValueOnce(names.map(name => ({ name, path: `/demo/${name}`, size: 1, isDirectory: false })));
  for (const size of sizes) createReadStream.mockResolvedValueOnce([Buffer.alloc(size)]);
  const sent = call('site_publish', { name: 'work', path: '/demo' });
  if (publish) expect(JSON.parse(await sent)).toMatchObject({ files: 2 });
  else {
    await expect(sent).rejects.toThrow('文件实际合计超过');
    expect(management.publish).not.toHaveBeenCalled();
  }
  expect(createReadStream).toHaveBeenCalledTimes(count);
});

it.each([0, LIMITS.bytes - 1])('从已读取 %i 字节起，文件增长时最多再读剩余额度加一块', async used => {
  const { call, list, management, createReadStream } = await installReview();
  let bytesRead = 0;
  const sizes = used ? [used, LIMITS.bytes * 2] : [LIMITS.bytes * 2];
  list.mockResolvedValueOnce(
    sizes.map((_, i) => ({ name: i ? 'style.css' : 'index.html', path: `/demo/${i}`, size: 1, isDirectory: false })),
  );
  function* chunks(size: number) {
    for (let i = 0; i < size; i += 65536) {
      const length = Math.min(65536, size - i);
      bytesRead += length;
      yield Buffer.alloc(length);
    }
  }
  for (const size of sizes) createReadStream.mockResolvedValueOnce(chunks(size));
  await expect(call('site_publish', { name: 'work', path: '/demo' })).rejects.toThrow('文件实际合计超过');
  expect(management.publish).not.toHaveBeenCalled();
  expect(bytesRead).toBeGreaterThan(LIMITS.bytes);
  expect(bytesRead).toBeLessThanOrEqual(LIMITS.bytes + 65536);
});

it.each([false, true])('作品新建的回执晚到，随后更新仍保留新建者并记下更新版本，前面有失败请求 %s', async queued => {
  const { call, saved, management } = await installReview();
  const visible = deferred();
  const release = deferred();
  const args = { name: 'work', path: '/demo' };
  const url = 'https://example.invalid/';
  let version = 0;
  management.get.mockImplementation(async () =>
    version ? { name: 'work', url, version: String(version) } : undefined,
  );
  management.publish.mockImplementation(async () => {
    const written = String(++version);
    if (version === 1) {
      visible.resolve();
      await release.promise;
    }
    return { url, version: written };
  });
  // 同名请求排队时，先结束的一次不能撤掉后一次的等待记录。
  const failed = deferred<{ url: string; version: string }>();
  if (queued) management.publish.mockImplementationOnce(() => failed.promise);
  const previous = queued ? expect(call('site_publish', args)).rejects.toThrow('未发布') : undefined;
  const first = call('site_publish', args, [{ platform: 'test', userId: 'author' }]);
  if (queued) {
    await new Promise(resolve => setImmediate(resolve));
    failed.reject(new Error('未发布'));
    await previous;
  }
  await Promise.race([visible.promise, first]);
  const next = call('site_update', { ...args, expectedVersion: '1' }, [{ platform: 'test', userId: 'editor' }]);
  await new Promise(resolve => setImmediate(resolve));
  release.resolve();
  await Promise.all([first, next]);
  expect(version).toBe(2);
  expect(saved.at(-1)).toEqual({ version: '2', people: ['test:author'] });
});

it('同一作品的并发新建依次提交，前一轮失败不阻断下一轮，已中止的请求不发出', async () => {
  const { call, management, saved } = await installReview();
  const args = { name: 'work', path: '/demo' };
  const gate = deferred<{ url: string; version: string }>();
  management.publish.mockImplementationOnce(() => gate.promise);
  const abort = new AbortController();
  const first = call('site_publish', args);
  const second = call('site_publish', args, [], abort.signal);
  const third = call('site_publish', args, [{ platform: 'test', userId: 'owner' }]);
  const results = Promise.allSettled([first, second, third]);
  await new Promise(resolve => setImmediate(resolve));
  expect(management.publish).toHaveBeenCalledOnce();
  abort.abort(new Error('已中止'));
  gate.reject(new Error('未发布'));
  expect(await results).toMatchObject([
    { status: 'rejected', reason: new Error('未发布') },
    { status: 'rejected', reason: new Error('已中止') },
    { status: 'fulfilled' },
  ]);
  expect(management.publish).toHaveBeenCalledTimes(2);
  expect(saved).toEqual([{ people: ['test:owner'], version: 'created' }]);
});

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
  const { call, saved } = await installReview();
  const result = await call('site_publish', { name: 'work', path: '/demo' }, [{ platform: 'test', userId: 'a' }]);
  expect(JSON.parse(result).files).toBe(1);
  expect(saved).toEqual([{ people: ['test:a'], version: 'created' }]);
});

it.each([
  [0, 0],
  [599000, 2000],
])('上传后 %i 毫秒确认发布，等待版本 %i 毫秒期间不能取消，最终只交付一次', async (idle, wait) => {
  const { startUpload, publishPending, publish, act } = setup();
  const uploadId = await startUpload();
  vi.advanceTimersByTime(idle);
  const { read, done } = publishPending(uploadId);
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(wait);
  await refused(() => act('cancelUpload', { uploadId }), '正在完成');
  read.resolve(undefined);
  await done;
  expect(publish).toHaveBeenCalledOnce();
});

const operations = [
  ['site_publish', { path: '/demo' }],
  ['site_update', { path: '/demo', expectedVersion: '1' }],
  ['site_unpublish', {}],
] as const;

it('查版本期间同一作品开始发布，更新读取主人时仍等发布回执', async () => {
  const { call, saved, management } = await installReview();
  const work = { name: 'work', url: 'https://example.invalid/', version: '1' };
  const lookup = deferred<typeof work>();
  const publish = deferred<typeof work>();
  management.get.mockImplementationOnce(() => lookup.promise);
  management.publish.mockImplementationOnce(() => publish.promise);
  const args = { name: work.name, path: '/demo' };
  const update = call('site_update', { ...args, expectedVersion: '1' });
  await new Promise(resolve => setImmediate(resolve));
  expect(management.get).toHaveBeenCalledOnce();
  const first = call('site_publish', args, [{ platform: 'test', userId: 'author' }]);
  await new Promise(resolve => setImmediate(resolve));
  expect(management.publish).toHaveBeenCalledOnce();
  management.get.mockResolvedValue(work);
  lookup.resolve(work);
  await new Promise(resolve => setImmediate(resolve));
  publish.resolve(work);
  await Promise.all([first, update]);
  expect(saved.at(-1)).toEqual({ people: ['test:author'], version: 'created' });
});

it.each(operations.slice(1))('%s 等同名作品可见且主人写入后才查版本', async (tool, args) => {
  const publish = deferred();
  const save = deferred();
  const { call, management, saved } = await installReview(undefined, () => save.promise);
  const work = { name: 'work', version: '1', url: 'https://example.invalid/' };
  management.publish.mockImplementationOnce(async () => {
    await publish.promise;
    management.get.mockResolvedValue(work);
    return work;
  });
  const first = call('site_publish', { name: work.name, path: '/demo' }, [{ platform: 'test', userId: 'author' }]);
  await new Promise(resolve => setImmediate(resolve));
  expect(management.publish).toHaveBeenCalledOnce();
  management.get.mockClear();
  const next = call(tool, { name: work.name, ...args }).catch(error => error);
  await new Promise(resolve => setImmediate(resolve));
  publish.resolve();
  await new Promise(resolve => setImmediate(resolve));
  expect.soft(management.get).not.toHaveBeenCalled();
  save.resolve();
  await first;
  expect(await next).toEqual(expect.any(String));
  if (tool === 'site_unpublish') expect(management.unpublish).toHaveBeenCalledWith(work.name, work.version, undefined);
  else expect(saved.at(-1)).toEqual({ version: 'created', people: ['test:author'] });
});

it('下线的回执没到时同名新建排在后面，下线的收尾不删新作品的主人记录', async () => {
  const { call, saved, management } = await installReview();
  const ack = deferred();
  management.get.mockResolvedValue({ name: 'work', version: '1', url: 'https://example.invalid/' });
  management.unpublish.mockImplementationOnce(async () => {
    management.get.mockResolvedValue(undefined);
    await ack.promise;
  });
  const removing = call('site_unpublish', { name: 'work' });
  await new Promise(resolve => setImmediate(resolve));
  expect(management.unpublish).toHaveBeenCalledOnce();
  const creating = call('site_publish', { name: 'work', path: '/demo' }, [{ platform: 'test', userId: 'author' }]);
  await new Promise(resolve => setImmediate(resolve));
  ack.resolve();
  await Promise.all([removing, creating]);
  expect(saved.at(-1)).toEqual({ people: ['test:author'], version: 'created' });
});

it.each(operations.slice(1))('%s 等待同一作品发布时目的地撤下，不再查询原站', async (tool, args) => {
  const { call, management, entries } = await installReview();
  const gate = deferred<{ url: string; version: string }>();
  management.publish.mockImplementationOnce(() => gate.promise);
  const first = call('site_publish', { name: 'work', path: '/demo' });
  await new Promise(resolve => setImmediate(resolve));
  expect(management.publish).toHaveBeenCalledOnce();
  management.get.mockClear();
  const next = expect(call(tool, { name: 'work', ...args })).rejects.toThrow('目的地');
  await new Promise(resolve => setImmediate(resolve));
  entries.pop();
  gate.resolve({ url: 'https://example.invalid/', version: '1' });
  await Promise.all([first, next]);
  expect(management.get).not.toHaveBeenCalled();
});

it.each(operations)('%s 在查询作品前拒绝格式错误的作品名', async (tool, args) => {
  const { call, management } = await installReview();
  await expect(call(tool, { name: 'bad/name', ...args })).rejects.toThrow('作品名');
  expect(management.get).not.toHaveBeenCalled();
  expect(management.unpublish).not.toHaveBeenCalled();
});

it.each(operations)('%s 查版本期间更换目的地时不交付', async (tool, args) => {
  const { call, management, entries } = await installReview();
  const work = tool === 'site_publish' ? undefined : { name: 'work', version: '1', url: 'https://example.invalid/' };
  if (tool !== 'site_unpublish') management.get.mockResolvedValueOnce(work);
  management.get.mockImplementationOnce(async () => {
    entries[0] = { ...entries[0], use: { ...entries[0].use, management: { ...management, identity: 'another' } } };
    return work;
  });
  await expect(call(tool, { name: 'work', ...args })).rejects.toThrow('目的地');
  expect(management.publish).not.toHaveBeenCalled();
  expect(management.unpublish).not.toHaveBeenCalled();
});

it.each([0, 1])('目录合计达到 25 MB 后再多 %i 字节，只有超限才停止枚举', async extra => {
  const { call, list, management } = await installReview();
  list.mockResolvedValueOnce(
    ['a', 'b', 'c'].map(name => ({ name, path: `/demo/${name}`, isDirectory: true, size: 0 })),
  );
  for (const [name, size] of [
    ['a', 1024 * 1024],
    ['b', 24 * 1024 * 1024 + extra],
  ] as const)
    list.mockResolvedValueOnce([{ name: 'x.js', path: `/demo/${name}/x.js`, size, isDirectory: false }]);
  list.mockResolvedValueOnce([]);
  await expect(call('site_publish', { name: 'work', path: '/demo' })).rejects.toThrow(extra ? '25.0 MB' : 'index.html');
  expect(list).toHaveBeenCalledTimes(extra ? 3 : 4);
  expect(management.publish).not.toHaveBeenCalled();
});

it('目的地撤下后再次列举，不再返回该站', async () => {
  const { call, entries } = await installReview();
  expect(JSON.parse(await call('site_destinations', {}))).toMatchObject([{ id: 'demo', identity: 'site' }]);
  entries.pop();
  expect(JSON.parse(await call('site_destinations', {}))).toEqual([]);
});

it('确认发布前目的地被替换，不向新站查询作品', async () => {
  const { act, startUpload, target, site, entries } = setup();
  const uploadId = await startUpload();
  const get = vi.fn(async () => undefined);
  entries[0].use = { ...site, management: { ...site.management, identity: 'other', get } };
  await refused(() => act('publish', { uploadId, ...target }), '目的地已改变');
  expect(get).not.toHaveBeenCalled();
});

it('等待版本查询时目的地被替换不能继续发布', async () => {
  const { act, startUpload, target, site, publish } = setup();
  const uploadId = await startUpload();
  const done = act('publish', { uploadId, ...target });
  site.management.identity = 'other';
  await refused(() => done, '目的地已改变');
  expect(publish).not.toHaveBeenCalled();
});

it('同一目的地有多个提供者时无法读取版本或创建批次', async () => {
  const { act, target, entries, current } = setup();
  entries.push({ ...entries[0] });
  await refused(() => current({ input: target }), '目的地不可用');
  await refused(() => act('begin', target), '目的地已改变');
});

it('更新沿用匹配版本的主人，无主的作品不把更新人记为主人', async () => {
  const { call, management, saved } = await installReview();
  const args = { name: 'work', path: '/demo' };
  const people = [{ platform: 'test', userId: 'editor' }];
  management.get.mockResolvedValue({ ...args, version: 'v1', url: 'https://example.invalid/' });
  await call('site_update', { ...args, expectedVersion: 'v1' }, people);
  expect(saved).toEqual([]);
  saved.push({ people: ['test:author'], version: 'v1' });
  await call('site_update', { ...args, expectedVersion: 'v1' }, people);
  expect(saved.at(-1)).toEqual({ people: ['test:author'], version: 'created' });
});

it('读取期间目的地身份变化，不向原站查询最终版本', async () => {
  const { call, createReadStream, management } = await installReview();
  createReadStream.mockImplementation(async () => {
    management.identity = 'another';
    return [Buffer.from('x')];
  });
  await expect(call('site_publish', { name: 'work', path: '/demo' })).rejects.toThrow('目的地');
  expect(management.get).toHaveBeenCalledOnce();
  expect(management.publish).not.toHaveBeenCalled();
});
