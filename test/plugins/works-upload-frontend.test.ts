// @vitest-environment jsdom

import { Blob } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { t } from '../../packages/plugin-publish-review/src/texts.js';
import { toSource } from '../../packages/schema-i18n/src/index.js';
import { deferred } from '../helpers/deferred.js';

// ════════════════════════════════════════════════════════════
// 「从浏览器发布」的前端（webui/ 里的网页）：在 jsdom 里照它自己的 index.html 与 main.js 跑，宿主的通道是替身。收哪些文件只由
// 服务端核，前端把路径与大小交过去、照结果放行；传的时候按清单分片，存成稿子。
// ════════════════════════════════════════════════════════════

const WEBUI = join(import.meta.dirname, '../../packages/plugin-publish-review/webui');
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

afterEach(() => {
  document.body.innerHTML = '';
});

type Act = (name: string, input: Record<string, unknown>) => unknown;
/** 打开这一页；answer 是动作的回应，缺省都成 */
async function open(answer: Act = () => undefined) {
  const actions: Array<[string, Record<string, unknown>]> = [];
  const frame = {
    t: (key: 'sent', params: never) => toSource(t(key, params)),
    data: vi.fn(async (source: string) =>
      source === 'destinations'
        ? [
            { id: 'one', label: '甲站' },
            { id: 'two', label: '乙站' },
          ]
        : { work: undefined },
    ),
    action: async (name: string, input: Record<string, unknown>) => {
      actions.push([name, input]);
      return (await answer(name, input)) ?? (name === 'begin' ? 'u1' : null);
    },
    onInvalidate() {},
  };
  document.body.innerHTML = readFileSync(join(WEBUI, 'index.html'), 'utf8').replace(
    /^[\s\S]*<body>|<\/body>[\s\S]*$/g,
    '',
  );
  const script = readFileSync(join(WEBUI, 'main.js'), 'utf8').replace(/^import .*$/m, '');
  await new AsyncFunction('connect', script)(async () => frame);
  await settle();
  const change = async (id: string, value: string) => {
    $<HTMLInputElement>(id).value = value;
    $(id).dispatchEvent(new Event('change'));
    await settle();
  };
  /** 选一个文件夹：相对路径 → 内容，浏览器给的路径带最外层的文件夹名 */
  const pick = async (files: Record<string, string>) => {
    const list = Object.entries(files).map(([path, content]) =>
      Object.assign(new Blob([content]), { webkitRelativePath: `site/${path}` }),
    );
    Object.defineProperty($('folder'), 'files', { configurable: true, value: list });
    $('folder').dispatchEvent(new Event('change'));
    await settle();
  };
  const upload = async () => {
    $('upload').click();
    await settle();
    await vi.waitFor(() => expect($<HTMLButtonElement>('cancel').disabled).toBe(true));
  };
  return { frame, actions, change, pick, upload, ready: () => !$<HTMLButtonElement>('upload').disabled };
}

