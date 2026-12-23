import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { storage } from '../../packages/api-storage/src/index.js';
import { createDraftStore } from '../../packages/plugin-publish-review/src/drafts.js';
import storageLocal from '../../packages/plugin-storage-local/src/index.js';
import { isTextRef, TextError, toSource } from '../../packages/schema-i18n/src/index.js';
import { hostedApp } from '../fixtures/app.js';
import { provideHostPaths } from '../fixtures/host-paths.js';
import { memoryStorage } from '../fixtures/memory-files.js';
import { ownView } from '../fixtures/own-storage.js';
import { type Harness, startHarness } from '../fixtures/works-harness.js';
import { deferred } from '../helpers/deferred.js';
import { refused } from '../helpers/refused.js';

// ════════════════════════════════════════════════════════════
// 稿子：存在插件的私有目录里，备好之后内容不再变；最多二十份、留七天，同一件作品同一批人再备就换掉旧的，写到一半的不算也不留。
// 作品管理页的「待发布」列出它们：预览按稿子里的文件给，发布与会话里的 site_publish 是同一个函数。
// ════════════════════════════════════════════════════════════

let h: Harness;
beforeEach(async () => {
  h = await startHarness();
  h.write('project/game/index.html', '<!doctype html><script src="js/app.js"></script>');
  h.write('project/game/js/app.js', 'console.log(1)');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await h.stop();
});

type Person = { platform: string; userId: string };
const A = { platform: 'onebot', userId: '30001' };
const B = { platform: 'onebot', userId: '30002' };
const prepare = (name = 'my-game', people?: readonly Person[]) =>
  h.call('site_prepare', { path: 'game', name }, people);
const drafts = () => h.pages.data<Array<Record<string, unknown>>>('works', 'drafts');
const names = async () => (await drafts()).map(row => row.name).sort();
/** 稿子占的文件 */
const stored = () => [...h.stored.keys()].filter(uri => uri.includes('/drafts/'));
/** 作品管理页的行动作：成了交回那句话的原文，没成抛错 */
async function act(action: string, rowKey: unknown): Promise<string | undefined> {
  const { body } = await h.pages.act('works', action, { rowKey });
  if ('error' in body) throw isTextRef(body.error) ? new TextError(body.error) : new Error(body.error);
  return body.message === undefined ? undefined : toSource(body.message);
}
const preview = (rowKey: unknown) => h.pages.webpage('works', 'draft-preview', { rowKey });
const textOf = async (file: Awaited<ReturnType<typeof preview>>, path: string) => {
  const found = await file(path);
  return found && Buffer.from(found.bytes).toString();
};

