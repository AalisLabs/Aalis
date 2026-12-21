import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { LIMITS, type PublishedWork, WORK_NAME, type WorksSite } from '../../packages/api-publish/src/index.js';
import type { BoundWebui } from '../../packages/api-webui/src/index.js';
import type { ProviderEntry } from '../../packages/core/src/index.js';
import { t } from '../../packages/plugin-publish-review/src/texts.js';
import { createUploadPage } from '../../packages/plugin-publish-review/src/upload.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { refused } from '../helpers/refused.js';

type Input = Record<string, string | number>;
type Context = { caller: { platform: string; userId: string } };
type Action = {
  input: object;
  handler: (args: { input: Input; ctx: Context }) => Promise<string | undefined> | string | undefined;
};
interface TestPage {
  frame: { module: string };
  sources: { destinations: { data(): unknown }; current: { input: object } };
  actions: Record<string, Action>;
}

function fixture() {
  let page: TestPage | undefined;
  const publish = vi.fn(async () => ({ url: 'https://example.test/demo', version: 'v1' }));
  const get = vi.fn(async (): Promise<PublishedWork | undefined> => undefined);
  const management = {
    identity: 'account/site',
    get,
    list: async () => [],
    publish,
    unpublish: async () => {},
  };
  const entry = {
    id: 'pages:one',
    label: 'Pages',
    priority: 0,
    selected: true,
    use: {
      management,
      urlOf: async () => '',
      pathProblem: (path: string) => (path === 'reserved.js' ? '<目的地不收>' : undefined),
    },
  } satisfies ProviderEntry<WorksSite>;
  const webui = {
    definePage: (value: unknown) => {
      page = value as TestPage;
      return { invalidate: vi.fn() };
    },
  } as unknown as BoundWebui;
  const close = createUploadPage(
    webui,
    () => [entry],
    () => [],
  );
  if (!page) throw new Error('上传页没有登记');
  const actions = page.actions;
  const ctx = { caller: { platform: 'webui', userId: 'console' } };
  const call = (name: string, input: Input, caller = ctx) => actions[name].handler({ input, ctx: caller });
  return {
    page,
    call,
    publish,
    get,
    close,
  };
}