describe('从浏览器发布的前端', () => {
  it('选好文件夹就把路径与大小交服务端按选中的目的地核：去掉最外层的文件夹名，以点开头的不算；都收才能上传', async () => {
    const page = await open();
    await page.change('name', 'demo');
    expect(page.ready()).toBe(false);
    await page.pick({ 'index.html': 'abc', 'img/a.png': '', '.env': 'x', '.git/config': 'x' });
    expect(page.actions).toEqual([['check', { destination: 'one', files: { 'index.html': 3, 'img/a.png': 0 } }]]);
    expect(page.ready()).toBe(true);
    expect($('summary').textContent).toBe('2 个文件，1 KB');
    expect($('files').textContent).toBe('index.html, 3 Bimg/a.png, 0 B');
  });

  it('不收的把服务端给的原因写出来，不能上传；换目的地再核一次，早先的结果晚到不算', async () => {
    const late = deferred<string>();
    const page = await open((name, { destination }) =>
      name !== 'check' ? undefined : destination === 'one' ? late.promise : '根目录缺少 index.html',
    );
    await page.change('name', 'demo');
    await page.pick({ 'page.html': 'x' });
    expect(page.ready()).toBe(false);
    await page.change('destination', 'two');
    expect($('problems').textContent).toBe('根目录缺少 index.html');
    expect(page.ready()).toBe(false);
    late.resolve('');
    await settle();
    expect($('problems').textContent).toBe('根目录缺少 index.html');
    expect(page.ready()).toBe(false);
  });

  it('换了文件夹、还没核完时不能上传：先前核过的不算', async () => {
    const checking = deferred<undefined>();
    let first = true;
    const page = await open(name => {
      if (name !== 'check' || first) {
        first = false;
        return undefined;
      }
      return checking.promise;
    });
    await page.change('name', 'demo');
    await page.pick({ 'index.html': 'x' });
    expect(page.ready()).toBe(true);
    await page.pick({ 'index.html': 'x', 'notes.md': 'y' });
    expect(page.ready()).toBe(false);
    checking.resolve(undefined);
    await settle();
    expect(page.ready()).toBe(true);
  });

  it('作品名去掉首尾空白，不合写法的不查现状、不能上传', async () => {
    const page = await open();
    await page.pick({ 'index.html': 'x' });
    page.frame.data.mockClear();
    await page.change('name', 'Bad Name');
    expect(page.frame.data).not.toHaveBeenCalled();
    expect($('mode').textContent).toBe('请选择目的地并填写合规作品名');
    expect(page.ready()).toBe(false);
    await page.change('name', ' demo ');
    expect(page.frame.data).toHaveBeenCalledWith('current', { destination: 'one', name: 'demo' });
    expect(page.ready()).toBe(true);
  });

  it('上传：交清单开始，大文件分片、偏移接着上一片，空文件不传，最后存成稿子并写明去哪里发布', async () => {
    const page = await open(name => (name === 'finish' ? '<存好了>' : undefined));
    await page.change('name', 'demo');
    const chunk = 384 * 1024;
    await page.pick({ 'index.html': 'a'.repeat(chunk + 1), 'empty.js': '' });
    page.actions.length = 0;
    await page.upload();
    expect(page.actions).toEqual([
      ['begin', { destination: 'one', name: 'demo', files: { 'index.html': chunk + 1, 'empty.js': 0 } }],
      ['append', { uploadId: 'u1', path: 'index.html', offset: 0, data: btoa('a'.repeat(chunk)) }],
      ['append', { uploadId: 'u1', path: 'index.html', offset: chunk, data: btoa('a') }],
      ['finish', { uploadId: 'u1' }],
    ]);
    expect($('status').textContent).toBe('<存好了>');
    expect(page.ready()).toBe(true);
  });

  it.each(['append', 'finish'])('%s 出错时写明原因，取消这一批，可以再来', async failing => {
    const page = await open(name => {
      if (name === failing) throw new Error('<盘写满了>');
    });
    await page.change('name', 'demo');
    await page.pick({ 'index.html': 'x' });
    await page.upload();
    expect(page.actions.at(-1)).toEqual(['cancelUpload', { uploadId: 'u1' }]);
    expect($('status').textContent).toBe('<盘写满了>');
    expect(page.ready()).toBe(true);
  });

  it('传到一半点取消：不再传后面的，取消这一批', async () => {
    const sending = deferred();
    const page = await open(name => (name === 'append' ? sending.promise : undefined));
    await page.change('name', 'demo');
    await page.pick({ 'index.html': 'x', 'app.js': 'y' });
    page.actions.length = 0;
    $('upload').click();
    await vi.waitFor(() => expect(page.actions.at(-1)?.[0]).toBe('append'));
    $('cancel').click();
    sending.resolve();
    await vi.waitFor(() => expect(page.actions.at(-1)?.[0]).toBe('cancelUpload'));
    await settle();
    expect(page.actions.map(([name]) => name)).toEqual(['begin', 'append', 'cancelUpload']);
    expect($('status').textContent).toBe('已取消');
  });
});
