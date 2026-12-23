import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LIMITS, WORK_NAME } from '../../packages/api-publish/src/index.js';
import { t } from '../../packages/plugin-publish-review/src/texts.js';
import { createUploadPage } from '../../packages/plugin-publish-review/src/upload.js';
import { isTextRef, TextError, toSource } from '../../packages/schema-i18n/src/index.js';
import { type Harness, startHarness } from '../fixtures/works-harness.js';
import { deferred } from '../helpers/deferred.js';
import { refused } from '../helpers/refused.js';

// ════════════════════════════════════════════════════════════
// 从浏览器发布：页面把选好的文件夹的路径与大小交服务端核（按选中的目的地），再分片传上去，传完就是一份稿子。动作经页面登记表的
// 闸门调；目的地是 Pages 的替身，另不收根上的 _worker.js 这类特殊文件名。
// ════════════════════════════════════════════════════════════

const read = (name: string) =>
  readFileSync(new URL(`../../packages/plugin-publish-review/webui/${name}`, import.meta.url), 'utf8');

describe('从浏览器发布的前端', () => {
  it('用到的动作与数据源正好是这一页登记的，用到的字都在插件的字典里', () => {
    let page: { actions: object; sources: object } | undefined;
    createUploadPage(
      {
        definePage(value: typeof page) {
          page = value;
        },
      } as never,
      () => [],
      () => [],
      (() => undefined) as never,
    );
    const script = read('main.js');
    const used = (pattern: RegExp, text: string) => [...new Set([...text.matchAll(pattern)].map(m => m[1]))].sort();
    expect(used(/frame\.action\('([^']+)'/g, script)).toEqual(Object.keys(page!.actions).sort());
    expect(used(/frame\.data\('([^']+)'/g, script)).toEqual(Object.keys(page!.sources).sort());
    const keys = [...used(/frame\.t\('([^']+)'/g, script), ...used(/data-t="([^"]+)"/g, read('index.html'))];
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.filter(key => !(key in t.source))).toEqual([]);
  });

  it('作品名输入框的 pattern 按网页规范的编法（整串匹配、v 标志）编得出，收与拒都与契约的作品名规则相同', () => {
    const pattern = read('index.html').match(/<input id="name" pattern="([^"]+)"/)?.[1];
    expect(pattern).toBeDefined();
    const input = new RegExp(`^(?:${pattern})$`, 'v');
    for (const name of ['demo', 'a', 'a-b', '0', 'a'.repeat(28), '-a', 'a-', 'A', 'a_b', 'a'.repeat(29), ''])
      expect(input.test(name), name).toBe(WORK_NAME.test(name));
  });
});

describe('从浏览器发布的服务端', () => {
  let h: Harness;
  let destination: string;
  beforeEach(async () => {
    h = await startHarness();
    [{ id: destination }] = await h.pages.data<Array<{ id: string }>>('works-upload', 'destinations');
  });
  afterEach(() => h.stop());

  /** 调上传页的动作：成了交回那句话的原文，没成抛出带文字对象的错 */
  async function act(action: string, input: Record<string, unknown>): Promise<string | undefined> {
    const { body } = await h.pages.act('works-upload', action, { input });
    if ('error' in body) throw isTextRef(body.error) ? new TextError(body.error) : new Error(body.error);
    return body.message === undefined ? undefined : toSource(body.message);
  }
  const begin = (files: Record<string, number>, name = 'demo') =>
    act('begin', { destination, name, files }) as Promise<string>;
  const append = (uploadId: string, path: string, offset: number, text: string) =>
    act('append', { uploadId, path, offset, data: Buffer.from(text).toString('base64') });
  const drafts = () => h.pages.data<Array<Record<string, unknown>>>('works', 'drafts');
  /** 存成的那一份稿子里这几个文件的内容 */
  async function saved(...paths: string[]) {
    const [{ id: rowKey }] = await drafts();
    const file = await h.pages.webpage('works', 'draft-preview', { rowKey });
    return Promise.all(paths.map(async path => Buffer.from((await file(path))?.bytes ?? '<没有>').toString()));
  }

  it('列出目的地与同名作品的现状', async () => {
    expect(await h.pages.data('works-upload', 'destinations')).toMatchObject([{ id: destination, selected: true }]);
    const current = () =>
      h.pages.data('works-upload', 'current', { input: JSON.stringify({ destination, name: 'demo' }) });
    expect(await current()).toEqual({ work: undefined });
    const index = [{ path: 'index.html', bytes: Buffer.from('x') }];
    const { url, version } = await h.site.management.publish('demo', index, null);
    expect(await current()).toMatchObject({ work: { url, version } });
  });

  it('选好文件夹就核：路径与类型、这个目的地另外不收的、缺首页、总量，不收的一行一条都列出来', async () => {
    const check = (files: Record<string, number>) => act('check', { destination, files });
    expect(await check({ 'index.html': 1, 'img/LOGO.PNG': LIMITS.bytes - 1, 'js/_worker.js': 0 })).toBeUndefined();
    const problems = await check({
      'my page.html': 1,
      'notes.md': 1,
      '_worker.js': 1,
      'a/../b.js': 1,
      'x.png': LIMITS.bytes,
    });
    expect(problems?.split('\n')).toEqual([
      expect.stringMatching(/^my page\.html：路径里只能有/),
      expect.stringMatching(/^notes\.md：不是能发的类型/),
      expect.stringMatching(/^_worker\.js：是 Cloudflare Pages 的特殊文件名/),
      expect.stringMatching(/^a\/\.\.\/b\.js：路径里只能有/),
      '根目录缺少 index.html',
      '文件总量超过 25 MB',
    ]);
    const many = Object.fromEntries(Array.from({ length: LIMITS.files }, (_, i) => [`${i}.js`, 1]));
    expect(await check({ ...many, 'index.html': 1 })).toBe('文件数超过 200');
    delete many['0.js'];
    expect(await check({ ...many, 'index.html': 1 })).toBeUndefined();
  });

  it('开始上传时再核一遍，不收的不开始；大小不是非负整数的、作品名不合写法的、目的地发不了的名字也不开始', async () => {
    await refused(() => begin({ 'page.html': 1 }), /^根目录缺少 index\.html$/);
    for (const size of [-1, 0.5, 'x', '1e999'])
      await refused(() => begin({ 'index.html': size as number }), /^文件大小要是非负整数$/);
    await refused(() => begin({ 'index.html': 1 }, 'Bad/Name'), /^作品名 Bad\/Name 不合写法/);
    await refused(() => begin({ 'index.html': 1 }, 'main'), /生产分支/);
  });

  it('几个文件按各自的偏移交错传，空文件不用传；存成稿子后内容与顺序无误，作品管理页列得出', async () => {
    const uploadId = await begin({ 'index.html': 5, 'style.css': 2, 'empty.js': 0 });
    await append(uploadId, 'index.html', 0, 'abc');
    await append(uploadId, 'style.css', 0, 'x');
    await append(uploadId, 'index.html', 3, 'de');
    await append(uploadId, 'style.css', 1, 'y');
    expect(await drafts()).toEqual([]);
    expect(await act('finish', { uploadId })).toBe('demo 已存成稿子，请到「作品管理」的「待发布」里预览、发布');
    expect(toSource(await drafts())).toMatchObject([
      { name: 'demo', target: '新建', size: '3 个文件，1 KB', people: ['webui:console'] },
    ]);
    expect(await saved('index.html', 'style.css', 'empty.js')).toEqual(['abcde', 'xy', '']);
    expect(h.fake.deployments).toEqual([]);
  });

  it('线上已有同名作品时存成的稿子写明更新哪个版本', async () => {
    const { version } = await h.site.management.publish(
      'demo',
      [{ path: 'index.html', bytes: Buffer.from('x') }],
      null,
    );
    const uploadId = await begin({ 'index.html': 0 });
    await act('finish', { uploadId });
    expect(toSource(await drafts())).toMatchObject([{ target: `更新版本 ${version}` }]);
  });

  it('分片与清单对不上的不收：偏移不接着、多出清单里的大小、清单外的路径；坏的分片内容也不收，收下的不受影响', async () => {
    const uploadId = await begin({ 'index.html': 3, 'style.css': 1 });
    const mismatch = /^分片与文件清单对不上，请重新上传$/;
    await refused(() => append(uploadId, 'index.html', 1, 'a'), mismatch);
    await append(uploadId, 'index.html', 0, 'ab');
    await refused(() => append(uploadId, 'index.html', 0, 'ab'), mismatch);
    await refused(() => append(uploadId, 'index.html', 2, 'cd'), mismatch);
    await refused(() => append(uploadId, 'other.js', 0, 'a'), mismatch);
    const raw = (data: string) => act('append', { uploadId, path: 'style.css', offset: 0, data });
    await refused(() => raw('不是'), /^文件分片不是有效的 base64/);
    await refused(() => raw(Buffer.alloc(512 * 1024 + 9).toString('base64')), /^文件分片不是有效的 base64，或超过/);
    await refused(() => raw(Buffer.alloc(512 * 1024 + 1).toString('base64')), /^文件分片大小无效$/);
    await append(uploadId, 'index.html', 2, 'c');
    await append(uploadId, 'style.css', 0, 'd');
    await act('finish', { uploadId });
    expect(await saved('index.html')).toEqual(['abc']);
  });

  it('没传完的存不成稿子，接着传完再存', async () => {
    const uploadId = await begin({ 'index.html': 2 });
    await append(uploadId, 'index.html', 0, 'a');
    await refused(() => act('finish', { uploadId }), /^还有文件没传完/);
    expect(await drafts()).toEqual([]);
    await append(uploadId, 'index.html', 1, 'b');
    await act('finish', { uploadId });
    expect(await saved('index.html')).toEqual(['ab']);
    await refused(() => act('finish', { uploadId }), /过期/);
  });

  it('几批上传各自独立：上传 ID 互不相同，取消一批删掉它写下的，不动另一批', async () => {
    const first = await begin({ 'index.html': 2 });
    const second = await begin({ 'index.html': 2 }, 'other');
    expect(second).not.toBe(first);
    await append(first, 'index.html', 0, 'a1');
    await append(second, 'index.html', 0, 'b2');
    expect(h.stored.size).toBe(2);
    await act('cancelUpload', { uploadId: first });
    expect(h.stored.size).toBe(1);
    await refused(() => append(first, 'index.html', 0, 'a1'), /过期/);
    await act('finish', { uploadId: second });
    expect(await drafts()).toMatchObject([{ name: 'other' }]);
    expect(await saved('index.html')).toEqual(['b2']);
  });

  it('还在写盘时取消：等那一片写完再删，不留东西', async () => {
    const uploadId = await begin({ 'index.html': 1 });
    const writing = deferred();
    const written = deferred();
    h.onStore = async () => {
      writing.resolve();
      await written.promise;
    };
    const appending = append(uploadId, 'index.html', 0, 'a');
    await writing.promise;
    const cancelling = act('cancelUpload', { uploadId });
    await new Promise(resolve => setImmediate(resolve));
    written.resolve();
    await Promise.all([appending, cancelling]);
    expect(h.stored.size).toBe(0);
  });

  it('写盘写到一半失败：这一批存不成稿子，也不留写下的部分', async () => {
    const uploadId = await begin({ 'index.html': 2, 'app.js': 1 });
    await append(uploadId, 'index.html', 0, 'a');
    let full = true;
    h.onStore = () => {
      if (full) throw new Error('<no space>');
    };
    await expect(append(uploadId, 'index.html', 1, 'b')).rejects.toThrow('<no space>');
    // 盘又写得下了也不能当没丢过那一片
    full = false;
    await append(uploadId, 'app.js', 0, 'c').catch(() => {});
    await expect(act('finish', { uploadId })).rejects.toThrow('<no space>');
    expect(h.stored.size).toBe(0);
    expect(await drafts()).toEqual([]);
  });

  it('同一份 16 KiB 文件分片数增至四倍，追加耗时不超过八倍', async () => {
    async function measure(count: number) {
      const uploadId = await begin({ 'index.html': 16384 });
      const size = 16384 / count;
      const text = 'x'.repeat(size);
      const start = performance.now();
      for (let i = 0; i < count; i++) await append(uploadId, 'index.html', i * size, text);
      const elapsed = performance.now() - start;
      await act('cancelUpload', { uploadId });
      return elapsed;
    }
    await measure(4096);
    const median = async (count: number) =>
      [await measure(count), await measure(count), await measure(count)].sort((a, b) => a - b)[1];
    const small = await median(4096);
    expect(await median(16384)).toBeLessThanOrEqual(small * 8);
  });
});
