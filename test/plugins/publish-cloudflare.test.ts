import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { network } from '../../packages/api-network/src/index.js';
import { worksSite } from '../../packages/api-publish/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import sitePlugin from '../../packages/plugin-publish-cloudflare/src/index.js';
import { asText, toSource } from '../../packages/schema-i18n/src/index.js';
import { DefaultLogger, LogHub, summarizeError } from '../../packages/schema-log/src/index.js';
import { type FakePages, startFakePages } from '../fixtures/fake-pages.js';
import { type Harness, startHarness } from '../fixtures/works-harness.js';
import { silentLogger } from '../helpers/silent-logger.js';

// ════════════════════════════════════════════════════════════
// Cloudflare Pages 发布：每件作品发到 Pages 项目里与作品同名的分支上，网址是这个分支的别名。文件按类型传上去，建部署之后等它到完成；
// 下线删掉这个分支上的全部部署。Cloudflare 回的错与部署的失败照原因报出，令牌不进报错。
// ════════════════════════════════════════════════════════════

let h: Harness;
beforeEach(async () => {
  h = await startHarness();
});
afterEach(async () => {
  vi.useRealTimers();
  await h.stop();
});

const text = (s: string) => new TextEncoder().encode(s);
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2]);
const FILES = [{ path: 'index.html', bytes: text('x') }];

/** 这个分支上的部署 id，按建的先后 */
const branch = (name: string) => h.fake.deployments.filter(d => d.branch === name).map(d => d.id);
/** 收到的建部署请求 */
const creates = () => h.fake.requests.filter(r => r.method === 'POST' && r.path.endsWith('/deployments'));
/** 列部署的请求数 */
const lists = (requests: FakePages['requests']) => requests.filter(r => r.path.includes('/deployments?')).length;

/** 另起一个只登记本插件的 App，连同一个替身；要停用插件、或换掉网络应答的用例用它 */
async function startSite(fetchFixed: (url: string, init?: RequestInit) => Promise<Response> = fetch) {
  const app = new App({ logger: silentLogger() });
  const host = app.bind({ provide, site: worksSite });
  host.provide.use(network, {
    fetchFixed: (_caller: string, url: string, init?: RequestInit) => fetchFixed(url, init),
  } as never);
  await app.plugins.register(sitePlugin, {
    accountId: h.fake.accountId,
    projectName: h.fake.projectName,
    apiToken: h.fake.token,
    apiBase: h.fake.url,
  });
  return { app, site: host.site.use, management: host.site.use.management };
}