describe('浏览器上传页', () => {
  const target: Readonly<Input> = { name: 'demo', destination: 'pages:one', identity: 'account/site' };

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

  it('作品名输入框的 pattern 按网页规范的编法（整串匹配、v 标志）编得出，收与拒都与契约的作品名规则相同', () => {
    const html = readFileSync(
      new URL('../../packages/plugin-publish-review/webui/index.html', import.meta.url),
      'utf8',
    );
    const pattern = html.match(/<input id="name" pattern="([^"]+)"/)?.[1];
    expect(pattern).toBeDefined();
    const input = new RegExp(`^(?:${pattern})$`, 'v');
    for (const name of ['demo', 'a', 'a-b', '0', 'a'.repeat(28), '-a', 'a-', 'A', 'a_b', 'a'.repeat(29), ''])
      expect(input.test(name), name).toBe(WORK_NAME.test(name));
  });

  it('上传页列出所有目的地，查询、开始与发布按相同规则校验目标字段', () => {
    const { page } = fixture();
    expect(page.sources.destinations.data()).toEqual([
      { id: 'pages:one', label: 'Pages', selected: true, identity: 'account/site' },
    ]);
    const { begin, publish, append, empty, cancelUpload } = page.actions;
    const current = page.sources.current.input;
    expect(Object.keys(current)).toEqual(['destination', 'name']);
    expect(begin.input).toMatchObject(current);
    expect(publish.input).toEqual({ ...begin.input, ...cancelUpload.input });
    expect(append.input).toMatchObject(empty.input);
    expect(empty.input).toMatchObject(cancelUpload.input);
    expect(begin.input).toMatchObject({
      name: { type: 'string', required: true },
      destination: { type: 'string', required: true },
      identity: { type: 'string', required: true },
      version: { type: 'string' },
    });
    expect(begin.input).not.toHaveProperty('version.required');
  });

  it('文件数达到上限后仍能按各自的偏移交错追加，不能新增文件', async () => {
    const { call, publish } = fixture();
    const uploadId = (await call('begin', target)) as string;
    const home = { uploadId, path: 'index.html' };
    const style = { uploadId, path: 'style.css' };
    await call('empty', home);
    await call('append', { ...style, offset: 0, data: 'YQ==' });
    for (let i = 2; i < LIMITS.files; i++) await call('empty', { uploadId, path: `${i}.js` });
    await refused(() => call('append', { uploadId, path: 'extra.js', offset: 0, data: 'YQ==' }), '文件数');
    await call('append', { ...home, offset: 0, data: 'YmM=' });
    await call('append', { ...style, offset: 1, data: 'ZA==' });
    await call('append', { ...home, offset: 2, data: 'ZQ==' });
    await call('publish', { uploadId, ...target });
    expect(publish).toHaveBeenCalledWith(
      'demo',
      expect.arrayContaining([
        { path: home.path, bytes: Buffer.from('bce') },
        { path: style.path, bytes: Buffer.from('ad') },
        { path: '2.js', bytes: Buffer.alloc(0) },
      ]),
      null,
    );
  });

  it('同一份 16 KiB 文件分片数增至四倍，追加耗时不超过八倍', async () => {
    const { call } = fixture();
    async function measure(count: number) {
      const uploadId = (await call('begin', target)) as string;
      const size = 16384 / count;
      const data = Buffer.alloc(size).toString('base64');
      const start = performance.now();
      for (let i = 0; i < count; i++) call('append', { uploadId, path: 'index.html', offset: i * size, data });
      const elapsed = performance.now() - start;
      await call('cancelUpload', { uploadId });
      return elapsed;
    }
    await measure(4096);
    const median = async (count: number) =>
      [await measure(count), await measure(count), await measure(count)].sort((a, b) => a - b)[1];
    const small = await median(4096);
    expect(await median(16384)).toBeLessThanOrEqual(small * 8);
  });

  it('几批上传各自独立：上传 ID 互不相同，取消一批不动另一批', async () => {
    const { call, publish } = fixture();
    const base = { name: 'demo', destination: 'pages:one', identity: 'account/site', version: '' };
    const first = (await call('begin', base)) as string;
    const second = (await call('begin', base)) as string;
    expect(second).not.toBe(first);
    const bytes = Buffer.from('ok');
    await call('append', { uploadId: second, path: 'index.html', offset: 0, data: bytes.toString('base64') });
    await call('cancelUpload', { uploadId: first });
    await refused(() => call('empty', { uploadId: first, path: 'index.html' }), /过期/);
    const third = (await call('begin', base)) as string;
    expect([first, second]).not.toContain(third);
    await call('publish', { uploadId: second, ...base });
    expect(publish).toHaveBeenCalledWith('demo', [{ path: 'index.html', bytes }], null);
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
    await refused(() => call('publish', { uploadId, ...base, destination: 'wrong' }), /不一致/);
    expect(toSource(await call('publish', { uploadId, ...base }))).toContain('https://example.test/demo');
    expect(publish).toHaveBeenCalledWith('demo', [{ path: 'index.html', bytes: Buffer.from('<h1>Hi</h1>') }], null);
    await refused(() => call('publish', { uploadId, ...base }), /过期/);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('准备与传送时不合要求的：作品名、版本、分片内容、重复的空文件、总量，各报各的原因', async () => {
    const { call, get } = fixture();
    await refused(() => call('begin', { ...target, name: 'Bad/Name' }), /^作品名不合写法$/);
    await refused(() => call('begin', { ...target, version: 'v0' }), /^作品版本已变化，请刷新后重试$/);
    const uploadId = (await call('begin', target)) as string;
    const file = { uploadId, path: 'index.html' };
    await refused(() => call('append', { ...file, offset: 0, data: '不是' }), /^文件分片不是有效的 base64/);
    await refused(() => call('append', { ...file, offset: 0, data: '' }), /^文件分片大小无效$/);
    await call('empty', file);
    await refused(() => call('empty', file), /^文件已上传，请重新开始$/);
    const chunk = 512 * 1024;
    const data = Buffer.alloc(chunk).toString('base64');
    for (let offset = 0; offset < LIMITS.bytes; offset += chunk) await call('append', { ...file, offset, data });
    await refused(() => call('append', { ...file, offset: LIMITS.bytes, data: 'YQ==' }), /^文件总量超过 25 MB$/);
    get.mockResolvedValueOnce({ name: 'demo', url: 'https://example.test/demo', version: 'v2' });
    await refused(() => call('publish', { uploadId, ...target }), /^作品版本已变化，请重新上传$/);
  });

  it('确认发布期间页面关掉：报上传已过期，不发；关掉之后不再收新的', async () => {
    const { call, close, publish } = fixture();
    const uploadId = (await call('begin', target)) as string;
    const pending = call('publish', { uploadId, ...target });
    close();
    await refused(() => pending, /^上传已过期$/);
    await refused(() => call('begin', target), /^上传已关闭$/);
    expect(publish).not.toHaveBeenCalled();
  });

  it('拒绝跨身份、非连续分片和缺少首页', async () => {
    const { call } = fixture();
    const base = { name: 'demo', destination: 'pages:one', identity: 'account/site', version: '' };
    const uploadId = (await call('begin', base)) as string;
    const data = Buffer.from('body{}').toString('base64');
    await refused(
      () =>
        call(
          'append',
          { uploadId, path: 'style.css', offset: 0, data },
          { caller: { platform: 'webui', userId: 'other' } },
        ),
      /不属于/,
    );
    await refused(() => call('append', { uploadId, path: 'style.css', offset: 1, data }), /不连续/);
    await call('append', { uploadId, path: 'style.css', offset: 0, data });
    await refused(() => call('publish', { uploadId, ...base }), /index.html/);
  });

  it('目的地另外不收的路径传的时候就拒，分片与空文件都按这一批的目的地判；共用规则不拒的照收', async () => {
    const { call } = fixture();
    const base = { name: 'demo', destination: 'pages:one', identity: 'account/site', version: '' };
    const uploadId = (await call('begin', base)) as string;
    const data = Buffer.from('x').toString('base64');
    expect(() => call('append', { uploadId, path: 'reserved.js', offset: 0, data })).toThrow(
      'reserved.js：<目的地不收>',
    );
    expect(() => call('empty', { uploadId, path: 'reserved.js' })).toThrow('reserved.js：<目的地不收>');
    await call('append', { uploadId, path: '_worker.js', offset: 0, data });
  });

  it('慢速发布期间拒绝重复提交与修改，同批次只能完成一次', async () => {
    const { call, publish } = fixture();
    let finish: (published: { url: string; version: string }) => void = () => {};
    publish.mockImplementation(
      () =>
        new Promise(resolve => {
          finish = resolve;
        }),
    );
    const base = { name: 'demo', destination: 'pages:one', identity: 'account/site', version: '' };
    const uploadId = (await call('begin', base)) as string;
    await call('append', { uploadId, path: 'index.html', offset: 0, data: Buffer.from('ok').toString('base64') });
    const first = call('publish', { uploadId, ...base });
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    await refused(
      () => call('append', { uploadId, path: 'style.css', offset: 0, data: Buffer.from('x').toString('base64') }),
      /完成/,
    );
    await refused(() => call('publish', { uploadId, ...base }), /完成/);
    finish({ url: 'https://example.test/demo', version: 'v1' });
    expect(toSource(await first)).toContain('https://example.test/demo');
    await refused(() => call('publish', { uploadId, ...base }), /过期/);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('超时回收暂存，空文件和首页分片分别续期，发布后撤掉计时器', async () => {
    vi.useFakeTimers();
    try {
      const { call, publish } = fixture();
      const expired = (await call('begin', target)) as string;
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await refused(() => call('empty', { uploadId: expired, path: 'style.css' }), /过期/);
      const uploadId = (await call('begin', target)) as string;
      // 计时器尚未回调，主动检查在恰好十分钟时仍允许续期。
      vi.setSystemTime(Date.now() + 600_000);
      await call('empty', { uploadId, path: 'style.css' });
      vi.advanceTimersByTime(599_000);
      await call('append', { uploadId, path: 'index.html', offset: 0, data: Buffer.from('ok').toString('base64') });
      vi.advanceTimersByTime(599_000);
      await call('publish', { uploadId, ...target });
      expect(vi.getTimerCount()).toBe(0);
      expect(publish).toHaveBeenCalledWith(
        'demo',
        expect.arrayContaining([{ path: 'style.css', bytes: Buffer.alloc(0) }]),
        null,
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