describe('存与留', () => {
  it('插件重启之后稿子还在：列得出、看得到，照样能发', async () => {
    const { draft } = await prepare('my-game', [A]);
    const before = await drafts();
    await h.restart();
    expect(await drafts()).toEqual(before);
    expect(await textOf(await preview(draft), 'js/app.js')).toBe('console.log(1)');
    expect(await h.call('site_publish', { name: 'my-game', draft })).toMatchObject({ files: 2 });
    expect(h.judged.at(-1)).toEqual([{ ok: true, inRange: false, holders: [A] }]);
  });

  it('备好一份就叫开着的「待发布」重取', async () => {
    await prepare();
    expect(h.pages.invalidations.map(call => [call.pageKey, call.componentId])).toEqual([['works', 'drafts']]);
  });

  it('稿子读不出来（盘出错）时报出来，不当成没备完的删掉', async () => {
    const { draft } = await prepare();
    const get = h.stored.get.bind(h.stored);
    for (const unreadable of ['/draft.json', '/0']) {
      h.stored.get = uri => {
        if (uri.endsWith(unreadable)) throw new Error('<盘读不出>');
        return get(uri);
      };
      if (unreadable === '/draft.json') await expect(drafts()).rejects.toThrow('<盘读不出>');
      expect(await h.call('site_publish', { name: 'my-game', draft })).toEqual({ error: '<盘读不出>' });
    }
    h.stored.get = get;
    expect(await names()).toEqual(['my-game']);
  });

  it('重启之前在等作品站回线上版本的上传，重启之后才等到：不动再起来的那一次正在备的', async () => {
    const [{ id: destination }] = await h.pages.data<Array<{ id: string }>>('works', 'destinations');
    const upload = async (action: string, input: object) =>
      (await h.pages.act('works-upload', action, { input })).body as { message?: string; error?: unknown };
    const begin = (name: string) => upload('begin', { name, destination, files: { 'index.html': 1 } });
    const answered = deferred();
    const asked = vi.spyOn(h.site.management, 'get').mockImplementationOnce(() => answered.promise as never);
    const before = begin('before');
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());
    await h.restart();
    const { message: uploadId } = await begin('after');
    await upload('append', { uploadId, path: 'index.html', offset: 0, data: 'YQ==' });
    answered.resolve();
    expect((await before).error).toBeDefined();
    await upload('finish', { uploadId });
    const [{ id }] = await drafts();
    expect(await textOf(await preview(id), 'index.html')).toBe('a');
  });

  it('备不成又没删干净时记一条 warn，剩下的下次列稿子时删掉', async () => {
    const drop = h.stored.delete.bind(h.stored);
    h.onStore = uri => {
      if (uri.endsWith('/1')) throw new Error('<盘写满了>');
    };
    h.stored.delete = () => {
      throw new Error('<盘只读>');
    };
    expect(await prepare()).toEqual({ error: '<盘写满了>' });
    expect(h.logs.filter(line => line.includes('没有删掉：<盘只读>'))).toHaveLength(1);
    expect(stored()).toHaveLength(1);
    h.stored.delete = drop;
    expect(await drafts()).toEqual([]);
    expect(stored()).toEqual([]);
  });

  it.each([
    ['第二个文件', (uri: string) => uri.endsWith('/1')],
    ['最后的清单', (uri: string) => uri.endsWith('/draft.json')],
  ])('写到%s时磁盘出错：备不成，写下的部分也不留', async (_what, failing) => {
    h.onStore = uri => {
      if (failing(uri)) throw new Error('<盘写满了>');
    };
    expect(await prepare()).toEqual({ error: '<盘写满了>' });
    expect(stored()).toEqual([]);
    h.onStore = () => {};
    expect(await prepare()).toMatchObject({ files: 2 });
  });

  it('进程中断留下的半份不算稿子，发不了，下次列稿子时删掉；正在备的不碰', async () => {
    const root = 'pluginData:/publish-review/drafts';
    h.stored.set(`${root}/aaaaaaaaaaaa/0`, 'x');
    h.stored.set(`${root}/bbbbbbbbbbbb/draft.json`, '{"name":');
    expect((await h.call('site_publish', { name: 'my-game', draft: 'aaaaaaaaaaaa' })).error).toContain('没有稿子');
    expect((await h.call('site_publish', { name: 'my-game', draft: 'bbbbbbbbbbbb' })).error).toContain('没有稿子');
    const writing = deferred();
    const written = deferred();
    h.onStore = async uri => {
      if (!uri.endsWith('/1')) return;
      writing.resolve();
      await written.promise;
    };
    const preparing = prepare();
    await writing.promise;
    expect(await drafts()).toEqual([]);
    expect(stored().map(uri => uri.slice(-2))).toEqual(['/0']);
    written.resolve();
    expect(await preparing).toMatchObject({ files: 2 });
    expect(await names()).toEqual(['my-game']);
  });

  it('同一批人对同一件作品再备一次就换掉旧的，人的先后不论；别人备的、别的作品的各留各的', async () => {
    const first = await prepare('my-game', [A, B]);
    const others = [await prepare('my-game', [A]), await prepare('other', [A, B])];
    h.write('project/game/js/app.js', 'console.log(2)');
    const again = await prepare('my-game', [B, A]);
    expect((await drafts()).map(row => row.id).sort()).toEqual(
      [again, ...others].map(result => result.draft as string).sort(),
    );
    expect((await h.call('site_publish', { name: 'my-game', draft: first.draft })).error).toContain('没有稿子');
    expect(await textOf(await preview(again.draft), 'js/app.js')).toBe('console.log(2)');
  });

  it('最多留二十份：满了新的备不了，不读文件夹，写明怎么腾；换掉自己的那份不受限；丢掉一份就又能备', async () => {
    for (let i = 0; i < 20; i++) expect(await prepare(`work-${i}`)).toMatchObject({ files: 2 });
    h.listed.length = 0;
    expect(await prepare('one-more')).toEqual({
      error: '待发布的稿子已满 20 份，请先在「作品管理」的「待发布」里发布或丢掉几份',
    });
    expect(h.listed).toEqual([]);
    expect(await prepare('work-3')).toMatchObject({ files: 2 });
    expect(await drafts()).toHaveLength(20);
    await act('discardDraft', (await drafts())[0].id);
    expect(await prepare('one-more')).toMatchObject({ files: 2 });
  });

  it('只剩一个名额时几份同时备，也只成一份', async () => {
    for (let i = 0; i < 19; i++) await prepare(`work-${i}`);
    const results = await Promise.all(['x', 'y', 'z'].map(name => prepare(name)));
    expect(results.filter(result => result.draft)).toHaveLength(1);
    expect(results.filter(result => String(result.error).includes('已满 20 份'))).toHaveLength(2);
    expect(await drafts()).toHaveLength(20);
    expect(new Set(stored().map(uri => uri.split('/').at(-2))).size).toBe(20);
  });

  it('七天没发的过期：发不了、看不到，占的地方腾出来', async () => {
    const { draft } = await prepare();
    const at = Date.now();
    const clock = vi.spyOn(Date, 'now');
    clock.mockReturnValue(at + 7 * 24 * 3600_000 - 1000);
    expect(await names()).toEqual(['my-game']);
    const file = await preview(draft);
    expect(await textOf(file, 'js/app.js')).toBe('console.log(1)');
    clock.mockReturnValue(at + 7 * 24 * 3600_000);
    expect((await h.call('site_publish', { name: 'my-game', draft })).error).toContain('没有稿子');
    expect(await file('js/app.js')).toBeUndefined();
    expect(await drafts()).toEqual([]);
    expect(stored()).toEqual([]);
  });

  it('发成之后稿子删不掉只记 warn，照样回已发布；这份稿子也发不出第二次', async () => {
    const { draft } = await prepare();
    const drop = h.stored.delete.bind(h.stored);
    h.stored.delete = uri => {
      if (uri.includes('/drafts/')) throw new Error('<盘只读>');
      return drop(uri);
    };
    expect(await h.call('site_publish', { name: 'my-game', draft })).toMatchObject({ files: 2 });
    expect(h.logs.filter(line => line.includes(`稿子 ${draft} 没有删掉：<盘只读>`))).toHaveLength(1);
    expect((await h.call('site_publish', { name: 'my-game', draft })).error).toContain('线上版本已变化');
    expect(h.fake.deployments).toHaveLength(1);
  });
});

