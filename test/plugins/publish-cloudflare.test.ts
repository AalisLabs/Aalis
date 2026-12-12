import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { network } from '../../packages/api-network/src/index.js';
import { worksSite } from '../../packages/api-publish/src/index.js';
import { App, provide } from '../../packages/core/src/index.js';
import sitePlugin from '../../packages/plugin-publish-cloudflare/src/index.js';
import { asText, toSource } from '../../packages/schema-i18n/src/index.js';
import { startFakePages } from '../fixtures/fake-pages.js';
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
afterEach(() => h.stop());

const text = (s: string) => new TextEncoder().encode(s);
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2]);

describe('Cloudflare Pages 发布', () => {
  it('插件名是包名，显示名写明目的地', () => {
    expect(sitePlugin.name).toBe('@aalis/plugin-publish-cloudflare');
    const shown = asText(sitePlugin.displayName);
    expect(shown && toSource(shown)).toBe('Cloudflare Pages 发布');
  });

  it('分页列出合法作品预览，忽略生产、非法分支与没有成功部署的分支', async () => {
    const m = h.site.management;
    if (!m) throw new Error('缺少作品管理服务');
    await h.site.deploy('first', [{ path: 'index.html', bytes: text('one') }]);
    await h.site.deploy('second', [{ path: 'index.html', bytes: text('two') }]);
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
    if (!m) throw new Error('缺少作品管理服务');
    for (let i = 0; i < 26; i++) h.fake.addDeployment(`w${i}`);
    expect(await m.list()).toHaveLength(26);
    expect(h.fake.requests.filter(r => r.path.includes('/deployments?'))).toHaveLength(2);
  });

  it('按远端版本创建、更新与下线：更新过的作品旧部署没有别名，照样能再更新；下线删光这个分支的部署，不碰其他作品', async () => {
    const m = h.site.management;
    if (!m) throw new Error('缺少作品管理服务');
    const files = [{ path: 'index.html', bytes: text('one') }];
    expect(await m.publish('first', files, null)).toBe('https://first.works.pages.dev');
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
    expect(h.fake.deployments.filter(d => d.branch === 'first')).toHaveLength(4);
    await m.publish('other', files, null);
    await expect(m.unpublish('first', second)).rejects.toThrow(/版本/);
    expect(h.fake.requests.filter(r => r.method === 'DELETE')).toEqual([]);
    await expect(m.unpublish('first', third)).resolves.toBeUndefined();
    expect(await m.get('first')).toBeUndefined();
    expect((await m.list()).map(w => w.name)).toEqual(['other']);
    expect(h.fake.deployments.filter(d => d.branch === 'first')).toEqual([]);
    expect(h.fake.requests.filter(r => r.method === 'POST' && r.path.endsWith('/deployments'))).toHaveLength(5);
    await expect(m.unpublish('first', third)).resolves.toBeUndefined();
  });

  it('拒绝清理生产分支和别名指向其他分支的部署', async () => {
    const m = h.site.management;
    if (!m) throw new Error('缺少作品管理服务');
    await expect(m.publish('main', [{ path: 'index.html', bytes: text('x') }], null)).rejects.toThrow(/生产分支/);
    const d = h.fake.addDeployment('safe');
    d.aliases = ['https://other.works.pages.dev'];
    await expect(m.unpublish('safe', d.id)).rejects.toThrow(/别名/);
    expect(h.fake.deployments).toContain(d);
  });

  it('删到一半失败时作品仍按原版本在线，再下线一次删完', async () => {
    const m = h.site.management;
    if (!m) throw new Error('缺少作品管理服务');
    await m.publish('retry', [{ path: 'index.html', bytes: text('x') }], null);
    const old = (await m.get('retry'))?.version;
    if (!old) throw new Error('缺少首次版本');
    await m.publish('retry', [{ path: 'index.html', bytes: text('y') }], old);
    const version = (await m.get('retry'))?.version;
    if (!version) throw new Error('缺少作品版本');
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
    if (!m) throw new Error('缺少作品管理服务');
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

  it('删的过程中别处发了新版本：停下报冲突，在线的版本不删', async () => {
    const m = h.site.management;
    if (!m) throw new Error('缺少作品管理服务');
    await m.publish('race', [{ path: 'index.html', bytes: text('old') }], null);
    const old = (await m.get('race'))?.version;
    if (!old) throw new Error('缺少首次版本');
    await m.publish('race', [{ path: 'index.html', bytes: text('new') }], old);
    const version = (await m.get('race'))?.version;
    if (!version) throw new Error('缺少作品版本');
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
    if (!m) throw new Error('缺少作品管理服务');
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
    if (!m) throw new Error('缺少作品管理服务');
    h.fake.addDeployment('first');
    h.fake.addDeployment('second');
    h.fake.listLimit = 1;
    await expect(m.list()).rejects.toThrow(/不完整/);
  });

  it('只给页码和页内数量时仍完整翻页', async () => {
    const m = h.site.management;
    if (!m) throw new Error('缺少作品管理服务');
    h.fake.addDeployment('first');
    h.fake.addDeployment('second');
    h.fake.omitTotals = true;
    h.fake.pageSize = 1;
    expect((await m.list()).map(work => work.name)).toEqual(['second', 'first']);
  });

  it('其他分支占用作品别名时拒绝修改该作品', async () => {
    const m = h.site.management;
    if (!m) throw new Error('缺少作品管理服务');
    const d = h.fake.addDeployment('other');
    d.aliases = ['https://target.works.pages.dev'];
    await expect(m.publish('target', [{ path: 'index.html', bytes: text('x') }], null)).rejects.toThrow(/别名/);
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
    if (!m) throw new Error('缺少作品管理服务');
    const files = [{ path: 'index.html', bytes: text('x') }];
    const results = await Promise.allSettled([m.publish('same', files, null), m.publish('same', files, null)]);
    expect(results.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    h.fake.onUpload = () => {
      h.fake.addDeployment('external');
    };
    await expect(m.publish('external', files, null)).rejects.toThrow(/版本.*变化/);
    expect(h.fake.deployments.filter(d => d.branch === 'external')).toHaveLength(1);
  });
  it('网址是项目里与作品同名的分支的别名', async () => {
    expect(await h.site.urlOf('my-game')).toBe('https://my-game.works.pages.dev');
    expect(h.fake.deployments).toHaveLength(0);
  });

  it('把文件按类型传上去，在作品同名的分支上建部署，交回它的网址', async () => {
    const url = await h.site.deploy('my-game', [
      { path: 'index.html', bytes: text('<h1>hi</h1>') },
      { path: 'img/logo.png', bytes: PNG },
      { path: 'copy.html', bytes: text('<h1>hi</h1>') },
    ]);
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
    await h.site.deploy('a', files);
    await h.site.deploy('a', files);
    const [first, second] = h.fake.deployments.map(d => d.manifest['/index.html']);
    expect(first).not.toBe(second);
  });

  it('部署排着队时等到它完成', async () => {
    h.fake.queuedPolls = 2;
    await expect(h.site.deploy('slow', [{ path: 'index.html', bytes: text('x') }])).resolves.toBe(
      'https://slow.works.pages.dev',
    );
    expect(h.fake.deployments[0].polls).toBe(2);
  });

  it('中止时当即停下：卡在请求里的、等部署完成的都是', async () => {
    const files = [{ path: 'index.html', bytes: text('x') }];
    const inRequest = new AbortController();
    h.fake.stall('/upload-token');
    const stuck = h.site.deploy('a', files, inRequest.signal);
    await vi.waitFor(() => expect(h.fake.requests.some(r => r.path.endsWith('/upload-token'))).toBe(true));
    inRequest.abort();
    await expect(stuck).rejects.toThrow(/abort/i);

    const inWait = new AbortController();
    h.fake.queuedPolls = 100;
    const waiting = h.site.deploy('b', files, inWait.signal);
    await vi.waitFor(() => expect(h.fake.deployments).toHaveLength(1));
    const at = Date.now();
    inWait.abort();
    await expect(waiting).rejects.toThrow(/abort/i);
    expect(Date.now() - at).toBeLessThan(500);
    expect(h.fake.deployments[0].polls).toBe(0);
  });

  it('部署以失败收场时报出来', async () => {
    h.fake.nextOutcome = 'failure';
    await expect(h.site.deploy('bad', [{ path: 'index.html', bytes: text('x') }])).rejects.toThrow(
      /部署没成功.*deploy.*failure/,
    );
  });

  it('作品名与项目的生产分支同名时不发：那会换掉整个项目的主站', async () => {
    await expect(h.site.urlOf('main')).rejects.toThrow(/生产分支/);
    await expect(h.site.deploy('main', [{ path: 'index.html', bytes: text('x') }])).rejects.toThrow(/生产分支/);
    expect(h.fake.requests.filter(r => r.method === 'POST')).toEqual([]);
  });

  it('Cloudflare 回错时报出它的原因，令牌去掉', async () => {
    h.fake.fail('/upload-token', 403, `Invalid API Token ${h.fake.token}`);
    const message = await h.site.deploy('a', [{ path: 'index.html', bytes: text('x') }]).catch(err => err.message);
    expect(message).toMatch(/403.*Invalid API Token/);
    expect(message).not.toContain(h.fake.token);
  });
});