describe('Cloudflare Pages 发布', () => {
  it('插件名是包名，显示名写明目的地', () => {
    expect(sitePlugin.name).toBe('@aalis/plugin-publish-cloudflare');
    const shown = asText(sitePlugin.displayName);
    expect(shown && toSource(shown)).toBe('Cloudflare Pages 发布');
  });

  it('分页列出合法作品预览，忽略生产、非法分支与没有成功部署的分支', async () => {
    const m = h.site.management;
    await m.publish('first', [{ path: 'index.html', bytes: text('one') }], null);
    await m.publish('second', [{ path: 'index.html', bytes: text('two') }], null);
    h.fake.addDeployment('main');
    h.fake.addDeployment('Bad_Name');
    h.fake.addDeployment('broken').outcome = 'failure';
    h.fake.pageSize = 1;
    expect((await m.list()).map(w => w.name)).toEqual(['second', 'first']);
    expect(h.fake.requests.some(r => r.path.includes('page=2'))).toBe(true);
    expect(await m.get('second')).toMatchObject({ name: 'second', version: h.fake.deployments[1].id });
  });

  it('列部署每页最多要 25 条：再多 Cloudflare 回 8000024', async () => {
    const m = h.site.management;
    for (let i = 0; i < 26; i++) h.fake.addDeployment(`w${i}`);
    expect(await m.list()).toHaveLength(26);
  });

  it('翻页期间别的作品新建了部署：照常列全；翻页期间有部署被删、可能漏掉一项时报列表不完整', async () => {
    const m = h.site.management;
    h.fake.addDeployment('w1');
    h.fake.addDeployment('w2');
    h.fake.pageSize = 1;
    h.fake.onList = () => {
      h.fake.addDeployment('other');
    };
    expect((await m.list()).map(w => w.name)).toEqual(['w2', 'w1']);

    // 第一页之后删掉已列过的那一项（最新的），后面的随之前移一位，第二页跳过了一项
    h.fake.deployments.length = 0;
    for (const name of ['w1', 'w2', 'w3']) h.fake.addDeployment(name);
    h.fake.onList = () => {
      h.fake.deployments.pop();
    };
    const error = await m.list().catch((err: Error) => err.message);
    expect(error).toMatch(/不完整/);
    expect(error).not.toMatch(/格式错误/);
  });

  it('按远端版本创建、更新与下线：更新成功后只留新的部署，部署失败的留着、照样能再更新；下线删光这个分支的部署，不碰其他作品', async () => {
    const m = h.site.management;
    const files = [{ path: 'index.html', bytes: text('one') }];
    expect(await m.publish('first', files, null)).toMatchObject({ url: 'https://first.works.pages.dev' });
    const first = (await m.get('first'))?.version;
    if (!first) throw new Error('缺少首次版本');
    await expect(m.publish('first', files, null)).rejects.toThrow(/版本|已存在/);
    await expect(m.publish('first', files, 'wrong')).rejects.toThrow(/版本/);
    await m.publish('first', [{ path: 'index.html', bytes: text('two') }], first);
    const second = (await m.get('first'))?.version;
    if (!second) throw new Error('缺少更新版本');
    await m.publish('first', [{ path: 'index.html', bytes: text('three') }], second);
    const third = (await m.get('first'))?.version;
    if (!third) throw new Error('缺少再次更新的版本');
    h.fake.nextOutcome = 'failure';
    await expect(m.publish('first', files, third)).rejects.toThrow(/部署没成功/);
    expect(branch('first')).toHaveLength(2);
    expect(branch('first')[0]).toBe(third);
    await m.publish('other', files, null);
    const deletes = h.fake.requests.filter(r => r.method === 'DELETE').length;
    await expect(m.unpublish('first', second)).rejects.toThrow(/版本/);
    expect(h.fake.requests.filter(r => r.method === 'DELETE')).toHaveLength(deletes);
    await expect(m.unpublish('first', third)).resolves.toBeUndefined();
    expect(await m.get('first')).toBeUndefined();
    expect((await m.list()).map(w => w.name)).toEqual(['other']);
    expect(h.fake.deployments.filter(d => d.branch === 'first')).toEqual([]);
    expect(h.fake.requests.filter(r => r.method === 'POST' && r.path.endsWith('/deployments'))).toHaveLength(5);
    await expect(m.unpublish('first', third)).resolves.toBeUndefined();
  });

  it('拒绝清理生产分支和别名指向其他分支的部署', async () => {
    const m = h.site.management;
    await expect(m.publish('main', [{ path: 'index.html', bytes: text('x') }], null)).rejects.toThrow(/生产分支/);
    const d = h.fake.addDeployment('safe');
    d.aliases = ['https://other.works.pages.dev'];
    await expect(m.unpublish('safe', d.id)).rejects.toThrow(/别名/);
    expect(h.fake.deployments).toContain(d);
  });

  it('删到一半失败时作品仍按原版本在线，再下线一次删完', async () => {
    const m = h.site.management;
    const old = h.fake.addDeployment('retry').id;
    const version = h.fake.addDeployment('retry').id;
    h.fake.fail(`/deployments/${old}?force=true`, 500, 'temporary');
    await expect(m.unpublish('retry', version)).rejects.toThrow(/删除部署.*temporary/);
    expect(await m.get('retry')).toEqual(expect.objectContaining({ version }));
    expect(h.fake.deployments.filter(d => d.branch === 'retry')).toHaveLength(2);
    await expect(m.unpublish('retry', version)).resolves.toBeUndefined();
    expect(h.fake.deployments.filter(d => d.branch === 'retry')).toEqual([]);
    expect(await m.get('retry')).toBeUndefined();
  });

  it('最新部署失败或仍在运行时使用已成功版本，并拒绝写入', async () => {
    const m = h.site.management;
    const old = h.fake.addDeployment('pending');
    const current = h.fake.addDeployment('pending');
    current.outcome = 'failure';
    expect((await m.get('pending'))?.version).toBe(old.id);
    current.outcome = 'success';
    current.polls = 0;
    old.polls = 2;
    h.fake.queuedPolls = 2;
    expect((await m.get('pending'))?.version).toBe(old.id);
    await expect(m.unpublish('pending', old.id)).rejects.toThrow(/进行中/);
  });

  it('删的过程中别处发了新版本：删在线的那次之前停下报冲突，在线的版本不删', async () => {
    const m = h.site.management;
    const old = h.fake.addDeployment('race').id;
    const version = h.fake.addDeployment('race').id;
    h.fake.onDelete = () => {
      const external = h.fake.addDeployment('race');
      external.createdOn = new Date(Date.now() + 60_000).toISOString();
    };
    await expect(m.unpublish('race', version)).rejects.toThrow(/版本/);
    expect(h.fake.deployments.some(d => d.id === old)).toBe(false);
    expect(h.fake.deployments.some(d => d.id === version)).toBe(true);
    expect(h.fake.deployments.filter(d => d.branch === 'race')).toHaveLength(2);
  });

  it('分页提前截断时不报告作品不存在，也不发布或下线', async () => {
    const m = h.site.management;
    const first = h.fake.addDeployment('first');
    h.fake.addDeployment('second');
    h.fake.pageSize = 1;
    h.fake.listLimit = 0;
    await expect(m.list()).rejects.toThrow(/分页/);
    await expect(m.publish('new', [{ path: 'index.html', bytes: text('x') }], null)).rejects.toThrow(/分页/);
    await expect(m.unpublish('first', first.id)).rejects.toThrow(/分页/);
    expect(h.fake.requests.filter(r => r.method === 'POST' || r.method === 'DELETE')).toEqual([]);
  });

  it('末页被截断时也拒绝报告完整结果', async () => {
    const m = h.site.management;
    h.fake.addDeployment('first');
    h.fake.addDeployment('second');
    h.fake.listLimit = 1;
    await expect(m.list()).rejects.toThrow(/不完整/);
  });

  it('列部署的应答认不出（不是数组、有一项没有 id、分页信息缺失或对不上、没给总数时还没翻完就给空页）：报错，不当作没有作品', async () => {
    type Patch = { result?: unknown; info?: Record<string, unknown> };
    let patch: Patch = {};
    const { app, management } = await startSite(async (url, init) => {
      const res = await fetch(url, init);
      if (!url.includes('/deployments?')) return res;
      const body = (await res.json()) as { result: unknown; result_info: object };
      return Response.json({
        ...body,
        result: patch.result ?? body.result,
        result_info: { ...body.result_info, ...patch.info },
      });
    });
    try {
      h.fake.addDeployment('w1');
      const cases: Array<[string, Patch]> = [
        ['认不出', { result: {} }],
        ['认不出', { result: [{}] }],
        ['分页信息', { info: { page: 2 } }],
        ['分页信息', { info: { count: 2 } }],
        ['分页信息', { info: { per_page: 1.5 } }],
        ['分页信息', { info: { per_page: 0 } }],
        ['分页信息', { info: { total_pages: -1 } }],
        ['分页信息', { info: { total_count: '1' } }],
        ['提前结束', { result: [], info: { count: 0, total_pages: 2, total_count: undefined } }],
      ];
      for (const [message, p] of cases) {
        patch = p;
        await expect(management.list()).rejects.toThrow(message);
      }
    } finally {
      await app.stop();
    }
  });

  it('读项目、取上传凭据与建部署的应答缺了要用的字段或类型不对：报认不出，后面的请求不发', async () => {
    type Patch = { method: string; path: string; result: Record<string, unknown> | null };
    let patch: Patch | undefined;
    const { app, management } = await startSite(async (url, init) => {
      const res = await fetch(url, init);
      if (!patch || (init?.method ?? 'GET') !== patch.method || !url.endsWith(patch.path)) return res;
      const body = (await res.json()) as { result: object };
      return Response.json({ ...body, result: patch.result && { ...body.result, ...patch.result } });
    });
    const project = (result: Patch['result']) => ({ method: 'GET', path: '/projects/works', result });
    const jwt = (result: Patch['result']) => ({ method: 'GET', path: '/upload-token', result });
    const created = (result: Patch['result']) => ({ method: 'POST', path: '/works/deployments', result });
    try {
      const cases: Array<[string, Patch]> = [
        ['项目信息认不出', project({ subdomain: undefined })],
        ['项目信息认不出', project({ subdomain: '' })],
        ['项目信息认不出', project({ subdomain: 7 })],
        ['项目信息认不出', project({ production_branch: undefined })],
        ['项目信息认不出', project({ production_branch: '' })],
        ['项目信息认不出', project({ production_branch: ['main'] })],
        ['项目信息认不出', project(null)],
        ['上传凭据认不出', jwt({ jwt: undefined })],
        ['上传凭据认不出', jwt({ jwt: '' })],
        ['上传凭据认不出', jwt({ jwt: 1 })],
        ['上传凭据认不出', jwt(null)],
        ['新建的部署认不出', created({ id: undefined })],
        ['新建的部署认不出', created({ id: '' })],
        ['新建的部署认不出', created({ id: 1 })],
        ['新建的部署认不出', created(null)],
      ];
      for (const [i, [message, p]] of cases.entries()) {
        // main 与生产分支同名，项目信息认得出时本就不发；别的是已有一次部署的作品，这次发布成功的话会删掉那次
        const name = p.path === '/projects/works' ? 'main' : `w${i}`;
        const version = name === 'main' ? null : h.fake.addDeployment(name).id;
        patch = p;
        await expect(management.publish(name, FILES, version)).rejects.toThrow(message);
        patch = undefined;
        const last = h.fake.requests.findLastIndex(r => r.method === p.method && r.path.endsWith(p.path));
        expect(h.fake.requests.slice(last + 1)).toEqual([]);
      }
    } finally {
      await app.stop();
    }
  });

  it('翻到报的总页数就停，不多要一页', async () => {
    const m = h.site.management;
    h.fake.addDeployment('only');
    h.fake.pageSize = 1;
    h.fake.fail('&page=2&', 500, 'no such page');
    expect((await m.list()).map(w => w.name)).toEqual(['only']);
  });

  it('只给页码和页内数量时仍完整翻页', async () => {
    const m = h.site.management;
    h.fake.addDeployment('first');
    h.fake.addDeployment('second');
    h.fake.omitTotals = true;
    h.fake.pageSize = 1;
    expect((await m.list()).map(work => work.name)).toEqual(['second', 'first']);
  });

  it('其他分支占用作品别名时拒绝修改该作品，问网址时同样报发不了', async () => {
    const m = h.site.management;
    const d = h.fake.addDeployment('other');
    d.aliases = ['https://target.works.pages.dev'];
    await expect(h.site.urlOf('target')).rejects.toThrow(/别名/);
    await expect(m.publish('target', [{ path: 'index.html', bytes: text('x') }], null)).rejects.toThrow(/别名/);
  });

  it('被别的别名占着的名字不进作品表：自定义域名指着这个分支最新的部署、别的分支拿走了它的分支别名，都不列、get 当作没有', async () => {
    const m = h.site.management;
    h.fake.addDeployment('foo');
    h.fake.addDeployment('foo').aliases = ['https://foo.works.pages.dev', 'https://custom.example.com'];
    // 不合作品名写法的分支 Foo_Bar 后部署，拿走了 foo-bar 的分支别名
    h.fake.addDeployment('foo-bar').aliases = [];
    h.fake.addDeployment('Foo_Bar').aliases = ['https://foo-bar.works.pages.dev'];
    h.fake.addDeployment('plain');

    expect((await m.list()).map(w => w.name)).toEqual(['plain']);
    expect(await m.get('foo')).toBeUndefined();
    expect(await m.get('foo-bar')).toBeUndefined();
    await expect(h.site.urlOf('foo')).rejects.toThrow(/别名/);
    await expect(h.site.urlOf('foo-bar')).rejects.toThrow(/别名/);
  });

  it('更新成功后删掉这件作品更早的部署（含部署失败的），不碰别的作品；删到一半失败照样交回入口，下次更新接着删', async () => {
    const m = h.site.management;
    await m.publish('other', FILES, null);
    await m.publish('page', FILES, null);
    const [first] = branch('page');
    h.fake.addDeployment('page').outcome = 'failure';
    expect(await m.publish('page', [{ path: 'index.html', bytes: text('two') }], first)).toMatchObject({
      url: 'https://page.works.pages.dev',
    });
    const [second] = branch('page');
    expect(branch('page')).toHaveLength(1);
    expect(second).not.toBe(first);
    expect(branch('other')).toHaveLength(1);

    h.fake.fail(`/deployments/${second}?force=true`, 500, 'temporary');
    expect(await m.publish('page', [{ path: 'index.html', bytes: text('three') }], second)).toMatchObject({
      url: 'https://page.works.pages.dev',
    });
    const third = (await m.get('page'))?.version;
    expect(branch('page')).toEqual([second, third]);
    expect(h.logs.some(line => line.includes('page') && line.includes('temporary'))).toBe(true);
    await m.publish('page', [{ path: 'index.html', bytes: text('four') }], third ?? null);
    const [latest] = h.fake.deployments.filter(d => d.branch === 'page');
    expect(branch('page')).toEqual([latest.id]);
    expect(h.fake.filesOf(latest).get('/index.html')?.bytes).toEqual(Buffer.from('four'));
  });

  it('更新的部署还没落定就交回（读部署状态失败）：更早的部署照留，新部署万一失败作品仍按原版本在线', async () => {
    const m = h.site.management;
    h.fake.queuedPolls = 1;
    await m.publish('page', FILES, null);
    const [first] = branch('page');
    const updating = m.publish('page', [{ path: 'index.html', bytes: text('two') }], first);
    await vi.waitFor(() => expect(branch('page')).toHaveLength(2));
    const created = branch('page').find(id => id !== first);
    h.fake.fail(`/deployments/${created}`, 500, 'temporary');
    await expect(updating).resolves.toMatchObject({ url: 'https://page.works.pages.dev' });
    expect(branch('page')).toContain(first);
  });

  it('发布交回网址与这次新建的部署：部署还没落定就交回时，版本也是它，不是此刻在线的那次', async () => {
    const m = h.site.management;
    h.fake.queuedPolls = 1;
    const created = await m.publish('page', FILES, null);
    const [first] = branch('page');
    expect(created).toEqual({ url: 'https://page.works.pages.dev', version: first });
    const updating = m.publish('page', [{ path: 'index.html', bytes: text('two') }], first);
    await vi.waitFor(() => expect(branch('page')).toHaveLength(2));
    const [, second] = branch('page');
    h.fake.fail(`/deployments/${second}`, 500, 'temporary');
    expect(await updating).toEqual({ url: 'https://page.works.pages.dev', version: second });
    expect((await m.get('page'))?.version).toBe(first);
  });

  it('下线一件有多个部署的作品：列一遍部署按它删，删在线的那次之前再核一次，列部署的请求不随要删的个数增加', async () => {
    const m = h.site.management;
    h.fake.pageSize = 10;
    for (let i = 0; i < 30; i++) h.fake.addDeployment(`w${i}`);
    for (let i = 0; i < 6; i++) h.fake.addDeployment('big');
    let before = h.fake.requests.length;
    const version = (await m.get('big'))?.version;
    if (!version) throw new Error('缺少作品版本');
    const perListing = lists(h.fake.requests.slice(before));
    before = h.fake.requests.length;

    await m.unpublish('big', version);

    const requests = h.fake.requests.slice(before);
    expect(requests.filter(r => r.method === 'DELETE')).toHaveLength(6);
    expect(lists(requests)).toBe(2 * perListing);
    expect(branch('big')).toEqual([]);
  });

  it('两个 Pages 实例并列提供目的地，保留自定义名称和稳定实例 ID', async () => {
    const personal = await startFakePages('personal');
    const business = await startFakePages('business');
    const app = new App({ logger: silentLogger() });
    try {
      const host = app.bind({ provide, site: worksSite });
      host.provide.use(network, {
        fetchFixed: (_caller: string, url: string, init?: RequestInit) => fetch(url, init),
      } as never);
      expect(
        await app.plugins.register(
          sitePlugin,
          {
            accountId: personal.accountId,
            projectName: personal.projectName,
            apiToken: personal.token,
            apiBase: personal.url,
            label: '个人作品',
          },
          '@aalis/plugin-publish-cloudflare:personal',
        ),
      ).toBe(true);
      expect(
        await app.plugins.register(
          sitePlugin,
          {
            accountId: business.accountId,
            projectName: business.projectName,
            apiToken: business.token,
            apiBase: business.url,
            label: '商业作品',
          },
          '@aalis/plugin-publish-cloudflare:business',
        ),
      ).toBe(true);
      expect(host.site.list().map(entry => ({ id: entry.id, label: entry.label }))).toEqual([
        { id: '@aalis/plugin-publish-cloudflare:business', label: '商业作品' },
        { id: '@aalis/plugin-publish-cloudflare:personal', label: '个人作品' },
      ]);
    } finally {
      await app.stop();
      await personal.close();
      await business.close();
    }
  });

  it('同实例同名创建串行，上传时外部新增版本则拒绝建立本次部署', async () => {
    const m = h.site.management;
    const files = [{ path: 'index.html', bytes: text('x') }];
    const results = await Promise.allSettled([m.publish('same', files, null), m.publish('same', files, null)]);
    expect(results.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    h.fake.onUpload = () => {
      h.fake.addDeployment('external');
    };
    await expect(m.publish('external', files, null)).rejects.toThrow(/版本.*变化/);
    expect(h.fake.deployments.filter(d => d.branch === 'external')).toHaveLength(1);
  });

  it('上传期间同名作品有了进行中的部署：不建这次部署', async () => {
    const m = h.site.management;
    h.fake.onUpload = () => {
      h.fake.addDeployment('busy');
      h.fake.queuedPolls = 1;
    };
    await expect(m.publish('busy', FILES, null)).rejects.toThrow(/版本.*变化/);
    expect(creates()).toEqual([]);
  });

  it('网址是项目里与作品同名的分支的别名', async () => {
    expect(await h.site.urlOf('my-game')).toBe('https://my-game.works.pages.dev');
    expect(h.fake.deployments).toHaveLength(0);
  });

  it('把文件按类型传上去，在作品同名的分支上建部署，交回它的网址', async () => {
    const { url } = await h.site.management.publish(
      'my-game',
      [
        { path: 'index.html', bytes: text('<h1>hi</h1>') },
        { path: 'img/logo.png', bytes: PNG },
        { path: 'copy.html', bytes: text('<h1>hi</h1>') },
      ],
      null,
    );
    expect(url).toBe('https://my-game.works.pages.dev');
    expect(h.fake.deployments.map(d => d.branch)).toEqual(['my-game']);
    const files = h.fake.filesOf(h.fake.deployments[0]);
    expect([...files.keys()].sort()).toEqual(['/copy.html', '/img/logo.png', '/index.html']);
    expect(files.get('/index.html')).toEqual({
      bytes: Buffer.from('<h1>hi</h1>'),
      contentType: 'text/html; charset=utf-8',
    });
    expect(files.get('/img/logo.png')).toEqual({ bytes: Buffer.from(PNG), contentType: 'image/png' });
  });

  it('同样的字节每次发都换新的资产键：别人预先传上去的内容顶替不了', async () => {
    const files = [{ path: 'index.html', bytes: text('<h1>hi</h1>') }];
    const { version } = await h.site.management.publish('a', files, null);
    const [first] = h.fake.deployments;
    await h.site.management.publish('a', files, version);
    const [second] = h.fake.deployments;
    expect(second.manifest['/index.html']).not.toBe(first.manifest['/index.html']);
  });

  it('部署排着队时等到它完成', async () => {
    h.fake.queuedPolls = 2;
    await expect(
      h.site.management.publish('slow', [{ path: 'index.html', bytes: text('x') }], null),
    ).resolves.toMatchObject({ url: 'https://slow.works.pages.dev' });
    expect(h.fake.deployments[0].polls).toBe(2);
  });

  it('中止：建部署之前当即停下、不建部署；建部署之后不再等它，照样按发布成功交回入口，日志写明还在部署', async () => {
    const files = [{ path: 'index.html', bytes: text('x') }];
    const m = h.site.management;
    const inRequest = new AbortController();
    h.fake.stall('/upload-token');
    const stuck = m.publish('a', files, null, inRequest.signal);
    await vi.waitFor(() => expect(h.fake.requests.some(r => r.path.endsWith('/upload-token'))).toBe(true));
    inRequest.abort();
    await expect(stuck).rejects.toThrow(/abort/i);
    expect(creates()).toEqual([]);

    const inWait = new AbortController();
    h.fake.queuedPolls = 100;
    const waiting = m.publish('late', files, null, inWait.signal);
    await vi.waitFor(() => expect(branch('late')).toHaveLength(1));
    const at = Date.now();
    inWait.abort();
    await expect(waiting).resolves.toMatchObject({ url: 'https://late.works.pages.dev' });
    expect(Date.now() - at).toBeLessThan(500);
    expect(h.fake.deployments[0].polls).toBe(0);
    expect(h.logs.some(line => line.includes('late') && line.includes('还在部署'))).toBe(true);
  });

  it('建部署是提交点：建之前最后一个应答收齐之后才中止的照样不建；建部署的请求发出之后中止，这一请求不跟着断', async () => {
    const late = new AbortController();
    let uploaded = false;
    const { app, management } = await startSite(async (url, init) => {
      const res = await fetch(url, init);
      if (url.endsWith('/pages/assets/upload')) uploaded = true;
      // 传完文件之后建部署之前的最后一个应答：再核一次版本时列部署的那一页
      if (!uploaded || !url.includes('/deployments?')) return res;
      const body = await res.json();
      late.abort();
      return Response.json(body);
    });
    try {
      await expect(management.publish('after', FILES, null, late.signal)).rejects.toMatchObject({ name: 'AbortError' });
      expect(creates()).toEqual([]);
    } finally {
      await app.stop();
    }

    const inCreate = new AbortController();
    // 传完文件之后先列一遍部署再核版本，列完才建部署：让列完之后的下一个请求（建部署）不应答
    h.fake.onUpload = () => {
      h.fake.onList = () => h.fake.stall('/works/deployments');
    };
    const creating = h.site.management.publish('held', FILES, null, inCreate.signal).then(
      () => 'settled',
      () => 'settled',
    );
    await vi.waitFor(() => expect(creates()).toHaveLength(1));
    inCreate.abort();
    expect(await Promise.race([creating, new Promise(resolve => setTimeout(() => resolve('pending'), 200))])).toBe(
      'pending',
    );
  });

  it('建部署之后不再读项目；等满时限或读部署状态失败照样交回入口，日志写明还在部署', async () => {
    const m = h.site.management;
    h.fake.queuedPolls = 1;
    const publishing = m.publish('flaky', FILES, null);
    await vi.waitFor(() => expect(branch('flaky')).toHaveLength(1));
    const created = h.fake.requests.length;
    h.fake.fail(`/deployments/${branch('flaky')[0]}`, 500, 'temporary');
    await expect(publishing).resolves.toMatchObject({ url: 'https://flaky.works.pages.dev' });
    expect(h.logs.some(line => line.includes('flaky') && line.includes('还在部署'))).toBe(true);
    expect(h.fake.requests.slice(created).some(r => r.method === 'GET' && r.path.endsWith('/projects/works'))).toBe(
      false,
    );

    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    h.fake.queuedPolls = 1000;
    const slow = m.publish('slow', FILES, null);
    await vi.waitFor(() => expect(branch('slow')).toHaveLength(1));
    vi.setSystemTime(Date.now() + 121_000);
    await expect(slow).resolves.toMatchObject({ url: 'https://slow.works.pages.dev' });
    expect(h.logs.some(line => line.includes('slow') && line.includes('还在部署'))).toBe(true);
  });

  it('部署停在失败、取消、跳过等终态：当即报没成功，不等到时限', async () => {
    for (const outcome of ['failure', 'canceled', 'skipped'] as const) {
      h.fake.nextOutcome = outcome;
      const at = Date.now();
      await expect(h.site.management.publish(`end-${outcome}`, FILES, null)).rejects.toThrow(
        new RegExp(`部署没成功.*${outcome}`),
      );
      expect(Date.now() - at).toBeLessThan(1000);
    }
  });

  it('插件停用或重载：还没建部署的发布放弃、不建部署；下线删到一半随之停下', async () => {
    const { app, site, management } = await startSite();
    try {
      let disabled: false | Promise<true> = false;
      h.fake.onUpload = () => {
        disabled = app.plugins.disable(sitePlugin.name);
      };
      await expect(management.publish('stopped', FILES, null)).rejects.toMatchObject({ name: 'AbortError' });
      await disabled;
      expect(creates()).toEqual([]);

      await app.plugins.enable(sitePlugin.name);
      h.fake.addDeployment('gone');
      const version = h.fake.addDeployment('gone').id;
      h.fake.addDeployment('gone').outcome = 'failure';
      h.fake.onDelete = () => {
        disabled = app.plugins.disable(sitePlugin.name);
      };
      await expect(site.management.unpublish('gone', version)).rejects.toMatchObject({ name: 'AbortError' });
      await disabled;
      expect(h.fake.requests.filter(r => r.method === 'DELETE')).toHaveLength(1);
      expect(branch('gone')).toHaveLength(2);
      expect(branch('gone')).toContain(version);
    } finally {
      await app.stop();
    }
  });

  it('作品名与项目的生产分支同名时不发：那会换掉整个项目的主站', async () => {
    await expect(h.site.urlOf('main')).rejects.toThrow(/生产分支/);
    await expect(h.site.management.publish('main', [{ path: 'index.html', bytes: text('x') }], null)).rejects.toThrow(
      /生产分支/,
    );
    expect(h.fake.requests.filter(r => r.method === 'POST')).toEqual([]);
  });

  it('API 令牌只收 Bearer 令牌的写法：中间夹了换行或空白的插件转 error 态，报错与日志里不带令牌，不发请求；写法里的字符都收', async () => {
    const hub = new LogHub();
    const logs: string[] = [];
    hub.onEntry(entry => void logs.push(entry.message));
    const app = new App({ logger: new DefaultLogger('app', 'debug', hub) });
    try {
      app.bind({ provide }).provide.use(network, {
        fetchFixed: (_caller: string, url: string, init?: RequestInit) => fetch(url, init),
      } as never);
      const config = { accountId: h.fake.accountId, projectName: h.fake.projectName, apiBase: h.fake.url };
      const before = h.fake.requests.length;

      const bad = ['cf-test-aaaa\ncf-test-bbbb', 'cf-test-aaaa cf-test-bbbb'];
      for (const [i, apiToken] of bad.entries()) {
        await app.plugins.register(sitePlugin, { ...config, apiToken }, `${sitePlugin.name}:bad${i}`);
      }
      await app.plugins.register(sitePlugin, { ...config, apiToken: 'aZ09-._~+/tok==' }, `${sitePlugin.name}:good`);

      for (const i of bad.keys()) {
        const plugin = app.plugins.getPlugin(`${sitePlugin.name}:bad${i}`);
        expect(plugin?.state).toBe('error');
        expect(summarizeError(plugin?.failure)).toContain('apiToken');
        for (const text of [summarizeError(plugin?.failure), ...logs]) expect(text).not.toMatch(/cf-test-(aaaa|bbbb)/);
      }
      expect(h.fake.requests.slice(before)).toEqual([]);
      expect(app.plugins.getPlugin(`${sitePlugin.name}:good`)?.state).toBe('active');
    } finally {
      await app.stop();
    }
  });

  it('API 令牌首尾的空白与换行去掉再用：插件照常起来，请求头里是去掉后的令牌，Cloudflare 回显的令牌在报错与日志里照样打码', async () => {
    const hub = new LogHub();
    const logs: string[] = [];
    hub.onEntry(entry => void logs.push(entry.message));
    const app = new App({ logger: new DefaultLogger('app', 'debug', hub) });
    const auth: string[] = [];
    try {
      const host = app.bind({ provide, site: worksSite });
      host.provide.use(network, {
        fetchFixed: (_caller: string, url: string, init?: RequestInit) => {
          auth.push(new Headers(init?.headers).get('authorization') ?? '');
          return fetch(url, init);
        },
      } as never);
      await app.plugins.register(sitePlugin, {
        accountId: h.fake.accountId,
        projectName: h.fake.projectName,
        apiToken: ` ${h.fake.token}\n`,
        apiBase: h.fake.url,
      });
      const m = host.site.use.management;

      await m.publish('page', FILES, null);
      const [first] = branch('page');
      h.fake.fail(`/deployments/${first}?force=true`, 500, `bad token ${h.fake.token}`);
      await m.publish('page', FILES, first);
      h.fake.fail('/upload-token', 403, `Invalid API Token ${h.fake.token}`);
      const message = await m.publish('other', FILES, null).catch((err: Error) => err.message);

      const viaToken = auth.filter(value => value.includes(h.fake.token));
      expect(viaToken.length).toBeGreaterThan(0);
      expect(new Set(viaToken)).toEqual(new Set([`Bearer ${h.fake.token}`]));
      expect(message).toMatch(/403.*Invalid API Token <令牌>/);
      expect(logs.some(line => line.includes('bad token <令牌>'))).toBe(true);
      for (const text of [message, ...logs]) expect(text).not.toContain(h.fake.token);
    } finally {
      await app.stop();
    }
  });

  it('Cloudflare 回错时报出它的原因，令牌去掉', async () => {
    h.fake.fail('/upload-token', 403, `Invalid API Token ${h.fake.token}`);
    const message = await h.site.management
      .publish('a', [{ path: 'index.html', bytes: text('x') }], null)
      .catch(err => err.message);
    expect(message).toMatch(/403.*Invalid API Token/);
    expect(message).not.toContain(h.fake.token);
  });

  it('传文件时 Cloudflare 回的错误原文里的上传凭据同样去掉', async () => {
    let jwt = '';
    const { app, management } = await startSite(async (url, init) => {
      if (!url.endsWith('/pages/assets/upload')) return fetch(url, init);
      jwt = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? '';
      return Response.json({ success: false, errors: [{ code: 8000000, message: `bad jwt ${jwt}` }] }, { status: 401 });
    });
    try {
      const message = await management.publish('a', FILES, null).catch((err: Error) => err.message);
      expect(jwt).not.toBe('');
      expect(message).toMatch(/上传文件失败.*401.*bad jwt/);
      expect(message).not.toContain(jwt);
    } finally {
      await app.stop();
    }
  });

  it('上传凭据不合 Bearer 令牌的写法（如夹了换行）：报认不出，报错里不带它，不传文件', async () => {
    const { app, management } = await startSite(async (url, init) => {
      const res = await fetch(url, init);
      if (!url.endsWith('/upload-token')) return res;
      const body = (await res.json()) as { result: { jwt: string } };
      return Response.json({ ...body, result: { jwt: `${body.result.jwt}\n${body.result.jwt}` } });
    });
    try {
      const message = await management.publish('a', FILES, null).catch((err: Error) => err.message);
      expect(message).toMatch(/上传凭据认不出/);
      expect(message).not.toContain('eyJ.');
      expect(h.fake.requests.some(r => r.path.endsWith('/pages/assets/upload'))).toBe(false);
    } finally {
      await app.stop();
    }
  });

  it('部署列表里部署的 ID 不是只含字母、数字与连字符（如 ..）：报认不出，不拿它拼删除的地址；只含这几种的照认', async () => {
    const m = h.site.management;
    for (const id of ['..', 'abc/..', '../abc']) {
      h.fake.deployments.length = 0;
      h.fake.addDeployment('gone').id = id;
      await expect(m.unpublish('gone', id)).rejects.toThrow(/部署列表里有一项认不出/);
    }
    expect(h.fake.requests.filter(r => r.method === 'DELETE')).toEqual([]);

    h.fake.deployments.length = 0;
    h.fake.addDeployment('kept').id = 'Az-09';
    expect((await m.get('kept'))?.version).toBe('Az-09');
  });

  it('同名作品的前一个操作还没做完时调用方中止（含排队时已经中止的）：这一次随即按中止结束、不发请求，前一个照常做完；之后再来的同名操作照常排在前一个后面', async () => {
    const attempted: string[] = [];
    const { app, management } = await startSite((url, init) => {
      attempted.push(`${init?.method ?? 'GET'} ${url}`);
      return fetch(url, init);
    });
    try {
      h.fake.stall('/pages/assets/upload');
      const first = new AbortController();
      const publishing = management.publish('same', FILES, null, first.signal).catch(() => {});
      await vi.waitFor(() => expect(h.fake.requests.some(r => r.path.endsWith('/pages/assets/upload'))).toBe(true));
      const before = attempted.length;

      const caller = new AbortController();
      const reason = new Error('调用方中止');
      const queued = management.unpublish('same', 'v', caller.signal).catch((err: unknown) => err);
      caller.abort(reason);
      expect(await Promise.race([queued, sleep(1000, '还在等')])).toBe(reason);
      const late = management.publish('same', FILES, null, caller.signal).catch((err: unknown) => err);
      expect(await Promise.race([late, sleep(1000, '还在等')])).toBe(reason);

      const after = management.unpublish('same', 'v');
      await sleep(200);
      expect(attempted.length).toBe(before);
      first.abort();
      await publishing;
      await after;
      const project = `${h.fake.url}/accounts/${h.fake.accountId}/pages/projects/${h.fake.projectName}`;
      expect(attempted.slice(before)).toEqual([
        `GET ${project}`,
        `GET ${project}/deployments?env=preview&page=1&per_page=25`,
      ]);
    } finally {
      await app.stop();
    }
  });

  it('排队等前一个时挂在信号上的监听，轮到时摘掉：不带信号的操作做几次，哪个信号上都不越积越多', async () => {
    const added = vi.spyOn(EventTarget.prototype, 'addEventListener');
    const removed = vi.spyOn(EventTarget.prototype, 'removeEventListener');
    try {
      for (let i = 0; i < 5; i++) await h.site.management.unpublish(`w${i}`, 'v');
      const left = new Map<unknown, number>();
      for (const [spy, step] of [
        [added, 1],
        [removed, -1],
      ] as const) {
        spy.mock.calls.forEach(([type], i) => {
          const target = spy.mock.contexts[i];
          if (type === 'abort') left.set(target, (left.get(target) ?? 0) + step);
        });
      }
      expect(Math.max(0, ...left.values())).toBeLessThan(5);
    } finally {
      added.mockRestore();
      removed.mockRestore();
    }
  });

  it('根上名为 _worker.js 的文件与文件夹都不收：那是 Pages 留给服务端脚本的名字', () => {
    expect(h.site.pathProblem?.('_worker.js')).toBeDefined();
    expect(h.site.pathProblem?.('_worker.js/index.js')).toBeDefined();
    expect(h.site.pathProblem?.('js/_worker.js')).toBeUndefined();
    expect(h.site.pathProblem?.('_worker.json')).toBeUndefined();
  });
});