it('只剩一个名额时几份同时存成，也只成一份；目的地不同的同名作品各算各的', async () => {
  const store = createDraftStore(
    ownView(memoryStorage(new Map()), 'publish-review'),
    new AbortController().signal,
    () => {},
    () => {},
  );
  const build = async (name: string, destination = 'pages') => {
    const draft = await store.begin({ name, destination, identity: 'site', version: null, people: [A] });
    await draft.add('index.html', Buffer.from('x'));
    return draft;
  };
  for (let i = 0; i < 18; i++) await (await build(`work-${i}`)).commit();
  await (await build('work-0', 'other')).commit();
  expect(await store.list()).toHaveLength(19);
  const last = [await build('x'), await build('y'), await build('z')];
  const results = await Promise.allSettled(last.map(draft => draft.commit()));
  expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected', 'rejected']);
  expect(await store.list()).toHaveLength(20);
});

it('在真实磁盘上也是这样：目录不在时没有稿子，只差大小写的两个文件各是各的，丢掉后连目录一起没了，中断留下的半份删得掉，别的文件不碰', async () => {
  const root = await mkdtemp(join(tmpdir(), 'works-drafts-'));
  const { app } = hostedApp();
  onTestFinished(async () => {
    await app.stop();
    await rm(root, { recursive: true, force: true });
  });
  provideHostPaths(app, join(root, 'data'));
  await app.plugins.register(storageLocal);
  const { own } = app.bind({ storage }).storage.use;
  const warns: string[] = [];
  const open = (signal = new AbortController().signal) =>
    createDraftStore(
      own,
      signal,
      () => {},
      message => warns.push(message),
    );
  const store = open();
  expect(await store.list()).toEqual([]);
  const head = { name: 'demo', destination: 'pages', identity: 'site', version: null, people: [A] };
  const build = await store.begin(head);
  await build.add('A.js', Buffer.from('大写'));
  await build.add('a.js', Buffer.from('小'));
  await build.add('a.js', Buffer.from('写'));
  await build.add('none.css', Buffer.alloc(0));
  const { id } = await build.commit();
  const [draft] = await open().list();
  expect(draft).toMatchObject({ id, ...head });
  expect(await Promise.all(draft.files.map(async file => String(await store.read(draft, file.path))))).toEqual([
    '大写',
    '小写',
    '',
  ]);
  const dir = await own.resolveLocalPath('drafts');
  const half = await store.begin({ ...head, name: 'half' });
  await half.add('index.html', Buffer.from('x'));
  expect((await readdir(dir)).length).toBe(2);
  // 已经关掉的那一次激活不删：它认不出哪些是再起来的那一次正在备的
  expect(await open(AbortSignal.abort()).list()).toHaveLength(1);
  expect((await readdir(dir)).length).toBe(2);
  expect(await open().list()).toHaveLength(1);
  await store.remove(id);
  expect(await readdir(dir)).toEqual([]);
  // 不是稿子的（如系统写的 .DS_Store）不碰，也不告警
  await writeFile(join(dir, '.DS_Store'), '');
  expect(await open().list()).toEqual([]);
  expect(await readdir(dir)).toEqual(['.DS_Store']);
  expect(warns).toEqual([]);
});

