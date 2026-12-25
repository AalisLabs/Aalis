import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { contentTypeOf, LIMITS, sitePathProblem } from '../../packages/api-publish/src/index.js';
import { type LocalFiles, storage } from '../../packages/api-storage/src/index.js';
import publishReview from '../../packages/plugin-publish-review/src/index.js';
import storageLocal from '../../packages/plugin-storage-local/src/index.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { type MemoryFiles, memoryStorage } from '../fixtures/memory-files.js';
import { ownView } from '../fixtures/own-storage.js';
import { fullCredential } from '../fixtures/reach.js';
import { webStream } from '../fixtures/web-stream.js';
import { deferred } from '../helpers/deferred.js';
import { refused } from '../helpers/refused.js';

function useUploadTimers() {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

it('未列出的扩展名 constructor 没有 MIME 类型也不能发布', () => {
  expect([typeof contentTypeOf('note.constructor'), !!sitePathProblem('note.constructor')]).toEqual([
    'undefined',
    true,
  ]);
});

type Person = { platform: string; userId: string };
type Page = {
  content: Array<{ id: string; data(arg: object): Promise<Array<Record<string, unknown>>> }>;
  actions: Record<string, { handler: (arg: object) => Promise<string> }>;
  sources: { current: { data(arg: object): Promise<unknown> } };
};

/** 直接起插件的 apply：能力全是替身，私有目录在内存里。beforeStore 在每次写私有目录之前调，等它落定才写 */
async function installReview(local?: LocalFiles, beforeStore: (path: string) => unknown = () => {}) {
  const dispose: Array<() => unknown> = [];
  const stop = async () => {
    for (const fn of dispose.splice(0).reverse()) await fn();
  };
  onTestFinished(stop);
  const pages = new Map<string, Page>();
  const tools = new Map<string, (args: object, ctx: object) => Promise<string>>();
  /** 主人记录每次写下的内容，删掉记 undefined */
  const saved: Array<{ people: string[]; version: string } | undefined> = [];
  /** 稿子占的文件 */
  const stored: MemoryFiles = new Map();
  const own = ownView(memoryStorage(stored), 'publish-review');
  const createReadStream = vi.fn(async () => webStream([Buffer.from('a')]));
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
  const entries = [
    {
      id: 'demo',
      use: { management, urlOf: async () => url, pathProblem: (_path: string): string | undefined => undefined },
    },
  ];
  const list = vi.fn(async (path: string) => [
    { path: `${path}/index.html`, name: 'index.html', size: 1, isDirectory: false },
  ]);
  await publishReview.apply({
    webui: {
      use: {
        definePage(page: Page & { key: string }) {
          pages.set(page.key, page);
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
    lifecycle: {
      use: {
        id: publishReview.name,
        signal: new AbortController().signal,
        onDispose: (fn: () => unknown) => dispose.push(fn),
      },
    },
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
          ...own,
          readFile: async (path: string, encoding?: 'utf-8' | 'utf8') =>
            path.startsWith('uploaders/') ? JSON.stringify(saved.at(-1) ?? {}) : own.readFile(path, encoding),
          delete: async (path: string) => {
            if (path.startsWith('uploaders/')) saved.push(undefined);
            else await own.delete(path);
          },
          writeFile: async (path: string, data: string | Buffer) => {
            await beforeStore(path);
            if (path.startsWith('uploaders/')) saved.push(JSON.parse(String(data)));
            else await own.writeFile(path, data);
          },
        },
      },
    },
  } as never);
  const call = (tool: string, args: object, people: Person[] = [], signal?: AbortSignal) =>
    tools.get(tool)!(args, { people, signal, approveFor: async () => ({ ok: true }) });
  /** 备一份稿子，交回编号 */
  const prepare = async (people: Person[] = [], path = '/demo'): Promise<string> =>
    JSON.parse(await call('site_prepare', { name: 'work', path }, people)).draft;
  const publish = (draft: string, signal?: AbortSignal) => call('site_publish', { name: 'work', draft }, [], signal);
  const upload = pages.get('works-upload') as Page;
  const act = async (key: string, input: object, caller: Person = { platform: 'webui', userId: 'console' }) =>
    upload.actions[key].handler({ input, ctx: { caller } });
  const target = { name: 'work', destination: 'demo', files: { 'index.html': '1' } };
  const begin = () => act('begin', target);
  /** 开始一批，传完它的文件 */
  const startUpload = async () => {
    const uploadId = await begin();
    await act('append', { uploadId, path: 'index.html', offset: 0, data: 'YQ==' });
    return uploadId;
  };
  return {
    stop,
    act,
    begin,
    startUpload,
    current: upload.sources.current.data,
    /** 作品管理页「待发布」的行 */
    drafts: () => (pages.get('works') as Page).content.find(item => item.id === 'drafts')?.data({}),
    /** 在作品管理页点「丢掉」 */
    discard: (rowKey: string) => (pages.get('works') as Page).actions.discardDraft.handler({ rowKey }),
    call,
    prepare,
    publish,
    saved,
    stored,
    management,
    entries,
    list,
    createReadStream,
  };
}

const settle = () => new Promise(resolve => setImmediate(resolve));
const author = { platform: 'test', userId: 'author' };
const editor = { platform: 'test', userId: 'editor' };

it('九个同时开始的上传至多成功八个，没成的不留东西', async () => {
  useUploadTimers();
  const { begin, stored } = await installReview();
  const results = await Promise.allSettled(Array.from({ length: 9 }, begin));
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(8);
  await refused(begin, '正在传的太多，请稍后重试');
  expect(stored.size).toBe(0);
});

it('超过空闲期限时，即使计时器还没触发也不再接受上传，传到一半的丢掉', async () => {
  useUploadTimers();
  const { act, startUpload, stored } = await installReview();
  const uploadId = await startUpload();
  expect(stored.size).toBe(1);
  vi.setSystemTime(Date.now() + 600001);
  await refused(() => act('finish', { uploadId }), '过期');
  await vi.advanceTimersByTimeAsync(0);
  expect(stored.size).toBe(0);
});

it('每收下一片就重新计十分钟，恰好十分钟还收；此后没有动静，到时丢掉并撤下计时器', async () => {
  useUploadTimers();
  const { act, begin, stored } = await installReview();
  const uploadId = await act('begin', { name: 'work', destination: 'demo', files: { 'index.html': '3' } });
  const append = (offset: number) => act('append', { uploadId, path: 'index.html', offset, data: 'YQ==' });
  // 只拨时钟、不触发计时器：核的是时刻
  vi.setSystemTime(Date.now() + 600_000);
  await append(0);
  await vi.advanceTimersByTimeAsync(599_000);
  await append(1);
  await vi.advanceTimersByTimeAsync(599_000);
  expect(stored.size).toBe(2);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(stored.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  await refused(() => append(2), '过期');
  await begin();
  expect(vi.getTimerCount()).toBe(1);
});

it('别人的上传接不下去、存不成也取消不了', async () => {
  const { act, startUpload } = await installReview();
  const uploadId = await startUpload();
  const other = { platform: 'webui', userId: 'other' };
  const chunk = { uploadId, path: 'index.html', offset: 1, data: 'YQ==' };
  for (const [key, input] of [
    ['append', chunk],
    ['finish', { uploadId }],
    ['cancelUpload', { uploadId }],
  ] as const)
    await refused(() => act(key, input, other), '不属于');
  await act('finish', { uploadId });
});

it('备好之后站点更改了路径限制时只交付最终仍合规的文件', async () => {
  const { prepare, publish, entries, management } = await installReview();
  const draft = await prepare();
  entries[0].use.pathProblem = path => (path === 'index.html' ? '不收这个路径' : undefined);
  await expect(publish(draft)).rejects.toThrow('index.html：不收这个路径');
  expect(management.publish).not.toHaveBeenCalled();
});

it('存储跳过断链，能解析的符号链接阻止整个文件夹备稿', async () => {
  const root = await mkdtemp(join(tmpdir(), 'works-links-'));
  const { app } = hostedApp();
  onTestFinished(async () => {
    await app.stop();
    await rm(root, { recursive: true, force: true });
  });
  provideHostPaths(app, join(root, 'data'));
  await app.plugins.register(storageLocal);
  const { prepare, publish, management } = await installReview(
    app.bind({ storage }).storage.use.local(fullCredential()),
  );
  const path = join(root, 'site');
  await mkdir(path);
  await writeFile(join(path, 'index.html'), '首页');
  await symlink('missing.css', join(path, 'missing-link.css'));
  const link = join(path, 'link.html');
  await symlink('index.html', link);
  await expect(prepare([], path)).rejects.toThrow('link.html：是符号链接');
  await rm(link);
  expect(JSON.parse(await publish(await prepare([], path)))).toMatchObject({ files: 1 });
  expect(management.publish).toHaveBeenCalledWith(
    'work',
    [{ path: 'index.html', bytes: Buffer.from('首页') }],
    null,
    undefined,
  );
});

it.each([
  { sizes: [LIMITS.bytes - 1, 1], count: 2, fits: true },
  { sizes: [LIMITS.bytes - 1, 2, 1], count: 2, fits: false },
  { sizes: [LIMITS.bytes + 1, 1], count: 1, fits: false },
])('目录里每项标为 1 字节，实读 $sizes 时只读 $count 项', async ({ sizes, count, fits }) => {
  const { call, list, createReadStream, stored } = await installReview();
  const names = ['index.html', 'style.css', 'last.js'].slice(0, sizes.length);
  list.mockResolvedValueOnce(names.map(name => ({ name, path: `/demo/${name}`, size: 1, isDirectory: false })));
  for (const size of sizes) createReadStream.mockResolvedValueOnce(webStream([Buffer.alloc(size)]));
  const prepared = call('site_prepare', { name: 'work', path: '/demo' });
  if (fits) expect(JSON.parse(await prepared)).toMatchObject({ files: 2, bytes: LIMITS.bytes });
  else {
    await expect(prepared).rejects.toThrow('文件实际合计超过');
    expect(stored.size).toBe(0);
  }
  expect(createReadStream).toHaveBeenCalledTimes(count);
});

it.each([0, LIMITS.bytes - 1])('从已读取 %i 字节起，文件增长时最多再读剩余额度加一块', async used => {
  const { prepare, list, stored, createReadStream } = await installReview();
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
  for (const size of sizes) createReadStream.mockResolvedValueOnce(webStream(chunks(size)));
  await expect(prepare()).rejects.toThrow('文件实际合计超过');
  expect(stored.size).toBe(0);
  expect(bytesRead).toBeGreaterThan(LIMITS.bytes);
  expect(bytesRead).toBeLessThanOrEqual(LIMITS.bytes + 65536);
});

it.each([false, true])('作品新建的回执晚到，随后更新仍保留新建者并记下更新版本，前面有失败请求 %s', async queued => {
  const { prepare, publish, saved, management } = await installReview();
  const visible = deferred();
  const release = deferred();
  const url = 'https://example.invalid/';
  const failing = await prepare();
  const creating = await prepare([author]);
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
  const previous = queued ? expect(publish(failing)).rejects.toThrow('未发布') : undefined;
  const first = publish(creating);
  if (queued) {
    await settle();
    failed.reject(new Error('未发布'));
    await previous;
  }
  await Promise.race([visible.promise, first]);
  const next = prepare([editor]).then(publish);
  await settle();
  release.resolve();
  await Promise.all([first, next]);
  expect(version).toBe(2);
  expect(saved.at(-1)).toEqual({ version: '2', people: ['test:author'] });
});

it('同一作品的几份新建稿子同时发时依次提交，前一轮失败不阻断下一轮，已中止的请求不发出', async () => {
  const { prepare, publish, management, saved } = await installReview();
  const drafts = [await prepare(), await prepare([editor]), await prepare([author])];
  const gate = deferred<{ url: string; version: string }>();
  management.publish.mockImplementationOnce(() => gate.promise);
  const abort = new AbortController();
  const results = Promise.allSettled([publish(drafts[0]), publish(drafts[1], abort.signal), publish(drafts[2])]);
  await settle();
  expect(management.publish).toHaveBeenCalledOnce();
  abort.abort(new Error('已中止'));
  gate.reject(new Error('未发布'));
  expect(await results).toMatchObject([
    { status: 'rejected', reason: new Error('未发布') },
    { status: 'rejected', reason: new Error('已中止') },
    { status: 'fulfilled' },
  ]);
  expect(management.publish).toHaveBeenCalledTimes(2);
  expect(saved).toEqual([{ people: ['test:author'], version: 'created' }]);
});

it('发布途中丢掉稿子：等发布有了结果再答，发出去了的报没有这份稿子，没发成的照样丢掉', async () => {
  const { prepare, publish, discard, management, stored } = await installReview();
  for (const published of [true, false]) {
    const draft = await prepare([author]);
    const gate = deferred<{ url: string; version: string }>();
    management.publish.mockImplementationOnce(() => gate.promise);
    const sending = Promise.allSettled([publish(draft)]);
    await settle();
    let answered = false;
    const discarding = discard(draft).finally(() => {
      answered = true;
    });
    discarding.catch(() => {});
    await settle();
    expect(answered).toBe(false);
    if (published) gate.resolve({ url: 'https://example.invalid/', version: 'created' });
    else gate.reject(new Error('未发布'));
    await sending;
    if (published) await refused(() => discarding, '没有稿子');
    else expect(toSource((await discarding) as never)).toBe('work 的稿子已丢掉');
    expect(stored.size).toBe(0);
  }
});

it('停用插件时撤下没传完的批次，连同计时器与已经写下的文件；停用之后不再收新的', async () => {
  useUploadTimers();
  const before = vi.getTimerCount();
  const { startUpload, begin, stop, stored } = await installReview();
  await startUpload();
  expect(stored.size).toBe(1);
  await stop();
  expect(vi.getTimerCount()).toBe(before);
  expect(stored.size).toBe(0);
  await refused(begin, /^上传已关闭$/);
});

it('传完正在存成稿子时停用插件：等它存好才算关完，稿子完整', async () => {
  const reached = deferred();
  const gate = deferred();
  const { startUpload, act, stop, stored } = await installReview(undefined, async path => {
    if (!path.endsWith('/draft.json')) return;
    reached.resolve();
    await gate.promise;
  });
  const uploadId = await startUpload();
  const finishing = act('finish', { uploadId });
  await reached.promise;
  let stopped = false;
  const stopping = stop().then(() => {
    stopped = true;
  });
  await settle();
  expect(stopped).toBe(false);
  gate.resolve();
  await stopping;
  expect([...stored.keys()].map(uri => uri.split('/').at(-1)).sort()).toEqual(['0', 'draft.json']);
  await finishing;
});

it('停用后等待版本查询的请求不能再建上传批次', async () => {
  useUploadTimers();
  const { begin, stop } = await installReview();
  const start = begin();
  await stop();
  await refused(() => start, /^上传已关闭$/);
  expect(vi.getTimerCount()).toBe(0);
});

it('停用时等在发的发布落定：主人记下、稿子删掉之后才算关完', async () => {
  const { prepare, publish, stop, management, saved, stored } = await installReview();
  const draft = await prepare([author]);
  const gate = deferred<{ url: string; version: string }>();
  management.publish.mockImplementationOnce(() => gate.promise);
  const sending = publish(draft);
  await settle();
  expect(management.publish).toHaveBeenCalledOnce();
  let stopped = false;
  const stopping = stop().then(() => {
    stopped = true;
  });
  await settle();
  expect(stopped).toBe(false);
  gate.resolve({ url: 'https://example.invalid/', version: 'created' });
  await stopping;
  expect(saved).toEqual([{ people: ['test:author'], version: 'created' }]);
  expect(stored.size).toBe(0);
  await sending;
});

it('创建完成后其他写入者换了版本时不能把它记在原创建者名下', async () => {
  const { prepare, publish, saved } = await installReview();
  expect(JSON.parse(await publish(await prepare([author]))).files).toBe(1);
  expect(saved).toEqual([{ people: ['test:author'], version: 'created' }]);
});

it.each([
  [0, 0],
  [599000, 2000],
])('传完 %i 毫秒后存成稿子，写盘 %i 毫秒期间不能取消也不能再存，只成一份', async (idle, wait) => {
  useUploadTimers();
  const gate = deferred();
  const { startUpload, act, stored } = await installReview(undefined, path =>
    path.endsWith('draft.json') ? gate.promise : undefined,
  );
  const uploadId = await startUpload();
  vi.advanceTimersByTime(idle);
  const done = act('finish', { uploadId });
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(wait);
  await refused(() => act('cancelUpload', { uploadId }), '过期');
  await refused(() => act('finish', { uploadId }), '过期');
  gate.resolve();
  await done;
  expect([...stored.keys()].filter(uri => uri.endsWith('/draft.json'))).toHaveLength(1);
});

const WORK = { name: 'work', url: 'https://example.invalid/', version: '1' };
type Review = Awaited<ReturnType<typeof installReview>>;
/** 对线上的 WORK 做的两件事，备好待发：换掉它的稿子，与下线 */
const operations: Array<[string, (review: Review) => Promise<() => Promise<string>>]> = [
  [
    '更新',
    async ({ prepare, publish, management }) => {
      management.get.mockResolvedValueOnce(WORK);
      const draft = await prepare([editor]);
      return () => publish(draft);
    },
  ],
  [
    '下线',
    async ({ call }) =>
      () =>
        call('site_unpublish', { name: WORK.name }),
  ],
];

it('查版本期间同一作品开始发布，更新读取主人时仍等发布回执', async () => {
  const review = await installReview();
  const { prepare, publish, saved, management } = review;
  const creating = await prepare([author]);
  const update = await operations[0][1](review);
  const lookup = deferred<typeof WORK>();
  const sent = deferred<typeof WORK>();
  management.get.mockImplementationOnce(() => lookup.promise);
  management.publish.mockImplementationOnce(() => sent.promise);
  management.get.mockClear();
  const updating = update();
  await settle();
  expect(management.get).toHaveBeenCalledOnce();
  const first = publish(creating);
  await settle();
  expect(management.publish).toHaveBeenCalledOnce();
  management.get.mockResolvedValue(WORK);
  lookup.resolve(WORK);
  await settle();
  sent.resolve(WORK);
  await Promise.all([first, updating]);
  expect(saved.at(-1)).toEqual({ people: ['test:author'], version: 'created' });
});

it.each(operations)('%s等同名作品可见且主人写入后才查版本', async (_name, ready) => {
  const sent = deferred();
  const save = deferred();
  const review = await installReview(undefined, path => (path.startsWith('uploaders/') ? save.promise : undefined));
  const { prepare, publish, management, saved } = review;
  const creating = await prepare([author]);
  const operate = await ready(review);
  management.publish.mockImplementationOnce(async () => {
    await sent.promise;
    management.get.mockResolvedValue(WORK);
    return WORK;
  });
  const first = publish(creating);
  await settle();
  expect(management.publish).toHaveBeenCalledOnce();
  management.get.mockClear();
  const next = operate().catch(error => error);
  await settle();
  sent.resolve();
  await settle();
  expect.soft(management.get).not.toHaveBeenCalled();
  save.resolve();
  await first;
  expect(await next).toEqual(expect.any(String));
  if (_name === '下线') expect(management.unpublish).toHaveBeenCalledWith(WORK.name, WORK.version, undefined);
  else expect(saved.at(-1)).toEqual({ version: 'created', people: ['test:author'] });
});

it('下线的回执没到时同名新建排在后面，下线的收尾不删新作品的主人记录', async () => {
  const { call, prepare, publish, saved, management } = await installReview();
  const ack = deferred();
  management.get.mockResolvedValue(WORK);
  management.unpublish.mockImplementationOnce(async () => {
    management.get.mockResolvedValue(undefined);
    await ack.promise;
  });
  const removing = call('site_unpublish', { name: 'work' });
  await settle();
  expect(management.unpublish).toHaveBeenCalledOnce();
  const creating = prepare([author]).then(draft => publish(draft));
  await settle();
  ack.resolve();
  await Promise.all([removing, creating]);
  expect(saved.at(-1)).toEqual({ people: ['test:author'], version: 'created' });
});

it.each(operations)('%s等待同一作品发布时目的地撤下，不再查询原站', async (_name, ready) => {
  const review = await installReview();
  const { prepare, publish, management, entries } = review;
  const creating = await prepare();
  const operate = await ready(review);
  const gate = deferred<{ url: string; version: string }>();
  management.publish.mockImplementationOnce(() => gate.promise);
  const first = publish(creating);
  await settle();
  expect(management.publish).toHaveBeenCalledOnce();
  management.get.mockClear();
  const next = expect(operate()).rejects.toThrow('目的地');
  await settle();
  entries.pop();
  gate.resolve({ url: 'https://example.invalid/', version: '1' });
  await Promise.all([first, next]);
  expect(management.get).not.toHaveBeenCalled();
});

it.each([
  ['site_prepare', { path: '/demo' }],
  ['site_unpublish', {}],
])('%s 在查询作品前拒绝格式错误的作品名', async (tool, args) => {
  const { call, management, list } = await installReview();
  await expect(call(tool, { name: 'bad/name', ...args })).rejects.toThrow('作品名');
  expect(management.get).not.toHaveBeenCalled();
  expect(management.unpublish).not.toHaveBeenCalled();
  expect(list).not.toHaveBeenCalled();
});

it.each(operations)('%s查版本期间更换目的地时不交付', async (_name, ready) => {
  const review = await installReview();
  const { management, entries } = review;
  const operate = await ready(review);
  management.get.mockImplementationOnce(async () => {
    entries[0] = { ...entries[0], use: { ...entries[0].use, management: { ...management, identity: 'another' } } };
    return WORK;
  });
  await expect(operate()).rejects.toThrow('目的地');
  expect(management.publish).not.toHaveBeenCalled();
  expect(management.unpublish).not.toHaveBeenCalled();
});

it.each([0, 1])('目录合计达到 25 MB 后再多 %i 字节，只有超限才停止枚举', async extra => {
  const { prepare, list, stored } = await installReview();
  list.mockResolvedValueOnce(
    ['a', 'b', 'c'].map(name => ({ name, path: `/demo/${name}`, isDirectory: true, size: 0 })),
  );
  for (const [name, size] of [
    ['a', 1024 * 1024],
    ['b', 24 * 1024 * 1024 + extra],
  ] as const)
    list.mockResolvedValueOnce([{ name: 'x.js', path: `/demo/${name}/x.js`, size, isDirectory: false }]);
  list.mockResolvedValueOnce([]);
  await expect(prepare()).rejects.toThrow(extra ? '25.0 MB' : 'index.html');
  expect(list).toHaveBeenCalledTimes(extra ? 3 : 4);
  expect(stored.size).toBe(0);
});

it('目的地撤下后再次列举，不再返回该站', async () => {
  const { call, entries } = await installReview();
  expect(JSON.parse(await call('site_destinations', {}))).toMatchObject([{ id: 'demo', identity: 'site' }]);
  entries.pop();
  expect(JSON.parse(await call('site_destinations', {}))).toEqual([]);
});

it('发布前目的地被替换，不向新站查询作品', async () => {
  const { prepare, publish, entries, management } = await installReview();
  const draft = await prepare();
  const get = vi.fn(async () => undefined);
  entries[0].use = { ...entries[0].use, management: { ...management, identity: 'other', get } as never };
  await refused(() => publish(draft), '目的地已改变');
  expect(get).not.toHaveBeenCalled();
});

it('稿子的目的地不在了：列表里照样有这份稿子，目的地写它的登记 ID', async () => {
  const { prepare, drafts, entries } = await installReview();
  await prepare();
  Object.assign(entries[0], { label: '作品站' });
  expect(await drafts()).toMatchObject([{ destination: '作品站' }]);
  entries.pop();
  expect(await drafts()).toMatchObject([{ destination: 'demo' }]);
});

it('读文件夹期间目的地身份变化，备好的稿子发不出去，也不向原站查询最终版本', async () => {
  const { prepare, publish, createReadStream, management } = await installReview();
  createReadStream.mockImplementation(async () => {
    management.identity = 'another';
    return webStream([Buffer.from('x')]);
  });
  const draft = await prepare();
  await refused(() => publish(draft), '目的地已改变');
  expect(management.get).toHaveBeenCalledOnce();
  expect(management.publish).not.toHaveBeenCalled();
});

it('同一目的地有多个提供者时无法读取版本、核对文件或创建批次', async () => {
  const { act, begin, entries, current } = await installReview();
  entries.push({ ...entries[0] });
  const input = { destination: 'demo', name: 'work' };
  await refused(() => current({ input }), '目的地不可用');
  await refused(() => act('check', { destination: 'demo', files: {} }), '目的地不可用');
  await refused(begin, '目的地不可用');
});

it('更新沿用匹配版本的主人，无主的作品不把备稿的人记为主人', async () => {
  const { prepare, publish, management, saved } = await installReview();
  management.get.mockResolvedValue({ ...WORK, version: 'v1' });
  await publish(await prepare([editor]));
  expect(saved).toEqual([]);
  saved.push({ people: ['test:author'], version: 'v1' });
  await publish(await prepare([editor]));
  expect(saved.at(-1)).toEqual({ people: ['test:author'], version: 'created' });
});