describe('作品管理页的「待发布」', () => {
  it('列出作品、目的地名称、新建还是更新、文件数与大小、谁备的与时间，新的在前；详情另有身份、过期时间与文件清单', async () => {
    const { version } = await h.site.management.publish(
      'online',
      [{ path: 'index.html', bytes: Buffer.from('x') }],
      null,
    );
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    const older = await prepare('my-game', [A, B]);
    clock.mockReturnValue(1_800_000_060_000);
    const newer = await prepare('online');
    const [{ id: destination, label }] = await h.pages.data<Array<{ id: string; label: string }>>(
      'works',
      'destinations',
    );
    expect(toSource(await drafts())).toEqual([
      {
        id: newer.draft,
        name: 'online',
        destination: label,
        target: `更新版本 ${version}`,
        size: '2 个文件，1 KB',
        people: ['webui:console'],
        at: 1_800_000_060_000,
      },
      {
        id: older.draft,
        name: 'my-game',
        destination: label,
        target: '新建',
        size: '2 个文件，1 KB',
        people: ['onebot:30001', 'onebot:30002'],
        at: 1_800_000_000_000,
      },
    ]);
    const info = await h.pages.data<Array<{ label: unknown; value: unknown }>>('works', 'draft-detail', {
      rowKey: older.draft,
    });
    expect(Object.fromEntries((toSource(info) as typeof info).map(({ label: key, value }) => [key, value]))).toEqual({
      作品: 'my-game',
      目的地: label,
      '目的地 ID': destination,
      目的地身份: h.site.management.identity,
      新建或更新: '新建',
      文件: '2 个文件，1 KB',
      谁备的: ['onebot:30001', 'onebot:30002'],
      备稿时间: 1_800_000_000_000,
      保留到: 1_800_604_800_000,
      稿子编号: older.draft,
    });
    expect(await h.pages.data('works', 'draft-files', { rowKey: older.draft })).toEqual([
      { path: 'js/app.js', size: 14 },
      { path: 'index.html', size: 48 },
    ]);
  });

  it('预览给的是稿子里的字节与类型，不是现在的文件夹；稿子里没有的路径取不到', async () => {
    const { draft } = await prepare();
    h.write('project/game/js/app.js', 'console.log(2)');
    const file = await preview(draft);
    const index = await file('index.html');
    expect(index?.type).toBe('text/html; charset=utf-8');
    expect((await file('js/app.js'))?.type).toBe('text/javascript; charset=utf-8');
    expect(await textOf(file, 'js/app.js')).toBe('console.log(1)');
    for (const path of ['draft.json', '0', '../../uploaders/x.json', 'js/App.js', 'js', '', 'constructor'])
      expect(await file(path), path).toBeUndefined();
  });

  it.each([
    ['丢掉', (draft: unknown) => act('discardDraft', draft)],
    ['发出去', (draft: unknown) => act('publishDraft', draft)],
    ['再备一次换掉', () => prepare()],
  ])('稿子%s之后，开着的预览什么都取不到', async (_how, gone) => {
    const { draft } = await prepare();
    const file = await preview(draft);
    expect(await file('index.html')).toBeDefined();
    await gone(draft);
    expect(await file('index.html')).toBeUndefined();
  });

  it('读到一半稿子被换掉或丢掉了：报没有这份稿子，不把存储的报错原样交出去', async () => {
    const { draft } = await prepare();
    const file = await preview(draft);
    for (const uri of stored()) if (!uri.endsWith('/draft.json')) h.stored.delete(uri);
    await refused(() => file('index.html'), `没有稿子 ${draft}`);
    await refused(() => act('publishDraft', draft), `没有稿子 ${draft}`);
  });

  it('插件停用后开着的预览失效，重新起来也不认旧地址', async () => {
    const { draft } = await prepare();
    const file = await preview(draft);
    await h.restart();
    expect(await names()).toEqual(['my-game']);
    expect(await file('index.html')).toBeUndefined();
  });

  it('发布：发出去的是稿子，主人是备稿的人，不另交判定；稿子随即不在列表里', async () => {
    const { draft } = await prepare('my-game', [A]);
    h.judged.length = 0;
    h.pages.invalidations.length = 0;
    expect(await act('publishDraft', draft)).toBe('已发布 my-game：https://my-game.works.pages.dev');
    expect(h.judged).toEqual([]);
    expect(h.fake.filesOf(h.fake.deployments[0]).get('/js/app.js')?.bytes.toString()).toBe('console.log(1)');
    expect(await drafts()).toEqual([]);
    expect(h.pages.invalidations.map(call => call.componentId).sort()).toEqual(['drafts', 'works']);
    await h.publish({ path: 'game', name: 'my-game' });
    expect(h.judged.at(-1)).toEqual([{ ok: true, inRange: false, holders: [A] }]);
  });

  it('发布前同样核线上版本，变了不发，写明要重新备稿', async () => {
    const { draft } = await prepare();
    await h.site.management.publish('my-game', [{ path: 'index.html', bytes: Buffer.from('y') }], null);
    await refused(() => act('publishDraft', draft), '线上版本已变化，没有发布，请重新备稿');
    expect(h.fake.deployments).toHaveLength(1);
  });

  it('丢掉：删掉稿子与它占的文件，线上不动；已经不在的、编号乱写的报没有这份稿子', async () => {
    const { draft } = await prepare();
    expect(await act('discardDraft', draft)).toBe('my-game 的稿子已丢掉');
    expect(stored()).toEqual([]);
    expect(h.fake.requests.filter(request => request.method !== 'GET')).toEqual([]);
    await h.publish({ path: 'game', name: 'my-game' });
    const kept = new Map(h.stored);
    for (const id of [draft, '../uploaders', '..', '.']) {
      await refused(() => act('discardDraft', id), '没有稿子');
      await refused(() => act('publishDraft', id), '没有稿子');
      const file = await preview(id);
      expect(await file('index.html')).toBeUndefined();
    }
    expect(h.stored).toEqual(kept);
  });

  it('丢掉时磁盘删不动就报出来，稿子还在', async () => {
    const { draft } = await prepare();
    h.stored.delete = () => {
      throw new Error('<盘只读>');
    };
    await expect(act('discardDraft', draft)).rejects.toThrow('<盘只读>');
    expect(await names()).toEqual(['my-game']);
  });

  it('丢到一半磁盘出错：报出来，剩下的已经不是稿子，下次列稿子时接着删', async () => {
    const { draft } = await prepare();
    const drop = h.stored.delete.bind(h.stored);
    h.stored.delete = uri => {
      if (uri.endsWith('/1')) throw new Error('<盘出错>');
      return drop(uri);
    };
    await expect(act('discardDraft', draft)).rejects.toThrow('<盘出错>');
    expect((await h.call('site_publish', { name: 'my-game', draft })).error).toContain('没有稿子');
    h.stored.delete = drop;
    expect(await drafts()).toEqual([]);
    expect(stored()).toEqual([]);
  });

  it('发布途中插件停用：发送随停用中止，稿子留着，起来之后能再发', async () => {
    const { draft } = await prepare();
    h.fake.stall('/upload-token');
    const sending = act('publishDraft', draft);
    const failed = expect(sending).rejects.toThrow('插件正在停用或重载，没有发出去。稿子还在，稍后可以再发');
    await vi.waitFor(() => expect(h.fake.requests.some(r => r.path.endsWith('/upload-token'))).toBe(true));
    await h.restart();
    await failed;
    expect(h.fake.deployments).toEqual([]);
    expect(await act('publishDraft', draft)).toContain('已发布 my-game');
  });

  it('已经提交给作品站时插件停用：等到结果，主人记下、稿子删掉才关完', async () => {
    const { draft } = await prepare('my-game', [A]);
    const answered = deferred();
    h.fake.holdCreate = answered.promise;
    const sending = act('publishDraft', draft);
    await vi.waitFor(() => expect(h.fake.deployments).toHaveLength(1));
    const restarted = h.restart();
    answered.resolve();
    expect(await sending).toContain('已发布 my-game');
    await restarted;
    expect(await drafts()).toEqual([]);
    await h.publish({ path: 'game', name: 'my-game' });
    expect(h.judged.at(-1)).toEqual([{ ok: true, inRange: false, holders: [A] }]);
  });
});
